import crypto from 'node:crypto';
import type {
  BookingStatus,
  CharterStyle,
  PaymentPlaceholderStatus,
  PaymentStatus,
  Prisma,
  PrismaClient
} from '@prisma/client';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import type Stripe from 'stripe';
import type { AppEnv } from '../../config/env.js';
import { writeAuditLog, type AuthenticatedClient } from '../../plugins/auth.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError
} from '../../utils/errors.js';
import {
  generateBookingReference,
  generateCheckoutReference,
  sha256Hex
} from '../../utils/crypto.js';
import {
  dateRangesOverlap,
  formatCalendarDate,
  parseCalendarDate
} from '../../utils/dates.js';
import { checkYachtAvailability } from '../availability/availability.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import {
  calculateAuthoritativeQuote,
  type PricingQuoteResult
} from '../pricing/pricing.service.js';
import {
  normalizeCheckoutSession,
  normalizePaymentIntent,
  type NormalizedStripePaymentIntent,
  type StripeCheckoutMode,
  type StripeGateway
} from './stripe.service.js';

export interface CartCheckoutItemInput {
  cartItemId?: string;
  yacht: string;
  destination: string;
  startDate: string;
  endDate: string;
  departureTime: string;
  returnTime: string;
  adults: number;
  children: number;
  charterStyle: CharterStyle;
}

export interface BillingDetailsInput {
  firstName: string;
  lastName: string;
  country: string;
  postalCode: string;
  line1?: string;
  city?: string;
  state?: string;
}

export interface CheckoutPreviewInput {
  bookingId?: string;
  items?: CartCheckoutItemInput[];
  serviceIds?: string[];
  discountCode?: string;
}

export interface CreateCheckoutSessionInput extends CheckoutPreviewInput {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  billingDetails: BillingDetailsInput;
  occasion?: string;
  specialRequests?: string;
  reviewedTotalCents?: number;
  preferHostedCheckout?: boolean;
  termsAccepted: true;
  idempotencyKey?: string;
}

export interface PreviewLineItem {
  cartItemId: string;
  yacht: {
    id: string;
    slug: string;
    name: string;
    category: string;
    builder: string | null;
    lengthFt: number | null;
    cabins: number | null;
    crewCount: number | null;
    baseBerths: number;
    maxBerths: number;
    maxDayGuests: number | null;
    minCharterDays: number;
    berthNotes: string | null;
    primaryImageUrl: string;
  };
  destination: {
    id: string;
    slug: string;
    name: string;
    displayName: string;
    marinaName: string | null;
  };
  startDate: string;
  endDate: string;
  departureTime: string;
  returnTime: string;
  durationDays: number;
  adults: number;
  children: number;
  totalGuests: number;
  charterStyle: CharterStyle;
  available: boolean;
  conflicts: Array<{ type: string; startDate: string; endDate: string; reason: string }>;
  eligibleForInstantCheckout: boolean;
  ineligibleReason: string | null;
  quote: PricingQuoteResult;
}

export interface CheckoutPreviewResult {
  cartFingerprint: string;
  currency: 'USD';
  checkoutEligible: boolean;
  ineligibleReasons: string[];
  existingBooking?: {
    id: string;
    referenceCode: string;
    status: BookingStatus;
    paymentStatus: PaymentPlaceholderStatus;
    occasion: string | null;
    specialRequests: string | null;
    lockedPricing: boolean;
  };
  items: PreviewLineItem[];
  totals: {
    baseRateCents: number;
    seasonalAdjustmentCents: number;
    weekendAdjustmentCents: number;
    guestSurchargeCents: number;
    extrasCents: number;
    discountCents: number;
    taxCents: number;
    totalCents: number;
  };
}

const TERMINAL_PAYMENT_STATUSES = new Set<PaymentStatus>([
  'SUCCEEDED',
  'REFUNDED',
  'PARTIALLY_REFUNDED'
]);

export function computeCartFingerprint(params: {
  customerId: string;
  items: Array<{
    cartItemId: string;
    yachtId: string;
    destinationId: string;
    startDate: string;
    endDate: string;
    departureTime: string;
    returnTime: string;
    adults: number;
    children: number;
    charterStyle: CharterStyle;
  }>;
  serviceIds: string[];
  discountCode?: string;
}): string {
  const canonicalItems = [...params.items]
    .map((it) => ({
      cartItemId: it.cartItemId,
      yachtId: it.yachtId,
      destinationId: it.destinationId,
      startDate: it.startDate,
      endDate: it.endDate,
      departureTime: it.departureTime,
      returnTime: it.returnTime,
      adults: it.adults,
      children: it.children,
      charterStyle: it.charterStyle
    }))
    .sort((a, b) =>
      `${a.yachtId}:${a.startDate}:${a.endDate}:${a.cartItemId}`.localeCompare(
        `${b.yachtId}:${b.startDate}:${b.endDate}:${b.cartItemId}`
      )
    );

  const canonicalServices = [...new Set(params.serviceIds)].sort();
  const payload = JSON.stringify({
    v: 1,
    customerId: params.customerId,
    currency: 'USD',
    items: canonicalItems,
    services: canonicalServices,
    discountCode: (params.discountCode ?? '').trim().toUpperCase()
  });

  return sha256Hex(payload);
}

/**
 * Releases expired PENDING checkout holds so abandoned checkouts never permanently block yachts.
 */
export async function expireStaleCheckoutHolds(
  prisma: PrismaClient,
  stripeGateway: StripeGateway,
  options: { yachtIds?: string[]; now?: Date; logger?: FastifyBaseLogger } = {}
): Promise<number> {
  const now = options.now ?? new Date();

  const expiredBookings = await prisma.booking.findMany({
    where: {
      status: { in: ['PENDING', 'APPROVED', 'ENQUIRY', 'CONFIRMED'] },
      amountPaidCents: 0,
      holdExpiresAt: { lte: now },
      ...(options.yachtIds && options.yachtIds.length > 0
        ? { yachtId: { in: options.yachtIds } }
        : {}),
      paymentStatus: {
        notIn: ['PROCESSING', 'SUCCEEDED', 'REFUNDED', 'PARTIALLY_REFUNDED']
      }
    },
    select: {
      id: true,
      status: true,
      paymentId: true
    }
  });

  if (expiredBookings.length === 0) return 0;

  const pendingBookingIds = expiredBookings
    .filter((b) => b.status === 'PENDING')
    .map((b) => b.id);
  const preservedBookingIds = expiredBookings
    .filter((b) => b.status !== 'PENDING')
    .map((b) => b.id);
  const paymentIds = [
    ...new Set(expiredBookings.map((b) => b.paymentId).filter((id): id is string => Boolean(id)))
  ];

  const paymentsToCancel =
    paymentIds.length > 0
      ? await prisma.payment.findMany({
          where: {
            id: { in: paymentIds },
            status: { in: ['PENDING', 'REQUIRES_ACTION', 'FAILED'] }
          },
          select: { id: true, stripePaymentIntentId: true }
        })
      : [];

  await prisma.$transaction(async (tx) => {
    if (pendingBookingIds.length > 0) {
      const updated = await tx.booking.updateMany({
        where: {
          id: { in: pendingBookingIds },
          status: 'PENDING',
          paymentStatus: {
            notIn: ['PROCESSING', 'SUCCEEDED', 'REFUNDED', 'PARTIALLY_REFUNDED']
          }
        },
        data: {
          status: 'EXPIRED',
          paymentStatus: 'CANCELLED',
          cancelledAt: now
        }
      });

      if (updated.count > 0) {
        for (const bId of pendingBookingIds) {
          await tx.bookingStatusHistory.create({
            data: {
              bookingId: bId,
              fromStatus: 'PENDING',
              toStatus: 'EXPIRED',
              reason: 'Checkout reservation hold expired before payment completion'
            }
          });
        }
      }
    }

    if (preservedBookingIds.length > 0) {
      await tx.booking.updateMany({
        where: {
          id: { in: preservedBookingIds },
          amountPaidCents: 0,
          paymentStatus: {
            notIn: ['PROCESSING', 'SUCCEEDED', 'REFUNDED', 'PARTIALLY_REFUNDED']
          }
        },
        data: {
          paymentStatus: 'PENDING',
          paymentId: null,
          holdExpiresAt: null
        }
      });
    }

    if (paymentsToCancel.length > 0) {
      await tx.payment.updateMany({
        where: {
          id: { in: paymentsToCancel.map((p) => p.id) },
          status: { in: ['PENDING', 'REQUIRES_ACTION', 'FAILED'] }
        },
        data: {
          status: 'CANCELLED',
          cancelledAt: now
        }
      });
    }
  });

  if (stripeGateway.isConfigured()) {
    for (const p of paymentsToCancel) {
      await stripeGateway
        .cancelPaymentIntent(p.stripePaymentIntentId, `yb-expire-cancel-${p.id}`)
        .catch((err) => {
          options.logger?.warn(
            { paymentId: p.id, err: err instanceof Error ? err.message : 'cancel_failed' },
            'Non-fatal warning cancelling expired PaymentIntent'
          );
        });
    }
  }

  return expiredBookings.length;
}

const UUID_RE_CHECK = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function previewCheckout(
  prisma: PrismaClient,
  stripeGateway: StripeGateway,
  customer: AuthenticatedClient,
  input: CheckoutPreviewInput,
  options: { now?: Date; logger?: FastifyBaseLogger } = {}
): Promise<CheckoutPreviewResult> {
  const now = options.now ?? new Date();
  const discountCode = input.discountCode?.trim() || undefined;

  // Release any expired holds globally before validating live availability
  await expireStaleCheckoutHolds(prisma, stripeGateway, { now, logger: options.logger });

  // Path A: Checkout for an existing enquiry / Admin-approved / unpaid reservation
  if (input.bookingId) {
    const ref = input.bookingId.trim();
    const existing = await prisma.booking.findFirst({
      where: UUID_RE_CHECK.test(ref) ? { id: ref } : { referenceCode: ref },
      include: {
        yacht: {
          include: {
            category: true,
            images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }], take: 1 }
          }
        },
        destination: true,
        services: true
      }
    });

    if (!existing) {
      throw new NotFoundError('Charter reservation not found.');
    }
    if (existing.customerId !== customer.id) {
      throw new ForbiddenError('You are not authorized to pay for this charter reservation.');
    }
    if (
      existing.amountPaidCents > 0 ||
      ['SUCCEEDED', 'PROCESSING', 'REFUNDED', 'PARTIALLY_REFUNDED'].includes(existing.paymentStatus)
    ) {
      throw new ConflictError('This charter reservation has already been paid.');
    }
    if (['CANCELLED', 'REJECTED', 'EXPIRED', 'COMPLETED'].includes(existing.status)) {
      throw new ConflictError(
        `Reservation ${existing.referenceCode} is ${existing.status.toLowerCase()} and cannot be paid.`
      );
    }

    const yachtDetail = existing.yacht;
    if (!yachtDetail || !yachtDetail.isVisible || yachtDetail.isArchived) {
      throw new BadRequestError(`Yacht '${yachtDetail?.name ?? 'selected'}' is currently unavailable.`);
    }

    const marinaRel = await prisma.yachtDestination.findFirst({
      where: { yachtId: yachtDetail.id, destinationId: existing.destinationId },
      select: { marinaName: true }
    });

    const startDateStr = formatCalendarDate(existing.startDate);
    const endDateStr = formatCalendarDate(existing.endDate);
    const availability = await checkYachtAvailability(
      prisma,
      yachtDetail.id,
      startDateStr,
      endDateStr,
      { excludeBookingId: existing.id, excludeCustomerId: customer.id, now }
    );

    const lockedPricing = existing.status === 'APPROVED' || existing.status === 'CONFIRMED';
    let quote: PricingQuoteResult;

    if (lockedPricing) {
      quote = {
        yachtId: yachtDetail.id,
        yachtSlug: yachtDetail.slug,
        yachtName: yachtDetail.name,
        startDate: startDateStr,
        endDate: endDateStr,
        durationDays: existing.durationDays,
        adults: existing.adults,
        children: existing.children,
        totalGuests: existing.totalGuests,
        charterStyle: existing.charterStyle,
        pricingStatus: existing.totalCents >= 50 ? 'ESTIMATED' : existing.pricingStatus,
        pricingStatusReason: existing.pricingStatusReason,
        currency: 'USD',
        baseRateCents: existing.baseRateCents,
        rateBasisLabel: 'Verified Charter Rate',
        seasonalAdjustmentCents: existing.seasonalAdjustmentCents,
        weekendAdjustmentCents: existing.weekendAdjustmentCents,
        guestSurchargeCents: existing.guestSurchargeCents,
        extrasCents: existing.extrasCents,
        discountCents: existing.discountCents,
        taxCents: existing.taxCents,
        totalCents: existing.totalCents,
        appliedRules: [],
        services: existing.services.map((s) => ({
          serviceId: s.serviceId,
          slug: s.serviceId,
          name: s.serviceNameSnapshot,
          pricingUnit: 'FLAT',
          unitPriceCents: s.unitPriceCents,
          quantity: s.quantity,
          totalCents: s.totalCents
        })),
        disclaimer:
          'Approved USD charter reservation total. Severe weather rescheduling protections apply per Beast YATCH Charter Terms.'
      };
    } else {
      const effectiveServiceIds =
        input.serviceIds !== undefined
          ? [...new Set(input.serviceIds)]
          : existing.services.map((s) => s.serviceId);
      quote = await calculateAuthoritativeQuote(
        prisma,
        {
          yachtIdOrSlug: yachtDetail.id,
          startDate: startDateStr,
          endDate: endDateStr,
          adults: existing.adults,
          children: existing.children,
          charterStyle: existing.charterStyle,
          serviceIds: effectiveServiceIds,
          discountCode
        },
        { now, strictDiscountValidation: Boolean(discountCode) }
      );
    }

    const ineligibleReasons: string[] = [];
    let eligible = true;
    let itemIneligibleReason: string | null = null;

    if (!availability.available) {
      eligible = false;
      itemIneligibleReason = `Selected dates (${startDateStr} to ${endDateStr}) are no longer available for ${yachtDetail.name}.`;
      ineligibleReasons.push(itemIneligibleReason);
    } else if (quote.totalCents < 50 || (!lockedPricing && quote.pricingStatus !== 'ESTIMATED')) {
      eligible = false;
      itemIneligibleReason =
        quote.pricingStatusReason ||
        `${yachtDetail.name} is awaiting specialist quote pricing approval before online payment.`;
      ineligibleReasons.push(itemIneligibleReason);
    }

    const primaryImg = yachtDetail.images[0]?.url || `/catalog/${yachtDetail.slug}/1.webp`;
    const item: PreviewLineItem = {
      cartItemId: existing.cartItemId || `booking_${existing.id}`,
      yacht: {
        id: yachtDetail.id,
        slug: yachtDetail.slug,
        name: yachtDetail.name,
        category: yachtDetail.category?.name ?? 'Luxury Yacht',
        builder: yachtDetail.builder,
        lengthFt: yachtDetail.lengthFt !== null ? Number(yachtDetail.lengthFt) : null,
        cabins: yachtDetail.cabins,
        crewCount: yachtDetail.crewCount,
        baseBerths: yachtDetail.baseBerths,
        maxBerths: yachtDetail.maxBerths,
        maxDayGuests: yachtDetail.maxDayGuests,
        minCharterDays: yachtDetail.minCharterDays,
        berthNotes: yachtDetail.berthNotes,
        primaryImageUrl: primaryImg
      },
      destination: {
        id: existing.destination.id,
        slug: existing.destination.slug,
        name: existing.destination.name,
        displayName: existing.destination.displayName,
        marinaName: marinaRel?.marinaName ?? null
      },
      startDate: startDateStr,
      endDate: endDateStr,
      departureTime: existing.departureTime,
      returnTime: existing.returnTime,
      durationDays: existing.durationDays,
      adults: existing.adults,
      children: existing.children,
      totalGuests: existing.totalGuests,
      charterStyle: existing.charterStyle,
      available: availability.available,
      conflicts: availability.conflicts,
      eligibleForInstantCheckout: eligible,
      ineligibleReason: itemIneligibleReason,
      quote
    };

    const cartFingerprint = sha256Hex(
      JSON.stringify({
        v: 'existing-booking-v1',
        customerId: customer.id,
        bookingId: existing.id,
        totalCents: quote.totalCents,
        services: quote.services.map((s) => s.serviceId).sort(),
        discountCode: lockedPricing ? '' : (discountCode ?? '').toUpperCase()
      })
    );

    return {
      cartFingerprint,
      currency: 'USD',
      checkoutEligible: eligible && quote.totalCents >= 50,
      ineligibleReasons,
      existingBooking: {
        id: existing.id,
        referenceCode: existing.referenceCode,
        status: existing.status,
        paymentStatus: existing.paymentStatus,
        occasion: existing.occasion,
        specialRequests: existing.specialRequests,
        lockedPricing
      },
      items: [item],
      totals: {
        baseRateCents: quote.baseRateCents,
        seasonalAdjustmentCents: quote.seasonalAdjustmentCents,
        weekendAdjustmentCents: quote.weekendAdjustmentCents,
        guestSurchargeCents: quote.guestSurchargeCents,
        extrasCents: quote.extrasCents,
        discountCents: quote.discountCents,
        taxCents: quote.taxCents,
        totalCents: quote.totalCents
      }
    };
  }

  // Path B: Cart items checkout
  if (!input.items || input.items.length === 0) {
    throw new BadRequestError('Your Trip Cart is empty. Please select at least one yacht before checkout.');
  }
  if (input.items.length > 10) {
    throw new BadRequestError('A single checkout cannot exceed 10 yacht reservations.');
  }

  const serviceIds = [...new Set(input.serviceIds ?? [])];

  const previewItems: PreviewLineItem[] = [];
  const ineligibleReasons: string[] = [];

  let baseRateCents = 0;
  let seasonalAdjustmentCents = 0;
  let weekendAdjustmentCents = 0;
  let guestSurchargeCents = 0;
  let extrasCents = 0;
  let discountCents = 0;
  let taxCents = 0;
  let totalCents = 0;

  for (let i = 0; i < input.items.length; i++) {
    const rawItem = input.items[i];
    const cartItemId = rawItem.cartItemId?.trim() || `item_${i + 1}`;

    const destination = await prisma.destination.findFirst({
      where: {
        isActive: true,
        OR: [
          { id: /^[0-9a-f-]{36}$/i.test(rawItem.destination) ? rawItem.destination : undefined },
          { slug: { equals: rawItem.destination, mode: 'insensitive' } },
          { name: { equals: rawItem.destination, mode: 'insensitive' } },
          { displayName: { equals: rawItem.destination, mode: 'insensitive' } }
        ]
      }
    });

    if (!destination) {
      throw new BadRequestError(`Planning area '${rawItem.destination}' is not valid.`);
    }

    const quote = await calculateAuthoritativeQuote(
      prisma,
      {
        yachtIdOrSlug: rawItem.yacht,
        startDate: rawItem.startDate,
        endDate: rawItem.endDate,
        adults: rawItem.adults,
        children: rawItem.children,
        charterStyle: rawItem.charterStyle,
        serviceIds,
        discountCode
      },
      { now, strictDiscountValidation: Boolean(discountCode) }
    );

    const yachtDetail = await prisma.yacht.findUnique({
      where: { id: quote.yachtId },
      include: {
        category: true,
        images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }], take: 1 },
        destinations: {
          where: { destinationId: destination.id },
          take: 1
        }
      }
    });

    if (!yachtDetail || !yachtDetail.isVisible || yachtDetail.isArchived) {
      throw new BadRequestError(`Yacht '${rawItem.yacht}' is currently unavailable.`);
    }

    const availability = await checkYachtAvailability(
      prisma,
      quote.yachtId,
      quote.startDate,
      quote.endDate,
      { excludeCustomerId: customer.id, now }
    );

    let eligible = true;
    let itemIneligibleReason: string | null = null;

    if (!availability.available) {
      eligible = false;
      itemIneligibleReason = `Selected dates (${quote.startDate} to ${quote.endDate}) are unavailable for ${quote.yachtName}.`;
      ineligibleReasons.push(itemIneligibleReason);
    } else if (quote.pricingStatus !== 'ESTIMATED' || quote.totalCents < 50) {
      eligible = false;
      itemIneligibleReason =
        quote.pricingStatusReason ||
        `${quote.yachtName} requires custom specialist quote confirmation before payment.`;
      ineligibleReasons.push(itemIneligibleReason);
    }

    baseRateCents += quote.baseRateCents;
    seasonalAdjustmentCents += quote.seasonalAdjustmentCents;
    weekendAdjustmentCents += quote.weekendAdjustmentCents;
    guestSurchargeCents += quote.guestSurchargeCents;
    extrasCents += quote.extrasCents;
    discountCents += quote.discountCents;
    taxCents += quote.taxCents;
    totalCents += quote.totalCents;

    const primaryImg =
      yachtDetail.images[0]?.url || `/catalog/${yachtDetail.slug}/1.webp`;

    previewItems.push({
      cartItemId,
      yacht: {
        id: yachtDetail.id,
        slug: yachtDetail.slug,
        name: yachtDetail.name,
        category: yachtDetail.category?.name ?? 'Luxury Yacht',
        builder: yachtDetail.builder,
        lengthFt: yachtDetail.lengthFt !== null ? Number(yachtDetail.lengthFt) : null,
        cabins: yachtDetail.cabins,
        crewCount: yachtDetail.crewCount,
        baseBerths: yachtDetail.baseBerths,
        maxBerths: yachtDetail.maxBerths,
        maxDayGuests: yachtDetail.maxDayGuests,
        minCharterDays: yachtDetail.minCharterDays,
        berthNotes: yachtDetail.berthNotes,
        primaryImageUrl: primaryImg
      },
      destination: {
        id: destination.id,
        slug: destination.slug,
        name: destination.name,
        displayName: destination.displayName,
        marinaName: yachtDetail.destinations[0]?.marinaName ?? null
      },
      startDate: quote.startDate,
      endDate: quote.endDate,
      departureTime: rawItem.departureTime,
      returnTime: rawItem.returnTime,
      durationDays: quote.durationDays,
      adults: quote.adults,
      children: quote.children,
      totalGuests: quote.totalGuests,
      charterStyle: quote.charterStyle,
      available: availability.available,
      conflicts: availability.conflicts,
      eligibleForInstantCheckout: eligible,
      ineligibleReason: itemIneligibleReason,
      quote
    });
  }

  // Intra-cart duplicate/overlapping yacht reservation check
  for (let i = 0; i < previewItems.length; i++) {
    for (let j = i + 1; j < previewItems.length; j++) {
      const a = previewItems[i];
      const b = previewItems[j];
      if (
        a.yacht.id === b.yacht.id &&
        dateRangesOverlap(
          parseCalendarDate(a.startDate),
          parseCalendarDate(a.endDate),
          parseCalendarDate(b.startDate),
          parseCalendarDate(b.endDate)
        )
      ) {
        const msg = `Your cart contains overlapping charter dates for ${a.yacht.name} (${a.startDate}–${a.endDate} and ${b.startDate}–${b.endDate}). Please remove or adjust one in your Trip Cart.`;
        a.eligibleForInstantCheckout = false;
        b.eligibleForInstantCheckout = false;
        a.ineligibleReason = msg;
        b.ineligibleReason = msg;
        ineligibleReasons.push(msg);
      }
    }
  }

  const cartFingerprint = computeCartFingerprint({
    customerId: customer.id,
    items: previewItems.map((it) => ({
      cartItemId: it.cartItemId,
      yachtId: it.yacht.id,
      destinationId: it.destination.id,
      startDate: it.startDate,
      endDate: it.endDate,
      departureTime: it.departureTime,
      returnTime: it.returnTime,
      adults: it.adults,
      children: it.children,
      charterStyle: it.charterStyle
    })),
    serviceIds,
    discountCode
  });

  return {
    cartFingerprint,
    currency: 'USD',
    checkoutEligible: ineligibleReasons.length === 0 && totalCents >= 50,
    ineligibleReasons,
    items: previewItems,
    totals: {
      baseRateCents,
      seasonalAdjustmentCents,
      weekendAdjustmentCents,
      guestSurchargeCents,
      extrasCents,
      discountCents,
      taxCents,
      totalCents
    }
  };
}

export async function createOrReuseCheckoutSession(
  prisma: PrismaClient,
  stripeGateway: StripeGateway,
  env: AppEnv,
  notifications: NotificationsService,
  customer: AuthenticatedClient,
  input: CreateCheckoutSessionInput,
  options: { now?: Date; logger?: FastifyBaseLogger } = {}
) {
  const now = options.now ?? new Date();

  if (!stripeGateway.isConfigured()) {
    throw new ServiceUnavailableError(
      'Card payments are temporarily unavailable while payment credentials are being configured.',
      'PAYMENT_PROVIDER_UNCONFIGURED'
    );
  }

  const normalizedEmail = input.email.trim().toLowerCase();
  if (normalizedEmail !== customer.email.toLowerCase()) {
    throw new ForbiddenError(
      'Checkout email address must match your authenticated Beast YATCH account.'
    );
  }

  const fullName = `${input.firstName.trim()} ${input.lastName.trim()}`.trim();
  const preview = await previewCheckout(prisma, stripeGateway, customer, input, {
    now,
    logger: options.logger
  });

  if (!preview.checkoutEligible) {
    const hasConflict = preview.items.some((it) => !it.available);
    const reason =
      preview.ineligibleReasons[0] ||
      'One or more items in your cart are not eligible for instant card checkout.';
    if (hasConflict) {
      throw new ConflictError(reason, preview.items.flatMap((it) => it.conflicts));
    }
    throw new BadRequestError(reason);
  }

  if (
    input.reviewedTotalCents !== undefined &&
    input.reviewedTotalCents !== preview.totals.totalCents
  ) {
    throw new ConflictError(
      'Your charter total changed since review. Please verify the updated total before continuing to payment.'
    );
  }

  const sanitizedBilling: Prisma.InputJsonValue = {
    firstName: input.billingDetails.firstName.trim(),
    lastName: input.billingDetails.lastName.trim(),
    country: input.billingDetails.country.trim().toUpperCase(),
    postalCode: input.billingDetails.postalCode.trim(),
    ...(input.billingDetails.line1 ? { line1: input.billingDetails.line1.trim() } : {}),
    ...(input.billingDetails.city ? { city: input.billingDetails.city.trim() } : {}),
    ...(input.billingDetails.state ? { state: input.billingDetails.state.trim() } : {})
  };

  const useHostedCheckout =
    (Boolean(input.preferHostedCheckout) || !Boolean(stripeGateway.getPublishableKey())) &&
    typeof stripeGateway.createCheckoutSession === 'function';

  // 1. Check for an active reusable checkout session with identical cartFingerprint (or idempotencyKey)
  const existingActive = await prisma.payment.findFirst({
    where: {
      customerId: customer.id,
      OR: [
        {
          cartFingerprint: preview.cartFingerprint,
          status: { in: ['PENDING', 'REQUIRES_ACTION', 'FAILED'] },
          expiresAt: { gt: now }
        },
        ...(input.idempotencyKey ? [{ idempotencyKey: input.idempotencyKey }] : [])
      ]
    },
    orderBy: { createdAt: 'desc' },
    include: {
      bookings: {
        include: {
          yacht: { select: { id: true, name: true, slug: true } },
          destination: { select: { id: true, name: true, displayName: true } },
          services: true
        }
      }
    }
  });

  if (existingActive) {
    if (existingActive.cartFingerprint !== preview.cartFingerprint) {
      throw new ConflictError(
        'Your Trip Cart changed since this checkout request was submitted. Please review the updated total.'
      );
    }

    if (
      useHostedCheckout &&
      existingActive.stripePaymentIntentId.startsWith('cs_') &&
      typeof stripeGateway.retrieveCheckoutSession === 'function'
    ) {
      const cs = await stripeGateway.retrieveCheckoutSession(existingActive.stripePaymentIntentId);
      if (cs.paymentIntent && (cs.paymentIntent.status === 'succeeded' || cs.paymentIntent.status === 'processing')) {
        await synchronizePaymentIntentState(
          prisma,
          stripeGateway,
          notifications,
          env,
          existingActive.id,
          cs.paymentIntent,
          { now, logger: options.logger }
        );
        return {
          checkoutId: existingActive.id,
          checkoutReference: existingActive.checkoutReference,
          checkoutMode: 'HOSTED_CHECKOUT' as StripeCheckoutMode,
          checkoutUrl: null,
          clientSecret: null,
          publishableKey: stripeGateway.getPublishableKey(),
          paymentStatus: cs.paymentIntent.status === 'succeeded' ? 'SUCCEEDED' : 'PROCESSING',
          alreadyCompleted: cs.paymentIntent.status === 'succeeded',
          holdExpiresAt: existingActive.expiresAt.toISOString(),
          cartFingerprint: preview.cartFingerprint,
          amountCents: existingActive.amountCents,
          currency: 'USD' as const,
          bookings: existingActive.bookings.map((b) => ({
            id: b.id,
            referenceCode: b.referenceCode,
            cartItemId: b.cartItemId,
            status: b.status,
            yacht: b.yacht,
            destination: b.destination,
            startDate: formatCalendarDate(b.startDate),
            endDate: formatCalendarDate(b.endDate),
            durationDays: b.durationDays,
            totalGuests: b.totalGuests,
            totalCents: b.totalCents
          })),
          preview
        };
      }
      if (
        cs.status === 'open' &&
        cs.url &&
        cs.amountTotal === preview.totals.totalCents &&
        existingActive.bookings.every((b) =>
          ['PENDING', 'APPROVED', 'ENQUIRY', 'CONFIRMED'].includes(b.status)
        )
      ) {
        return {
          checkoutId: existingActive.id,
          checkoutReference: existingActive.checkoutReference,
          checkoutMode: 'HOSTED_CHECKOUT' as StripeCheckoutMode,
          checkoutUrl: cs.url,
          clientSecret: null,
          publishableKey: stripeGateway.getPublishableKey(),
          paymentStatus: existingActive.status,
          alreadyCompleted: false,
          holdExpiresAt: existingActive.expiresAt.toISOString(),
          cartFingerprint: preview.cartFingerprint,
          amountCents: existingActive.amountCents,
          currency: 'USD' as const,
          bookings: existingActive.bookings.map((b) => ({
            id: b.id,
            referenceCode: b.referenceCode,
            cartItemId: b.cartItemId,
            status: b.status,
            yacht: b.yacht,
            destination: b.destination,
            startDate: formatCalendarDate(b.startDate),
            endDate: formatCalendarDate(b.endDate),
            durationDays: b.durationDays,
            totalGuests: b.totalGuests,
            totalCents: b.totalCents
          })),
          preview
        };
      }
    }

    const pi = await stripeGateway.retrievePaymentIntent(existingActive.stripePaymentIntentId);

    if (pi.status === 'succeeded' || pi.status === 'processing') {
      await synchronizePaymentIntentState(
        prisma,
        stripeGateway,
        notifications,
        env,
        existingActive.id,
        pi,
        { now, logger: options.logger }
      );
      return {
        checkoutId: existingActive.id,
        checkoutReference: existingActive.checkoutReference,
        checkoutMode: 'PAYMENT_ELEMENT' as StripeCheckoutMode,
        checkoutUrl: null,
        clientSecret: pi.clientSecret,
        publishableKey: stripeGateway.getPublishableKey(),
        paymentStatus: pi.status === 'succeeded' ? 'SUCCEEDED' : 'PROCESSING',
        alreadyCompleted: pi.status === 'succeeded',
        holdExpiresAt: existingActive.expiresAt.toISOString(),
        cartFingerprint: preview.cartFingerprint,
        amountCents: existingActive.amountCents,
        currency: 'USD' as const,
        bookings: existingActive.bookings.map((b) => ({
          id: b.id,
          referenceCode: b.referenceCode,
          cartItemId: b.cartItemId,
          status: b.status,
          yacht: b.yacht,
          destination: b.destination,
          startDate: formatCalendarDate(b.startDate),
          endDate: formatCalendarDate(b.endDate),
          durationDays: b.durationDays,
          totalGuests: b.totalGuests,
          totalCents: b.totalCents
        })),
        preview
      };
    }

    const reusableStatuses = new Set(['requires_payment_method', 'requires_confirmation', 'requires_action']);
    if (
      reusableStatuses.has(pi.status) &&
      pi.amount === preview.totals.totalCents &&
      pi.currency === 'usd' &&
      pi.clientSecret &&
      existingActive.bookings.every((b) =>
        ['PENDING', 'APPROVED', 'ENQUIRY', 'CONFIRMED'].includes(b.status)
      )
    ) {
      const refreshedHold = new Date(
        Math.max(
          existingActive.expiresAt.getTime(),
          now.getTime() + env.CHECKOUT_HOLD_MINUTES * 60 * 1000
        )
      );

      await prisma.$transaction([
        prisma.customer.update({
          where: { id: customer.id },
          data: {
            fullName,
            phone: input.phone.trim()
          }
        }),
        prisma.payment.update({
          where: { id: existingActive.id },
          data: { expiresAt: refreshedHold }
        }),
        prisma.booking.updateMany({
          where: {
            paymentId: existingActive.id,
            status: { in: ['PENDING', 'APPROVED', 'ENQUIRY', 'CONFIRMED'] }
          },
          data: {
            holdExpiresAt: refreshedHold,
            occasion: input.occasion ?? null,
            specialRequests: input.specialRequests ?? null,
            billingDetails: sanitizedBilling,
            termsAcceptedAt: now
          }
        })
      ]);

      return {
        checkoutId: existingActive.id,
        checkoutReference: existingActive.checkoutReference,
        checkoutMode: 'PAYMENT_ELEMENT' as StripeCheckoutMode,
        checkoutUrl: null,
        clientSecret: pi.clientSecret,
        publishableKey: stripeGateway.getPublishableKey(),
        paymentStatus: existingActive.status,
        alreadyCompleted: false,
        holdExpiresAt: refreshedHold.toISOString(),
        cartFingerprint: preview.cartFingerprint,
        amountCents: existingActive.amountCents,
        currency: 'USD' as const,
        bookings: existingActive.bookings.map((b) => ({
          id: b.id,
          referenceCode: b.referenceCode,
          cartItemId: b.cartItemId,
          status: b.status,
          yacht: b.yacht,
          destination: b.destination,
          startDate: formatCalendarDate(b.startDate),
          endDate: formatCalendarDate(b.endDate),
          durationDays: b.durationDays,
          totalGuests: b.totalGuests,
          totalCents: b.totalCents
        })),
        preview
      };
    }
  }

  // 2. Cancel any prior active PENDING checkouts from this customer with outdated cart fingerprints
  const staleCustomerPayments = await prisma.payment.findMany({
    where: {
      customerId: customer.id,
      status: { in: ['PENDING', 'REQUIRES_ACTION', 'FAILED'] },
      bookings: {
        some: { status: { in: ['PENDING', 'APPROVED', 'ENQUIRY', 'CONFIRMED'] } }
      }
    },
    select: {
      id: true,
      stripePaymentIntentId: true,
      bookings: { select: { id: true, status: true } }
    }
  });

  if (staleCustomerPayments.length > 0) {
    const stalePaymentIds = staleCustomerPayments.map((p) => p.id);
    const stalePendingBookingIds = staleCustomerPayments.flatMap((p) =>
      p.bookings.filter((b) => b.status === 'PENDING').map((b) => b.id)
    );
    const stalePreservedBookingIds = staleCustomerPayments.flatMap((p) =>
      p.bookings.filter((b) => b.status !== 'PENDING').map((b) => b.id)
    );

    await prisma.$transaction(async (tx) => {
      if (stalePendingBookingIds.length > 0) {
        await tx.booking.updateMany({
          where: { id: { in: stalePendingBookingIds }, status: 'PENDING' },
          data: {
            status: 'CANCELLED',
            paymentStatus: 'CANCELLED',
            cancelledAt: now,
            holdExpiresAt: null
          }
        });
        for (const bId of stalePendingBookingIds) {
          await tx.bookingStatusHistory.create({
            data: {
              bookingId: bId,
              fromStatus: 'PENDING',
              toStatus: 'CANCELLED',
              reason: 'Superseded by updated cart checkout calculation'
            }
          });
        }
      }
      if (stalePreservedBookingIds.length > 0) {
        await tx.booking.updateMany({
          where: { id: { in: stalePreservedBookingIds }, amountPaidCents: 0 },
          data: {
            paymentId: null,
            paymentStatus: 'PENDING',
            holdExpiresAt: null
          }
        });
      }
      await tx.payment.updateMany({
        where: { id: { in: stalePaymentIds } },
        data: { status: 'CANCELLED', cancelledAt: now }
      });
    });

    for (const sp of staleCustomerPayments) {
      await stripeGateway
        .cancelPaymentIntent(sp.stripePaymentIntentId, `yb-supersede-${sp.id}`)
        .catch(() => {});
    }
  }

  // 3. Create new Stripe PaymentIntent (or Hosted Checkout Session when only secret key is configured),
  //    then commit Payment + Booking(s) atomically under yacht FOR UPDATE lock
  const paymentId = crypto.randomUUID();
  const checkoutGroupId = crypto.randomUUID();
  const checkoutReference = generateCheckoutReference();
  const effectiveHoldMinutes = useHostedCheckout
    ? Math.max(30, env.CHECKOUT_HOLD_MINUTES)
    : env.CHECKOUT_HOLD_MINUTES;
  const holdExpiresAt = new Date(now.getTime() + effectiveHoldMinutes * 60 * 1000);
  const expiresAtUnix = Math.floor(holdExpiresAt.getTime() / 1000);
  const appOrigin = env.APP_ORIGIN.replace(/\/$/, '');
  const idempotencyKey =
    input.idempotencyKey || `yb-chk-${customer.id}-${preview.cartFingerprint.slice(0, 24)}-${Date.now()}`;

  // 3A. Paying for an existing enquiry / Admin-approved / unpaid reservation
  if (preview.existingBooking) {
    const targetItem = preview.items[0];
    const targetRefCode = preview.existingBooking.referenceCode;
    const descriptionText = `Beast YATCH Charter (${checkoutReference}): ${targetItem.yacht.name} [${targetRefCode}]`;
    const metaPayload = {
      source: 'yatchbeast_booking_checkout',
      paymentId,
      checkoutReference,
      customerId: customer.id,
      bookingReferences: targetRefCode
    };

    let stripeRefId = '';
    let clientSecret: string | null = null;
    let checkoutUrl: string | null = null;
    let checkoutMode: StripeCheckoutMode = 'PAYMENT_ELEMENT';

    if (useHostedCheckout && stripeGateway.createCheckoutSession) {
      const hosted = await stripeGateway.createCheckoutSession({
        amountCents: preview.totals.totalCents,
        currency: env.STRIPE_CURRENCY,
        title: `${targetItem.yacht.name} — ${targetItem.durationDays}-Day Charter`,
        description: descriptionText,
        checkoutReference,
        customerEmail: input.email.trim().toLowerCase(),
        successUrl: `${appOrigin}/booking/confirmation/?checkout=${encodeURIComponent(checkoutReference)}&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${appOrigin}/booking/?booking=${encodeURIComponent(preview.existingBooking.id)}&cancelled=1`,
        expiresAtUnix,
        metadata: metaPayload,
        idempotencyKey: `yb-cs-${paymentId}`
      });
      stripeRefId = hosted.paymentIntentId || hosted.id;
      checkoutUrl = hosted.url;
      checkoutMode = 'HOSTED_CHECKOUT';
    } else {
      const stripePi = await stripeGateway.createPaymentIntent({
        amountCents: preview.totals.totalCents,
        currency: env.STRIPE_CURRENCY,
        description: descriptionText,
        metadata: metaPayload,
        idempotencyKey: `yb-pi-${paymentId}`
      });
      stripeRefId = stripePi.id;
      clientSecret = stripePi.clientSecret;
      checkoutMode = 'PAYMENT_ELEMENT';
    }

    try {
      const attached = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM yachts WHERE id = ${targetItem.yacht.id}::uuid FOR UPDATE`;

        const liveBooking = await tx.booking.findUnique({
          where: { id: preview.existingBooking!.id },
          include: {
            yacht: { select: { id: true, name: true, slug: true } },
            destination: { select: { id: true, name: true, displayName: true } }
          }
        });

        if (!liveBooking || liveBooking.customerId !== customer.id) {
          throw new ForbiddenError('Reservation ownership check failed.');
        }
        if (
          liveBooking.amountPaidCents > 0 ||
          !['ENQUIRY', 'APPROVED', 'CONFIRMED', 'PENDING'].includes(liveBooking.status) ||
          (preview.existingBooking!.lockedPricing && liveBooking.totalCents !== preview.totals.totalCents)
        ) {
          throw new ConflictError('This reservation can no longer accept a new payment session.');
        }

        const sDate = parseCalendarDate(targetItem.startDate);
        const eDate = parseCalendarDate(targetItem.endDate);
        const [conflictBooking, conflictHold, conflictBlock, conflictMaint] = await Promise.all([
          tx.booking.findFirst({
            where: {
              yachtId: targetItem.yacht.id,
              status: 'CONFIRMED',
              id: { not: liveBooking.id },
              startDate: { lt: eDate },
              endDate: { gt: sDate }
            },
            select: { id: true }
          }),
          tx.booking.findFirst({
            where: {
              yachtId: targetItem.yacht.id,
              status: { in: ['PENDING', 'APPROVED', 'ENQUIRY'] },
              id: { not: liveBooking.id },
              customerId: { not: customer.id },
              OR: [{ holdExpiresAt: { gt: now } }, { paymentStatus: 'PROCESSING' }],
              startDate: { lt: eDate },
              endDate: { gt: sDate }
            },
            select: { id: true }
          }),
          tx.availabilityBlock.findFirst({
            where: {
              yachtId: targetItem.yacht.id,
              startDate: { lt: eDate },
              endDate: { gt: sDate }
            },
            select: { id: true }
          }),
          tx.maintenancePeriod.findFirst({
            where: {
              yachtId: targetItem.yacht.id,
              startDate: { lt: eDate },
              endDate: { gt: sDate }
            },
            select: { id: true }
          })
        ]);

        if (conflictBooking || conflictHold || conflictBlock || conflictMaint) {
          throw new ConflictError(
            `Selected dates (${targetItem.startDate} to ${targetItem.endDate}) are unavailable on ${targetItem.yacht.name}.`
          );
        }

        await tx.customer.update({
          where: { id: customer.id },
          data: {
            fullName,
            phone: input.phone.trim()
          }
        });

        const payment = await tx.payment.create({
          data: {
            id: paymentId,
            checkoutReference,
            customerId: customer.id,
            stripePaymentIntentId: stripeRefId,
            amountCents: preview.totals.totalCents,
            currency: 'USD',
            status: 'PENDING',
            cartFingerprint: preview.cartFingerprint,
            idempotencyKey,
            expiresAt: holdExpiresAt
          }
        });

        const q = targetItem.quote;
        const pricingUpdate: Prisma.BookingUpdateInput = preview.existingBooking!.lockedPricing
          ? {}
          : {
              baseRateCents: q.baseRateCents,
              seasonalAdjustmentCents: q.seasonalAdjustmentCents,
              weekendAdjustmentCents: q.weekendAdjustmentCents,
              guestSurchargeCents: q.guestSurchargeCents,
              extrasCents: q.extrasCents,
              discountCents: q.discountCents,
              taxCents: q.taxCents,
              totalCents: q.totalCents,
              pricingStatus: q.pricingStatus,
              pricingBreakdown: q as unknown as Prisma.InputJsonValue,
              services: {
                deleteMany: {},
                ...(q.services.length > 0
                  ? {
                      create: q.services.map((s) => ({
                        serviceId: s.serviceId,
                        serviceNameSnapshot: s.name,
                        quantity: s.quantity,
                        unitPriceCents: s.unitPriceCents,
                        totalCents: s.totalCents
                      }))
                    }
                  : {})
              }
            };

        const updatedBooking = await tx.booking.update({
          where: { id: liveBooking.id },
          data: {
            payment: { connect: { id: payment.id } },
            paymentStatus: 'PENDING',
            holdExpiresAt,
            occasion: input.occasion ?? liveBooking.occasion,
            specialRequests: input.specialRequests ?? liveBooking.specialRequests,
            billingDetails: sanitizedBilling,
            termsAcceptedAt: now,
            ...pricingUpdate
          },
          include: {
            yacht: { select: { id: true, name: true, slug: true } },
            destination: { select: { id: true, name: true, displayName: true } }
          }
        });

        return { payment, updatedBooking };
      });

      return {
        checkoutId: attached.payment.id,
        checkoutReference: attached.payment.checkoutReference,
        checkoutMode,
        checkoutUrl,
        clientSecret,
        publishableKey: stripeGateway.getPublishableKey(),
        paymentStatus: 'PENDING' as const,
        alreadyCompleted: false,
        holdExpiresAt: holdExpiresAt.toISOString(),
        cartFingerprint: preview.cartFingerprint,
        amountCents: attached.payment.amountCents,
        currency: 'USD' as const,
        bookings: [
          {
            id: attached.updatedBooking.id,
            referenceCode: attached.updatedBooking.referenceCode,
            cartItemId: attached.updatedBooking.cartItemId,
            status: attached.updatedBooking.status,
            yacht: attached.updatedBooking.yacht,
            destination: attached.updatedBooking.destination,
            startDate: formatCalendarDate(attached.updatedBooking.startDate),
            endDate: formatCalendarDate(attached.updatedBooking.endDate),
            durationDays: attached.updatedBooking.durationDays,
            totalGuests: attached.updatedBooking.totalGuests,
            totalCents: attached.updatedBooking.totalCents
          }
        ],
        preview
      };
    } catch (err) {
      await stripeGateway
        .cancelPaymentIntent(stripeRefId, `yb-rollback-cancel-${paymentId}`)
        .catch(() => {});
      throw err;
    }
  }

  const preGeneratedBookings = preview.items.map((item) => ({
    id: crypto.randomUUID(),
    referenceCode: generateBookingReference(),
    item
  }));

  const cartDescription = `Beast YATCH Charter (${checkoutReference}): ${preGeneratedBookings.map((b) => `${b.item.yacht.name} [${b.referenceCode}]`).join(', ')}`;
  const cartMeta = {
    source: 'yatchbeast_checkout',
    paymentId,
    checkoutReference,
    customerId: customer.id,
    bookingReferences: preGeneratedBookings.map((b) => b.referenceCode).join(',').slice(0, 480)
  };

  let cartStripeRefId = '';
  let cartClientSecret: string | null = null;
  let cartCheckoutUrl: string | null = null;
  let cartCheckoutMode: StripeCheckoutMode = 'PAYMENT_ELEMENT';

  if (useHostedCheckout && stripeGateway.createCheckoutSession) {
    const titleSummary =
      preGeneratedBookings.length === 1
        ? `${preGeneratedBookings[0].item.yacht.name} — ${preGeneratedBookings[0].item.durationDays}-Day Charter`
        : `Beast YATCH Multi-Vessel Charter (${preGeneratedBookings.length} Yachts)`;
    const hosted = await stripeGateway.createCheckoutSession({
      amountCents: preview.totals.totalCents,
      currency: env.STRIPE_CURRENCY,
      title: titleSummary,
      description: cartDescription,
      checkoutReference,
      customerEmail: input.email.trim().toLowerCase(),
      successUrl: `${appOrigin}/booking/confirmation/?checkout=${encodeURIComponent(checkoutReference)}&session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${appOrigin}/booking/?cancelled=1`,
      expiresAtUnix,
      metadata: cartMeta,
      idempotencyKey: `yb-cs-${paymentId}`
    });
    cartStripeRefId = hosted.paymentIntentId || hosted.id;
    cartCheckoutUrl = hosted.url;
    cartCheckoutMode = 'HOSTED_CHECKOUT';
  } else {
    const stripePi = await stripeGateway.createPaymentIntent({
      amountCents: preview.totals.totalCents,
      currency: env.STRIPE_CURRENCY,
      description: cartDescription,
      metadata: cartMeta,
      idempotencyKey: `yb-pi-${paymentId}`
    });
    cartStripeRefId = stripePi.id;
    cartClientSecret = stripePi.clientSecret;
    cartCheckoutMode = 'PAYMENT_ELEMENT';
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      // Lock target yachts in deterministic UUID order to prevent deadlocks
      const uniqueYachtIds = [...new Set(preview.items.map((it) => it.yacht.id))].sort();
      for (const yId of uniqueYachtIds) {
        await tx.$queryRaw`SELECT id FROM yachts WHERE id = ${yId}::uuid FOR UPDATE`;
      }

      // Re-verify availability inside lock
      for (const entry of preGeneratedBookings) {
        const sDate = parseCalendarDate(entry.item.startDate);
        const eDate = parseCalendarDate(entry.item.endDate);

        const [conflictBooking, conflictHold, conflictBlock, conflictMaint] = await Promise.all([
          tx.booking.findFirst({
            where: {
              yachtId: entry.item.yacht.id,
              status: 'CONFIRMED',
              startDate: { lt: eDate },
              endDate: { gt: sDate }
            },
            select: { id: true }
          }),
          tx.booking.findFirst({
            where: {
              yachtId: entry.item.yacht.id,
              status: { in: ['PENDING', 'APPROVED', 'ENQUIRY'] },
              customerId: { not: customer.id },
              OR: [{ holdExpiresAt: { gt: now } }, { paymentStatus: 'PROCESSING' }],
              startDate: { lt: eDate },
              endDate: { gt: sDate }
            },
            select: { id: true }
          }),
          tx.availabilityBlock.findFirst({
            where: {
              yachtId: entry.item.yacht.id,
              startDate: { lt: eDate },
              endDate: { gt: sDate }
            },
            select: { id: true }
          }),
          tx.maintenancePeriod.findFirst({
            where: {
              yachtId: entry.item.yacht.id,
              startDate: { lt: eDate },
              endDate: { gt: sDate }
            },
            select: { id: true }
          })
        ]);

        if (conflictBooking || conflictHold || conflictBlock || conflictMaint) {
          throw new ConflictError(
            `Selected dates (${entry.item.startDate} to ${entry.item.endDate}) were just reserved on ${entry.item.yacht.name}.`
          );
        }
      }

      await tx.customer.update({
        where: { id: customer.id },
        data: {
          fullName,
          phone: input.phone.trim()
        }
      });

      const payment = await tx.payment.create({
        data: {
          id: paymentId,
          checkoutReference,
          customerId: customer.id,
          stripePaymentIntentId: cartStripeRefId,
          amountCents: preview.totals.totalCents,
          currency: 'USD',
          status: 'PENDING',
          cartFingerprint: preview.cartFingerprint,
          idempotencyKey,
          expiresAt: holdExpiresAt
        }
      });

      const createdBookings = [];
      for (const entry of preGeneratedBookings) {
        const q = entry.item.quote;
        const b = await tx.booking.create({
          data: {
            id: entry.id,
            referenceCode: entry.referenceCode,
            checkoutGroupId,
            cartItemId: entry.item.cartItemId,
            paymentId: payment.id,
            customerId: customer.id,
            yachtId: entry.item.yacht.id,
            destinationId: entry.item.destination.id,
            startDate: parseCalendarDate(entry.item.startDate),
            endDate: parseCalendarDate(entry.item.endDate),
            durationDays: q.durationDays,
            departureTime: entry.item.departureTime,
            returnTime: entry.item.returnTime,
            adults: q.adults,
            children: q.children,
            totalGuests: q.totalGuests,
            charterStyle: q.charterStyle,
            occasion: input.occasion ?? null,
            specialRequests: input.specialRequests ?? null,
            status: 'PENDING',
            holdExpiresAt,
            pricingStatus: q.pricingStatus,
            pricingStatusReason: q.pricingStatusReason,
            baseRateCents: q.baseRateCents,
            extrasCents: q.extrasCents,
            seasonalAdjustmentCents: q.seasonalAdjustmentCents,
            weekendAdjustmentCents: q.weekendAdjustmentCents,
            guestSurchargeCents: q.guestSurchargeCents,
            discountCents: q.discountCents,
            taxCents: q.taxCents,
            totalCents: q.totalCents,
            currency: 'USD',
            pricingBreakdown: q as unknown as Prisma.InputJsonValue,
            billingDetails: sanitizedBilling,
            termsAcceptedAt: now,
            paymentStatus: 'PENDING',
            paymentProviderRef: cartStripeRefId,
            services:
              q.services.length > 0
                ? {
                    create: q.services.map((s) => ({
                      serviceId: s.serviceId,
                      serviceNameSnapshot: s.name,
                      quantity: s.quantity,
                      unitPriceCents: s.unitPriceCents,
                      totalCents: s.totalCents
                    }))
                  }
                : undefined,
            statusHistory: {
              create: {
                fromStatus: null,
                toStatus: 'PENDING',
                reason: 'Temporary checkout reservation hold created awaiting Stripe payment'
              }
            }
          },
          include: {
            yacht: { select: { id: true, name: true, slug: true } },
            destination: { select: { id: true, name: true, displayName: true } }
          }
        });
        createdBookings.push(b);
      }

      return { payment, createdBookings };
    });

    return {
      checkoutId: created.payment.id,
      checkoutReference: created.payment.checkoutReference,
      checkoutMode: cartCheckoutMode,
      checkoutUrl: cartCheckoutUrl,
      clientSecret: cartClientSecret,
      publishableKey: stripeGateway.getPublishableKey(),
      paymentStatus: 'PENDING' as const,
      alreadyCompleted: false,
      holdExpiresAt: holdExpiresAt.toISOString(),
      cartFingerprint: preview.cartFingerprint,
      amountCents: created.payment.amountCents,
      currency: 'USD' as const,
      bookings: created.createdBookings.map((b) => ({
        id: b.id,
        referenceCode: b.referenceCode,
        cartItemId: b.cartItemId,
        status: b.status,
        yacht: b.yacht,
        destination: b.destination,
        startDate: formatCalendarDate(b.startDate),
        endDate: formatCalendarDate(b.endDate),
        durationDays: b.durationDays,
        totalGuests: b.totalGuests,
        totalCents: b.totalCents
      })),
      preview
    };
  } catch (err) {
    // Database transaction failed or conflicted -> immediately cancel uncharged Stripe session/intent
    await stripeGateway
      .cancelPaymentIntent(cartStripeRefId, `yb-rollback-cancel-${paymentId}`)
      .catch(() => {});
    throw err;
  }
}

/**
 * Authoritative state machine synchronizing Payment & Booking records with a verified Stripe PaymentIntent.
 * Safe against duplicate calls, out-of-order webhooks, post-expiry late payments, and availability conflicts.
 */
export async function synchronizePaymentIntentState(
  prisma: PrismaClient,
  stripeGateway: StripeGateway,
  notifications: NotificationsService,
  env: AppEnv,
  paymentId: string,
  intent: NormalizedStripePaymentIntent,
  options: { now?: Date; logger?: FastifyBaseLogger; forceFailureMessage?: string | null } = {}
): Promise<{
  paymentStatus: PaymentStatus;
  bookingStatus: BookingStatus;
  reconciliationRequired: boolean;
  conflictAutoRefunded: boolean;
}> {
  const now = options.now ?? new Date();

  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      customer: true,
      bookings: {
        include: {
          yacht: { select: { id: true, name: true, slug: true } },
          destination: { select: { id: true, name: true, displayName: true } }
        },
        orderBy: { createdAt: 'asc' }
      }
    }
  });

  if (!payment || payment.bookings.length === 0) {
    throw new NotFoundError('Payment record not found.');
  }

  // Promote Hosted Checkout Session ID (cs_...) to its underlying PaymentIntent ID (pi_...) when settled
  if (payment.stripePaymentIntentId.startsWith('cs_') && intent.id.startsWith('pi_')) {
    await prisma.$transaction([
      prisma.payment.update({
        where: { id: payment.id },
        data: { stripePaymentIntentId: intent.id }
      }),
      prisma.booking.updateMany({
        where: { paymentId: payment.id },
        data: { paymentProviderRef: intent.id }
      })
    ]);
    payment.stripePaymentIntentId = intent.id;
  }

  // 1. Strict identifier, currency, and amount verification
  if (intent.id !== payment.stripePaymentIntentId) {
    throw new BadRequestError('Stripe PaymentIntent identifier mismatch.');
  }

  const currencyMatches = intent.currency.toLowerCase() === payment.currency.toLowerCase();
  const amountMatches =
    intent.amount === payment.amountCents &&
    (intent.status !== 'succeeded' || intent.amountReceived === payment.amountCents);

  if (!currencyMatches || !amountMatches) {
    const mismatchMsg = `Stripe payment mismatch: expected ${payment.amountCents} ${payment.currency}, received amount=${intent.amount} received=${intent.amountReceived} ${intent.currency.toUpperCase()}.`;
    await prisma.$transaction([
      prisma.payment.update({
        where: { id: payment.id },
        data: {
          reconciliationRequired: true,
          reconciliationReason: mismatchMsg
        }
      }),
      prisma.auditLog.create({
        data: {
          action: 'PAYMENT_AMOUNT_MISMATCH_BLOCKED',
          entityType: 'Payment',
          entityId: payment.id,
          metadata: {
            checkoutReference: payment.checkoutReference,
            expectedCents: payment.amountCents,
            actualAmount: intent.amount,
            actualReceived: intent.amountReceived,
            expectedCurrency: payment.currency,
            actualCurrency: intent.currency
          }
        }
      })
    ]);

    await notifications.notifyReconciliationAlert({
      bookingId: payment.bookings[0]?.id,
      checkoutReference: payment.checkoutReference,
      stripePaymentIntentId: payment.stripePaymentIntentId,
      customerEmail: payment.customer.email,
      customerName: payment.customer.fullName,
      summary: mismatchMsg,
      autoRefunded: false
    });

    throw new BadRequestError(
      'Payment verification failed due to an amount or currency mismatch. Reservation was not confirmed.'
    );
  }

  // 2. Handle SUCCEEDED payment
  if (intent.status === 'succeeded') {
    if (
      TERMINAL_PAYMENT_STATUSES.has(payment.status) &&
      payment.bookings.every((b) => b.status === 'CONFIRMED' || payment.status === 'REFUNDED')
    ) {
      return {
        paymentStatus: payment.status,
        bookingStatus: payment.bookings[0].status,
        reconciliationRequired: payment.reconciliationRequired,
        conflictAutoRefunded: false
      };
    }

    const ourBookingIds = payment.bookings.map((b) => b.id);
    let conflictDetected = false;
    let conflictReason = '';

    try {
      await prisma.$transaction(async (tx) => {
        const uniqueYachtIds = [...new Set(payment.bookings.map((b) => b.yachtId))].sort();
        for (const yId of uniqueYachtIds) {
          await tx.$queryRaw`SELECT id FROM yachts WHERE id = ${yId}::uuid FOR UPDATE`;
        }

        for (const bk of payment.bookings) {
          const [overlapConfirmed, activeHold, overlapBlock, overlapMaint] = await Promise.all([
            tx.booking.findFirst({
              where: {
                yachtId: bk.yachtId,
                status: 'CONFIRMED',
                id: { notIn: ourBookingIds },
                startDate: { lt: bk.endDate },
                endDate: { gt: bk.startDate }
              },
              select: { referenceCode: true }
            }),
            tx.booking.findFirst({
              where: {
                yachtId: bk.yachtId,
                id: { notIn: ourBookingIds },
                status: { in: ['PENDING', 'APPROVED', 'ENQUIRY'] },
                OR: [{ holdExpiresAt: { gt: now } }, { paymentStatus: 'PROCESSING' }],
                startDate: { lt: bk.endDate },
                endDate: { gt: bk.startDate }
              },
              select: { id: true }
            }),
            tx.availabilityBlock.findFirst({
              where: {
                yachtId: bk.yachtId,
                startDate: { lt: bk.endDate },
                endDate: { gt: bk.startDate }
              },
              select: { id: true, reason: true }
            }),
            tx.maintenancePeriod.findFirst({
              where: {
                yachtId: bk.yachtId,
                startDate: { lt: bk.endDate },
                endDate: { gt: bk.startDate }
              },
              select: { id: true, title: true }
            })
          ]);

          if (overlapConfirmed || activeHold || overlapBlock || overlapMaint) {
            conflictDetected = true;
            conflictReason = overlapConfirmed
              ? `Dates conflicted with confirmed reservation ${overlapConfirmed.referenceCode} on ${bk.yacht.name}`
              : `Dates conflicted with another active hold, vessel block, or maintenance on ${bk.yacht.name}`;
            return;
          }
        }

        await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: 'SUCCEEDED',
            amountReceivedCents: intent.amountReceived,
            stripeLatestChargeId: intent.latestChargeId ?? payment.stripeLatestChargeId,
            paymentMethodBrand: intent.paymentMethodBrand ?? payment.paymentMethodBrand,
            paymentMethodLast4: intent.paymentMethodLast4 ?? payment.paymentMethodLast4,
            failureCode: null,
            failureMessage: null,
            paidAt: payment.paidAt ?? now
          }
        });

        for (const bk of payment.bookings) {
          if (bk.status !== 'CONFIRMED') {
            await tx.bookingStatusHistory.create({
              data: {
                bookingId: bk.id,
                fromStatus: bk.status,
                toStatus: 'CONFIRMED',
                reason: 'Verified Stripe card payment succeeded'
              }
            });
          }
          await tx.booking.update({
            where: { id: bk.id },
            data: {
              status: 'CONFIRMED',
              paymentStatus: 'SUCCEEDED',
              paymentProviderRef: intent.id,
              amountPaidCents: bk.totalCents,
              paidAt: bk.paidAt ?? now,
              holdExpiresAt: null,
              cancelledAt: null
            }
          });
        }

        await tx.auditLog.create({
          data: {
            action: 'PAYMENT_CONFIRMED',
            entityType: 'Payment',
            entityId: payment.id,
            metadata: {
              checkoutReference: payment.checkoutReference,
              stripePaymentIntentId: intent.id,
              amountReceivedCents: intent.amountReceived,
              bookingReferences: payment.bookings.map((b) => b.referenceCode)
            }
          }
        });
      });
    } catch (err: any) {
      if (
        err?.code === 'P2004' ||
        err?.meta?.code === '23P01' ||
        String(err?.message).includes('bookings_no_overlap_confirmed')
      ) {
        conflictDetected = true;
        conflictReason = 'PostgreSQL overlapping confirmed charter constraint triggered';
      } else {
        throw err;
      }
    }

    // Safe Reconciliation & Automatic Refund if yacht became unavailable after hold expiration
    if (conflictDetected) {
      let autoRefunded = false;
      let stripeRefundId = '';

      try {
        const refund = await stripeGateway.createRefund({
          paymentIntentId: intent.id,
          amountCents: intent.amountReceived,
          reason: 'duplicate',
          metadata: {
            checkoutReference: payment.checkoutReference,
            reason: 'availability_conflict_auto_refund'
          },
          idempotencyKey: `yb-autorefund-${payment.id}`
        });
        autoRefunded = refund.status === 'succeeded' || refund.status === 'pending';
        stripeRefundId = refund.id;

        await prisma.$transaction(async (tx) => {
          await tx.payment.update({
            where: { id: payment.id },
            data: {
              status: 'REFUNDED',
              amountReceivedCents: intent.amountReceived,
              amountRefundedCents: refund.amount,
              paidAt: now,
              cancelledAt: now,
              reconciliationRequired: false,
              reconciliationReason: `${conflictReason}; automatic full refund (${refund.id}) issued.`
            }
          });

          await tx.paymentRefund.upsert({
            where: { stripeRefundId: refund.id },
            update: {
              status: refund.status === 'succeeded' ? 'SUCCEEDED' : 'PENDING',
              amountCents: refund.amount
            },
            create: {
              paymentId: payment.id,
              stripeRefundId: refund.id,
              amountCents: refund.amount,
              currency: 'USD',
              status: refund.status === 'succeeded' ? 'SUCCEEDED' : 'PENDING',
              reason: `Automatic conflict refund: ${conflictReason}`
            }
          });

          for (const bk of payment.bookings) {
            await tx.booking.update({
              where: { id: bk.id },
              data: {
                status: 'CANCELLED',
                paymentStatus: 'REFUNDED',
                amountPaidCents: bk.totalCents,
                amountRefundedCents: bk.totalCents,
                cancelledAt: now,
                holdExpiresAt: null
              }
            });
            await tx.bookingStatusHistory.create({
              data: {
                bookingId: bk.id,
                fromStatus: bk.status,
                toStatus: 'CANCELLED',
                reason: `Unavailable dates at payment capture (${conflictReason}); full Stripe refund ${refund.id} issued automatically`
              }
            });
          }

          await tx.auditLog.create({
            data: {
              action: 'PAYMENT_CONFLICT_AUTO_REFUNDED',
              entityType: 'Payment',
              entityId: payment.id,
              metadata: {
                checkoutReference: payment.checkoutReference,
                stripePaymentIntentId: intent.id,
                stripeRefundId: refund.id,
                conflictReason
              }
            }
          });
        });
      } catch (refundErr) {
        // Automatic refund call failed -> mark reconciliationRequired=true for urgent admin handling
        await prisma.$transaction(async (tx) => {
          await tx.payment.update({
            where: { id: payment.id },
            data: {
              status: 'SUCCEEDED',
              amountReceivedCents: intent.amountReceived,
              paidAt: now,
              reconciliationRequired: true,
              reconciliationReason: `URGENT: ${conflictReason}, and automatic Stripe refund failed (${refundErr instanceof Error ? refundErr.message : 'error'}). Issue manual refund immediately.`
            }
          });

          for (const bk of payment.bookings) {
            await tx.booking.update({
              where: { id: bk.id },
              data: {
                status: 'CANCELLED',
                paymentStatus: 'SUCCEEDED',
                amountPaidCents: bk.totalCents,
                cancelledAt: now,
                holdExpiresAt: null
              }
            });
            await tx.bookingStatusHistory.create({
              data: {
                bookingId: bk.id,
                fromStatus: bk.status,
                toStatus: 'CANCELLED',
                reason: `Unavailable dates at payment capture; flagged for immediate manual refund reconciliation`
              }
            });
          }

          await tx.auditLog.create({
            data: {
              action: 'PAYMENT_RECONCILIATION_REQUIRED',
              entityType: 'Payment',
              entityId: payment.id,
              metadata: {
                checkoutReference: payment.checkoutReference,
                stripePaymentIntentId: intent.id,
                conflictReason
              }
            }
          });
        });
      }

      if (autoRefunded) {
        await notifications.notifyRefundIssued({
          bookingId: payment.bookings[0].id,
          referenceCode: payment.bookings.map((b) => b.referenceCode).join(', '),
          customerName: payment.customer.fullName,
          customerEmail: payment.customer.email,
          yachtName: payment.bookings.map((b) => b.yacht.name).join(', '),
          refundAmountCents: intent.amountReceived,
          currency: 'USD',
          stripeRefundId,
          isPartial: false,
          customerNote:
            'Your selected yacht dates became unavailable after checkout hold expiration, so your card payment was automatically refunded in full.'
        });
      }

      await notifications.notifyReconciliationAlert({
        bookingId: payment.bookings[0].id,
        checkoutReference: payment.checkoutReference,
        stripePaymentIntentId: intent.id,
        customerEmail: payment.customer.email,
        customerName: payment.customer.fullName,
        summary: autoRefunded
          ? `${conflictReason}. Automatic full refund ${stripeRefundId} succeeded.`
          : `${conflictReason}. Automatic refund failed — manual admin refund required immediately.`,
        autoRefunded
      });

      return {
        paymentStatus: autoRefunded ? 'REFUNDED' : 'SUCCEEDED',
        bookingStatus: 'CANCELLED',
        reconciliationRequired: !autoRefunded,
        conflictAutoRefunded: autoRefunded
      };
    }

    // Send confirmation & payment receipt emails AT MOST ONCE across concurrent verify + webhook calls
    const claimedReceipt = await prisma.payment.updateMany({
      where: { id: payment.id, receiptSentAt: null },
      data: { receiptSentAt: now }
    });

    if (claimedReceipt.count === 1) {
      const cardSummary =
        intent.paymentMethodBrand && intent.paymentMethodLast4
          ? `${intent.paymentMethodBrand.toUpperCase()} •••• ${intent.paymentMethodLast4}`
          : null;

      const confirmationUrl = `${env.APP_ORIGIN.replace(/\/$/, '')}/booking/confirmation/?checkout=${encodeURIComponent(payment.checkoutReference)}`;

      await notifications.notifyCheckoutConfirmedAndReceipt({
        primaryBookingId: payment.bookings[0].id,
        checkoutReference: payment.checkoutReference,
        customerName: payment.customer.fullName,
        customerEmail: payment.customer.email,
        amountPaidCents: intent.amountReceived,
        currency: 'USD',
        stripePaymentIntentId: intent.id,
        cardSummary,
        confirmationUrl,
        bookings: payment.bookings.map((b) => ({
          bookingId: b.id,
          referenceCode: b.referenceCode,
          yachtName: b.yacht.name,
          destinationName: b.destination.displayName,
          startDate: formatCalendarDate(b.startDate),
          endDate: formatCalendarDate(b.endDate),
          durationDays: b.durationDays,
          departureTime: b.departureTime,
          returnTime: b.returnTime,
          totalGuests: b.totalGuests,
          charterStyle: b.charterStyle,
          totalCents: b.totalCents
        }))
      });
    }

    return {
      paymentStatus: 'SUCCEEDED',
      bookingStatus: 'CONFIRMED',
      reconciliationRequired: false,
      conflictAutoRefunded: false
    };
  }

  // Out-of-order guard: never downgrade an already settled/refunded/cancelled payment
  if (TERMINAL_PAYMENT_STATUSES.has(payment.status) || payment.status === 'CANCELLED') {
    return {
      paymentStatus: payment.status,
      bookingStatus: payment.bookings[0].status,
      reconciliationRequired: payment.reconciliationRequired,
      conflictAutoRefunded: false
    };
  }

  // 3. Handle PROCESSING
  if (intent.status === 'processing') {
    await prisma.$transaction([
      prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'PROCESSING', failureCode: null, failureMessage: null }
      }),
      prisma.booking.updateMany({
        where: {
          paymentId: payment.id,
          status: { in: ['PENDING', 'APPROVED', 'ENQUIRY', 'CONFIRMED'] }
        },
        data: { paymentStatus: 'PROCESSING' }
      })
    ]);
    return {
      paymentStatus: 'PROCESSING',
      bookingStatus: payment.bookings[0].status,
      reconciliationRequired: false,
      conflictAutoRefunded: false
    };
  }

  // 4. Handle REQUIRES_ACTION (e.g. 3D Secure / SCA pending)
  if (intent.status === 'requires_action') {
    await prisma.$transaction([
      prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'REQUIRES_ACTION' }
      }),
      prisma.booking.updateMany({
        where: {
          paymentId: payment.id,
          status: { in: ['PENDING', 'APPROVED', 'ENQUIRY', 'CONFIRMED'] }
        },
        data: { paymentStatus: 'REQUIRES_ACTION' }
      })
    ]);
    return {
      paymentStatus: 'REQUIRES_ACTION',
      bookingStatus: payment.bookings[0].status,
      reconciliationRequired: false,
      conflictAutoRefunded: false
    };
  }

  // 5. Handle CANCELED
  if (intent.status === 'canceled') {
    let resultingBookingStatus: BookingStatus = 'CANCELLED';
    await prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: 'CANCELLED', cancelledAt: now }
      });
      for (const bk of payment.bookings) {
        if (bk.status === 'PENDING') {
          await tx.booking.update({
            where: { id: bk.id },
            data: {
              status: 'CANCELLED',
              paymentStatus: 'CANCELLED',
              cancelledAt: now,
              holdExpiresAt: null
            }
          });
          await tx.bookingStatusHistory.create({
            data: {
              bookingId: bk.id,
              fromStatus: 'PENDING',
              toStatus: 'CANCELLED',
              reason: 'Stripe PaymentIntent cancelled'
            }
          });
        } else if (['APPROVED', 'ENQUIRY', 'CONFIRMED'].includes(bk.status)) {
          resultingBookingStatus = bk.status;
          await tx.booking.update({
            where: { id: bk.id },
            data: {
              paymentId: null,
              paymentStatus: 'PENDING',
              holdExpiresAt: null
            }
          });
        }
      }
    });

    return {
      paymentStatus: 'CANCELLED',
      bookingStatus: resultingBookingStatus,
      reconciliationRequired: false,
      conflictAutoRefunded: false
    };
  }

  // 6. Handle FAILED (requires_payment_method with last_payment_error or explicit failure event)
  const failMessage = options.forceFailureMessage ?? intent.lastErrorMessage;
  if (intent.lastErrorCode || failMessage) {
    await prisma.$transaction([
      prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: 'FAILED',
          failureCode: intent.lastErrorCode ?? 'payment_failed',
          failureMessage: failMessage ?? 'Card payment could not be completed.'
        }
      }),
      prisma.booking.updateMany({
        where: {
          paymentId: payment.id,
          status: { in: ['PENDING', 'APPROVED', 'ENQUIRY', 'CONFIRMED'] }
        },
        data: { paymentStatus: 'FAILED' }
      })
    ]);
    return {
      paymentStatus: 'FAILED',
      bookingStatus: payment.bookings[0].status,
      reconciliationRequired: false,
      conflictAutoRefunded: false
    };
  }

  return {
    paymentStatus: payment.status,
    bookingStatus: payment.bookings[0].status,
    reconciliationRequired: payment.reconciliationRequired,
    conflictAutoRefunded: false
  };
}

/**
 * Verifies and processes incoming signed Stripe webhook events idempotently.
 */
export async function handleStripeWebhookEvent(
  prisma: PrismaClient,
  stripeGateway: StripeGateway,
  notifications: NotificationsService,
  env: AppEnv,
  rawBody: Buffer,
  signature: string,
  options: { now?: Date; logger?: FastifyBaseLogger } = {}
): Promise<{ received: true; duplicate?: boolean; status: string }> {
  const now = options.now ?? new Date();
  const event = stripeGateway.constructWebhookEvent(rawBody, signature);

  const existingEvent = await prisma.stripeWebhookEvent.findUnique({
    where: { stripeEventId: event.id }
  });

  if (existingEvent && (existingEvent.status === 'PROCESSED' || existingEvent.status === 'IGNORED')) {
    return { received: true, duplicate: true, status: existingEvent.status };
  }

  const eventRecord = existingEvent
    ? await prisma.stripeWebhookEvent.update({
        where: { id: existingEvent.id },
        data: { status: 'PROCESSING', errorMessage: null }
      })
    : await prisma.stripeWebhookEvent.create({
        data: {
          stripeEventId: event.id,
          eventType: event.type,
          livemode: Boolean(event.livemode),
          status: 'PROCESSING'
        }
      });

  try {
    if (
      event.type === 'payment_intent.succeeded' ||
      event.type === 'payment_intent.processing' ||
      event.type === 'payment_intent.requires_action' ||
      event.type === 'payment_intent.payment_failed' ||
      event.type === 'payment_intent.canceled'
    ) {
      const piObj = event.data.object as Stripe.PaymentIntent;
      const normalized = normalizePaymentIntent(piObj);

      let payment = await prisma.payment.findUnique({
        where: { stripePaymentIntentId: normalized.id },
        select: { id: true, stripePaymentIntentId: true }
      });

      if (
        !payment &&
        normalized.metadata?.paymentId &&
        UUID_RE_CHECK.test(normalized.metadata.paymentId)
      ) {
        const byMeta = await prisma.payment.findUnique({
          where: { id: normalized.metadata.paymentId },
          select: { id: true, stripePaymentIntentId: true }
        });
        if (byMeta && byMeta.stripePaymentIntentId.startsWith('cs_')) {
          payment = byMeta;
        }
      }

      if (!payment) {
        await prisma.stripeWebhookEvent.update({
          where: { id: eventRecord.id },
          data: {
            stripeObjectId: normalized.id,
            status: 'IGNORED',
            processedAt: now
          }
        });
        return { received: true, status: 'IGNORED' };
      }

      const forcedFail =
        event.type === 'payment_intent.payment_failed' && !normalized.lastErrorMessage
          ? 'Your card issuer declined this payment.'
          : undefined;

      await synchronizePaymentIntentState(
        prisma,
        stripeGateway,
        notifications,
        env,
        payment.id,
        normalized,
        { now, logger: options.logger, forceFailureMessage: forcedFail }
      );

      await prisma.stripeWebhookEvent.update({
        where: { id: eventRecord.id },
        data: {
          paymentId: payment.id,
          stripeObjectId: normalized.id,
          status: 'PROCESSED',
          processedAt: now
        }
      });

      return { received: true, status: 'PROCESSED' };
    }

    if (
      event.type === 'checkout.session.completed' ||
      event.type === 'checkout.session.async_payment_succeeded' ||
      event.type === 'checkout.session.async_payment_failed' ||
      event.type === 'checkout.session.expired'
    ) {
      const csObj = event.data.object as Stripe.Checkout.Session;
      const normalizedCs = normalizeCheckoutSession(csObj);

      let payment = await prisma.payment.findUnique({
        where: { stripePaymentIntentId: normalizedCs.id },
        select: { id: true, amountCents: true, stripePaymentIntentId: true }
      });

      if (!payment && normalizedCs.paymentIntentId) {
        payment = await prisma.payment.findUnique({
          where: { stripePaymentIntentId: normalizedCs.paymentIntentId },
          select: { id: true, amountCents: true, stripePaymentIntentId: true }
        });
      }

      if (
        !payment &&
        normalizedCs.metadata?.paymentId &&
        UUID_RE_CHECK.test(normalizedCs.metadata.paymentId)
      ) {
        payment = await prisma.payment.findUnique({
          where: { id: normalizedCs.metadata.paymentId },
          select: { id: true, amountCents: true, stripePaymentIntentId: true }
        });
      }

      if (!payment) {
        await prisma.stripeWebhookEvent.update({
          where: { id: eventRecord.id },
          data: {
            stripeObjectId: normalizedCs.id,
            status: 'IGNORED',
            processedAt: now
          }
        });
        return { received: true, status: 'IGNORED' };
      }

      let resolvedIntent: NormalizedStripePaymentIntent;
      if (event.type === 'checkout.session.expired') {
        resolvedIntent = {
          id: payment.stripePaymentIntentId,
          status: 'canceled',
          amount: payment.amountCents,
          amountReceived: 0,
          currency: normalizedCs.currency || 'usd',
          clientSecret: null,
          latestChargeId: null,
          paymentMethodBrand: null,
          paymentMethodLast4: null,
          lastErrorCode: null,
          lastErrorMessage: null,
          metadata: normalizedCs.metadata
        };
      } else if (normalizedCs.paymentIntent) {
        resolvedIntent = normalizedCs.paymentIntent;
      } else {
        resolvedIntent = await stripeGateway.retrievePaymentIntent(
          normalizedCs.paymentIntentId || normalizedCs.id
        );
      }

      const forcedFail =
        event.type === 'checkout.session.async_payment_failed' && !resolvedIntent.lastErrorMessage
          ? 'Async payment could not be completed.'
          : undefined;

      await synchronizePaymentIntentState(
        prisma,
        stripeGateway,
        notifications,
        env,
        payment.id,
        resolvedIntent,
        { now, logger: options.logger, forceFailureMessage: forcedFail }
      );

      await prisma.stripeWebhookEvent.update({
        where: { id: eventRecord.id },
        data: {
          paymentId: payment.id,
          stripeObjectId: normalizedCs.id,
          status: 'PROCESSED',
          processedAt: now
        }
      });

      return { received: true, status: 'PROCESSED' };
    }

    if (event.type === 'charge.refunded') {
      const charge = event.data.object as Stripe.Charge;
      const piId =
        typeof charge.payment_intent === 'string'
          ? charge.payment_intent
          : charge.payment_intent?.id ?? null;

      if (!piId) {
        await prisma.stripeWebhookEvent.update({
          where: { id: eventRecord.id },
          data: { stripeObjectId: charge.id, status: 'IGNORED', processedAt: now }
        });
        return { received: true, status: 'IGNORED' };
      }

      const payment = await prisma.payment.findUnique({
        where: { stripePaymentIntentId: piId },
        include: {
          customer: true,
          bookings: {
            include: { yacht: { select: { name: true } } },
            orderBy: { createdAt: 'asc' }
          }
        }
      });

      if (!payment) {
        await prisma.stripeWebhookEvent.update({
          where: { id: eventRecord.id },
          data: { stripeObjectId: charge.id, status: 'IGNORED', processedAt: now }
        });
        return { received: true, status: 'IGNORED' };
      }

      const totalRefunded = Math.min(payment.amountCents, charge.amount_refunded ?? 0);
      if (totalRefunded > 0) {
        const isFull = totalRefunded >= payment.amountCents;
        const nextPayStatus: PaymentStatus = isFull ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
        const deltaRefund = Math.max(0, totalRefunded - payment.amountRefundedCents);

        const latestRefundObj = charge.refunds?.data?.[0];
        const stripeRefundId = latestRefundObj?.id || `ch_ref_${charge.id}_${totalRefunded}`;
        const targetBookingId =
          typeof latestRefundObj?.metadata?.bookingId === 'string'
            ? latestRefundObj.metadata.bookingId
            : null;

        let newlyRecordedRefund = false;
        const notifiedBookings: typeof payment.bookings = [];

        await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM payments WHERE id = ${payment.id}::uuid FOR UPDATE`;

          const existingRef = await tx.paymentRefund.findUnique({
            where: { stripeRefundId }
          });

          if (existingRef && existingRef.status !== 'SUCCEEDED') {
            await tx.paymentRefund.upsert({
              where: { stripeRefundId },
              update: { status: 'SUCCEEDED' },
              create: {
                paymentId: payment.id,
                stripeRefundId,
                amountCents: existingRef.amountCents,
                currency: 'USD',
                status: 'SUCCEEDED',
                reason: existingRef.reason ?? 'Webhook charge.refunded'
              }
            });
          }

          if (!existingRef && deltaRefund > 0) {
            newlyRecordedRefund = true;
            await tx.paymentRefund.create({
              data: {
                paymentId: payment.id,
                stripeRefundId,
                amountCents: latestRefundObj?.amount ?? deltaRefund,
                currency: 'USD',
                status: 'SUCCEEDED',
                reason: latestRefundObj?.reason ?? 'Webhook charge.refunded'
              }
            });
          }

          await tx.payment.update({
            where: { id: payment.id },
            data: {
              status: nextPayStatus,
              amountRefundedCents: Math.max(payment.amountRefundedCents, totalRefunded),
              reconciliationRequired: isFull ? false : payment.reconciliationRequired
            }
          });

          // Only allocate unrecorded external refund delta so admin per-booking allocations are preserved
          if (deltaRefund > 0) {
            const orderedBookings = targetBookingId
              ? [
                  ...payment.bookings.filter((b) => b.id === targetBookingId),
                  ...payment.bookings.filter((b) => b.id !== targetBookingId)
                ]
              : payment.bookings;

            let remainingDelta = deltaRefund;
            for (const bk of orderedBookings) {
              const bkPaid = bk.amountPaidCents > 0 ? bk.amountPaidCents : bk.totalCents;
              const bkCap = Math.max(0, bkPaid - bk.amountRefundedCents);
              const allocated = isFull ? bkCap : Math.min(bkCap, remainingDelta);
              if (allocated === 0 && (!isFull || bk.status === 'CANCELLED')) {
                continue;
              }
              remainingDelta = Math.max(0, remainingDelta - allocated);
              const nextBkRefunded = bk.amountRefundedCents + allocated;
              const isBkFull = nextBkRefunded >= bkPaid;
              const bkPayStatus: PaymentPlaceholderStatus = isBkFull
                ? 'REFUNDED'
                : nextBkRefunded > 0
                  ? 'PARTIALLY_REFUNDED'
                  : bk.paymentStatus;
              const shouldCancel = isBkFull && bk.status !== 'CANCELLED';

              if (shouldCancel) {
                await tx.bookingStatusHistory.create({
                  data: {
                    bookingId: bk.id,
                    fromStatus: bk.status,
                    toStatus: 'CANCELLED',
                    reason: `Full refund processed (${stripeRefundId})`
                  }
                });
              }

              await tx.booking.update({
                where: { id: bk.id },
                data: {
                  paymentStatus: bkPayStatus,
                  amountRefundedCents: nextBkRefunded,
                  ...(shouldCancel ? { status: 'CANCELLED', cancelledAt: now } : {})
                }
              });

              notifiedBookings.push(bk);
              if (!isFull && remainingDelta <= 0) {
                break;
              }
            }
          }
        });

        if (newlyRecordedRefund) {
          const affected = notifiedBookings.length > 0 ? notifiedBookings : payment.bookings;
          await notifications.notifyRefundIssued({
            bookingId: affected[0]?.id,
            referenceCode: affected.map((b) => b.referenceCode).join(', '),
            customerName: payment.customer.fullName,
            customerEmail: payment.customer.email,
            yachtName: affected.map((b) => b.yacht.name).join(', '),
            refundAmountCents: latestRefundObj?.amount ?? deltaRefund,
            currency: 'USD',
            stripeRefundId,
            isPartial: !isFull
          });
        }
      }

      await prisma.stripeWebhookEvent.update({
        where: { id: eventRecord.id },
        data: {
          paymentId: payment.id,
          stripeObjectId: charge.id,
          status: 'PROCESSED',
          processedAt: now
        }
      });

      return { received: true, status: 'PROCESSED' };
    }

    await prisma.stripeWebhookEvent.update({
      where: { id: eventRecord.id },
      data: { status: 'IGNORED', processedAt: now }
    });
    return { received: true, status: 'IGNORED' };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Webhook processing failed';
    await prisma.stripeWebhookEvent.update({
      where: { id: eventRecord.id },
      data: {
        status: 'FAILED',
        errorMessage: errMsg.slice(0, 500)
      }
    });
    throw err;
  }
}

/**
 * Authorized administrator refund execution with audit logging and customer notification.
 */
export async function issueAdminBookingRefund(
  prisma: PrismaClient,
  stripeGateway: StripeGateway,
  notifications: NotificationsService,
  request: FastifyRequest,
  params: {
    bookingId: string;
    amountCents?: number;
    reason: string;
  }
) {
  const booking = await prisma.booking.findUnique({
    where: { id: params.bookingId },
    include: {
      customer: true,
      yacht: { select: { id: true, name: true, slug: true } },
      payment: {
        include: {
          bookings: { select: { id: true, totalCents: true, status: true, referenceCode: true } }
        }
      }
    }
  });

  if (!booking) {
    throw new NotFoundError('Booking not found.');
  }

  if (!booking.payment) {
    throw new BadRequestError('This booking does not have an associated Stripe card payment.');
  }

  const payment = booking.payment;
  if (payment.status !== 'SUCCEEDED' && payment.status !== 'PARTIALLY_REFUNDED') {
    throw new BadRequestError(
      `Cannot refund payment in status '${payment.status}'. Only succeeded payments can be refunded.`
    );
  }

  const paymentRemaining = payment.amountReceivedCents - payment.amountRefundedCents;
  if (paymentRemaining <= 0) {
    throw new BadRequestError('This payment has already been refunded in full.');
  }

  const bookingPaid = booking.amountPaidCents > 0 ? booking.amountPaidCents : booking.totalCents;
  const bookingRemaining = Math.max(0, bookingPaid - booking.amountRefundedCents);
  const maxBookingRefundable = Math.min(paymentRemaining, bookingRemaining);
  if (maxBookingRefundable <= 0) {
    throw new BadRequestError('This booking has already been refunded in full.');
  }

  const refundAmount = params.amountCents ?? maxBookingRefundable;
  if (refundAmount <= 0 || refundAmount > maxBookingRefundable) {
    throw new BadRequestError(
      `Refund amount for ${booking.referenceCode} must be between $0.01 and $${(maxBookingRefundable / 100).toFixed(2)} USD.`
    );
  }

  const idempotencyKey = `yb-adm-ref-${booking.id}-${booking.amountRefundedCents}-${refundAmount}`;
  const stripeRefund = await stripeGateway.createRefund({
    paymentIntentId: payment.stripePaymentIntentId,
    amountCents: refundAmount,
    reason: 'requested_by_customer',
    metadata: {
      bookingId: booking.id,
      bookingReference: booking.referenceCode,
      checkoutReference: payment.checkoutReference,
      adminId: request.adminUser?.id ?? 'admin',
      reason: params.reason.slice(0, 250)
    },
    idempotencyKey
  });

  const newTotalRefunded = payment.amountRefundedCents + stripeRefund.amount;
  const isFullRefund = newTotalRefunded >= payment.amountReceivedCents;
  const nextPayStatus: PaymentStatus = isFullRefund ? 'REFUNDED' : 'PARTIALLY_REFUNDED';

  const newBookingRefunded = booking.amountRefundedCents + stripeRefund.amount;
  const isBookingFullyRefunded = newBookingRefunded >= bookingPaid;
  const nextBookingPayStatus: PaymentPlaceholderStatus = isBookingFullyRefunded
    ? 'REFUNDED'
    : 'PARTIALLY_REFUNDED';
  const now = new Date();

  const updated = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM payments WHERE id = ${payment.id}::uuid FOR UPDATE`;

    const refundRow = await tx.paymentRefund.upsert({
      where: { stripeRefundId: stripeRefund.id },
      update: {
        status: stripeRefund.status === 'succeeded' ? 'SUCCEEDED' : 'PENDING',
        amountCents: stripeRefund.amount
      },
      create: {
        paymentId: payment.id,
        stripeRefundId: stripeRefund.id,
        amountCents: stripeRefund.amount,
        currency: 'USD',
        status: stripeRefund.status === 'succeeded' ? 'SUCCEEDED' : 'PENDING',
        reason: params.reason,
        initiatedByAdminId: request.adminUser?.id ?? null
      }
    });

    const updatedPayment = await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: nextPayStatus,
        amountRefundedCents: newTotalRefunded,
        ...(isFullRefund ? { reconciliationRequired: false } : {})
      }
    });

    const shouldCancelBooking = isBookingFullyRefunded && booking.status !== 'CANCELLED';
    if (shouldCancelBooking) {
      await tx.bookingStatusHistory.create({
        data: {
          bookingId: booking.id,
          fromStatus: booking.status,
          toStatus: 'CANCELLED',
          changedByAdminId: request.adminUser?.id ?? null,
          reason: `Full booking refund issued (${stripeRefund.id}): ${params.reason}`
        }
      });
    }

    await tx.booking.update({
      where: { id: booking.id },
      data: {
        paymentStatus: nextBookingPayStatus,
        amountRefundedCents: newBookingRefunded,
        ...(shouldCancelBooking ? { status: 'CANCELLED', cancelledAt: now } : {})
      }
    });

    return { refundRow, updatedPayment };
  });

  await writeAuditLog(prisma, request, {
    action: 'PAYMENT_REFUND_ISSUED',
    entityType: 'Payment',
    entityId: payment.id,
    metadata: {
      bookingId: booking.id,
      bookingReference: booking.referenceCode,
      checkoutReference: payment.checkoutReference,
      stripeRefundId: stripeRefund.id,
      refundAmountCents: stripeRefund.amount,
      isBookingFullyRefunded,
      isFullRefund,
      reason: params.reason
    }
  });

  await notifications.notifyRefundIssued({
    bookingId: booking.id,
    referenceCode: booking.referenceCode,
    customerName: booking.customer.fullName,
    customerEmail: booking.customer.email,
    yachtName: booking.yacht.name,
    refundAmountCents: stripeRefund.amount,
    currency: 'USD',
    stripeRefundId: stripeRefund.id,
    isPartial: !isBookingFullyRefunded
  });

  return {
    refund: updated.refundRow,
    payment: updated.updatedPayment
  };
}
