import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError
} from '../../utils/errors.js';
import { formatCalendarDate } from '../../utils/dates.js';
import { writeAuditLog } from '../../plugins/auth.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import {
  createOrReuseCheckoutSession,
  handleStripeWebhookEvent,
  issueAdminBookingRefund,
  previewCheckout,
  synchronizePaymentIntentState
} from './checkout.service.js';
import { OfficialStripeGateway, type StripeGateway } from './stripe.service.js';

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const FORBIDDEN_CARD_KEYS = [
  'cardNumber',
  'card_number',
  'pan',
  'cvv',
  'cvc',
  'securityCode',
  'expMonth',
  'expYear',
  'rawCard'
];

function rejectRawCardFields(rawBody: unknown): void {
  if (!rawBody || typeof rawBody !== 'object') return;
  const obj = rawBody as Record<string, unknown>;
  for (const key of FORBIDDEN_CARD_KEYS) {
    if (key in obj) {
      throw new BadRequestError(
        'Sensitive payment card credentials must never be sent to YachtBeast servers. Use the Stripe Payment Element.'
      );
    }
  }
}

const cartItemSchema = z
  .object({
    cartItemId: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[A-Za-z0-9_.:-]+$/, 'Invalid cart item identifier')
      .optional(),
    yacht: z.string().trim().min(1).max(160),
    destination: z.string().trim().min(1).max(160),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    departureTime: z.string().regex(TIME_RE).default('09:00'),
    returnTime: z.string().regex(TIME_RE).default('17:00'),
    adults: z.coerce.number().int().min(1).max(50),
    children: z.coerce.number().int().min(0).max(30).default(0),
    charterStyle: z
      .string()
      .transform((v) => v.toUpperCase())
      .pipe(z.enum(['DAY', 'OVERNIGHT']))
      .default('DAY')
  })
  .strict();

const billingDetailsSchema = z
  .object({
    firstName: z.string().trim().min(1, 'Billing first name is required.').max(80),
    lastName: z.string().trim().min(1, 'Billing last name is required.').max(80),
    country: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/, 'Billing country must be a 2-letter ISO code (e.g. US).')
      .default('US'),
    postalCode: z
      .string()
      .trim()
      .min(3, 'Postal / ZIP code is required.')
      .max(20)
      .regex(/^[A-Za-z0-9 -]+$/, 'Invalid postal / ZIP code.'),
    line1: z.string().trim().max(160).optional(),
    city: z.string().trim().max(100).optional(),
    state: z.string().trim().max(80).optional()
  })
  .strict();

const bookingIdOrRefSchema = z
  .string()
  .trim()
  .min(3)
  .max(120)
  .regex(/^[A-Za-z0-9_.:-]+$/, 'Invalid booking reference');

const checkoutPreviewSchema = z
  .object({
    bookingId: bookingIdOrRefSchema.optional(),
    items: z.array(cartItemSchema).max(10).optional(),
    serviceIds: z.array(z.string().uuid()).max(20).optional(),
    discountCode: z.string().trim().max(64).optional()
  })
  .strict()
  .refine((data) => Boolean(data.bookingId) || Boolean(data.items && data.items.length > 0), {
    message: 'Your Trip Cart is empty. Please select at least one yacht or reservation before checkout.',
    path: ['items']
  });

const checkoutSessionSchema = z
  .object({
    bookingId: bookingIdOrRefSchema.optional(),
    firstName: z.string().trim().min(1, 'First name is required.').max(80),
    lastName: z.string().trim().min(1, 'Last name is required.').max(80),
    email: z.string().trim().email('Valid email address is required.').max(200),
    phone: z
      .string()
      .trim()
      .min(7, 'Valid phone number is required.')
      .max(40)
      .regex(/^[+0-9() .\-]+$/, 'Phone number contains invalid characters.'),
    billingDetails: billingDetailsSchema,
    items: z.array(cartItemSchema).max(10).optional(),
    serviceIds: z.array(z.string().uuid()).max(20).optional(),
    discountCode: z.string().trim().max(64).optional(),
    occasion: z.string().trim().max(120).optional(),
    specialRequests: z.string().trim().max(3000).optional(),
    reviewedTotalCents: z.number().int().nonnegative().optional(),
    preferHostedCheckout: z.boolean().optional(),
    termsAccepted: z.literal(true, {
      message: 'You must accept the Charter Terms & Cancellation Policy before payment.'
    }),
    idempotencyKey: z
      .string()
      .trim()
      .min(8)
      .max(128)
      .regex(/^[A-Za-z0-9_.:-]+$/)
      .optional()
  })
  .strict()
  .refine((data) => Boolean(data.bookingId) || Boolean(data.items && data.items.length > 0), {
    message: 'Please select a yacht or approved reservation before initializing payment.',
    path: ['items']
  });

const verifyCheckoutBodySchema = z
  .object({
    cartFingerprint: z.string().trim().min(16).max(128).optional()
  })
  .strict()
  .optional();

const adminRefundSchema = z
  .object({
    amountCents: z.coerce.number().int().positive().max(100_000_000).optional(),
    reason: z.string().trim().min(3, 'Refund audit reason is required.').max(500)
  })
  .strict();

const adminStripeSettingsSchema = z
  .object({
    stripeSecretKey: z.string().trim().max(240).optional(),
    stripePublishableKey: z.string().trim().max(240).optional(),
    stripeWebhookSecret: z.string().trim().max(240).optional()
  })
  .strict();

export async function registerPaymentRoutes(
  fastify: FastifyInstance,
  env: AppEnv,
  notifications: NotificationsService,
  stripeGateway: StripeGateway
): Promise<void> {
  // 1. Authenticated Client: Retrieve safe public Stripe configuration
  fastify.get(
    '/api/v1/checkout/config',
    { preHandler: [fastify.requireClient] },
    async () => {
      const configured = stripeGateway.isConfigured();
      const pubKey = configured ? stripeGateway.getPublishableKey() : '';
      const checkoutMode = !configured
        ? 'UNCONFIGURED'
        : stripeGateway.getCheckoutMode
          ? stripeGateway.getCheckoutMode()
          : pubKey
            ? 'PAYMENT_ELEMENT'
            : 'HOSTED_CHECKOUT';
      return {
        data: {
          stripeConfigured: configured,
          checkoutMode,
          publishableKey: pubKey,
          currency: 'USD',
          holdMinutes: env.CHECKOUT_HOLD_MINUTES
        }
      };
    }
  );

  // 2. Authenticated Client: Authoritative server-side cart preview, availability & breakdown
  fastify.post(
    '/api/v1/checkout/preview',
    {
      preHandler: [fastify.requireClient],
      config: {
        rateLimit: {
          max: 45,
          timeWindow: '5 minutes'
        }
      }
    },
    async (request) => {
      rejectRawCardFields(request.body);
      const parsed = checkoutPreviewSchema.safeParse(request.body);
      if (!parsed.success) {
        const firstMsg = parsed.error.issues[0]?.message || 'Invalid cart preview payload.';
        throw new BadRequestError(firstMsg, parsed.error.issues);
      }

      const preview = await previewCheckout(
        fastify.prisma,
        stripeGateway,
        request.clientUser!,
        parsed.data,
        { logger: request.log }
      );

      return { data: preview };
    }
  );

  // 3. Authenticated Client: Lock availability hold, create pending booking(s), and initialize Stripe PaymentIntent
  fastify.post(
    '/api/v1/checkout/session',
    {
      preHandler: [fastify.requireClient],
      config: {
        rateLimit: {
          max: 15,
          timeWindow: '10 minutes'
        }
      }
    },
    async (request, reply) => {
      rejectRawCardFields(request.body);
      const parsed = checkoutSessionSchema.safeParse(request.body);
      if (!parsed.success) {
        const firstMsg = parsed.error.issues[0]?.message || 'Invalid checkout submission.';
        throw new BadRequestError(firstMsg, parsed.error.issues);
      }

      const session = await createOrReuseCheckoutSession(
        fastify.prisma,
        stripeGateway,
        env,
        notifications,
        request.clientUser!,
        parsed.data,
        { logger: request.log }
      );

      reply.code(201);
      return { data: session };
    }
  );

  // 4. Authenticated Client: Server-to-Stripe verification after PaymentElement confirmation / 3DS redirect
  fastify.post(
    '/api/v1/checkout/session/:checkoutId/verify',
    {
      preHandler: [fastify.requireClient],
      config: {
        rateLimit: {
          max: 30,
          timeWindow: '5 minutes'
        }
      }
    },
    async (request) => {
      rejectRawCardFields(request.body);
      const { checkoutId } = z.object({ checkoutId: z.string().uuid() }).parse(request.params);
      const bodyParsed = verifyCheckoutBodySchema.safeParse(request.body ?? undefined);
      if (!bodyParsed.success) {
        throw new BadRequestError('Invalid verification payload.', bodyParsed.error.issues);
      }

      const payment = await fastify.prisma.payment.findUnique({
        where: { id: checkoutId },
        include: {
          bookings: {
            select: { id: true, referenceCode: true, cartItemId: true, status: true }
          }
        }
      });

      if (!payment) {
        throw new NotFoundError('Checkout session not found.');
      }

      if (payment.customerId !== request.clientUser!.id) {
        throw new ForbiddenError('You are not authorized to access this checkout session.');
      }

      if (
        bodyParsed.data?.cartFingerprint &&
        bodyParsed.data.cartFingerprint !== payment.cartFingerprint
      ) {
        throw new ConflictError(
          'Your Trip Cart changed since this checkout was initialized. Please recalculate your total.'
        );
      }

      const stripeIntent = await stripeGateway.retrievePaymentIntent(
        payment.stripePaymentIntentId
      );

      const syncResult = await synchronizePaymentIntentState(
        fastify.prisma,
        stripeGateway,
        notifications,
        env,
        payment.id,
        stripeIntent,
        { logger: request.log }
      );

      const refreshedPayment = await fastify.prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: {
          bookings: {
            select: {
              id: true,
              referenceCode: true,
              cartItemId: true,
              status: true,
              paymentStatus: true
            }
          }
        }
      });

      return {
        data: {
          checkoutId: refreshedPayment.id,
          checkoutReference: refreshedPayment.checkoutReference,
          paymentStatus: refreshedPayment.status,
          bookingStatus: syncResult.bookingStatus,
          confirmed:
            refreshedPayment.status === 'SUCCEEDED' &&
            refreshedPayment.bookings.every((b) => b.status === 'CONFIRMED'),
          conflictAutoRefunded: syncResult.conflictAutoRefunded,
          reconciliationRequired: syncResult.reconciliationRequired,
          failureMessage: refreshedPayment.failureMessage,
          clearCartItemIds:
            refreshedPayment.status === 'SUCCEEDED'
              ? refreshedPayment.bookings
                  .filter((b) => b.status === 'CONFIRMED' && b.cartItemId)
                  .map((b) => b.cartItemId!)
              : [],
          confirmationUrl: `/booking/confirmation/?checkout=${encodeURIComponent(refreshedPayment.checkoutReference)}`
        }
      };
    }
  );

  // 5. Authenticated Client: Cancel pending checkout & release yacht hold immediately
  fastify.post(
    '/api/v1/checkout/session/:checkoutId/cancel',
    { preHandler: [fastify.requireClient] },
    async (request) => {
      const { checkoutId } = z.object({ checkoutId: z.string().uuid() }).parse(request.params);
      const payment = await fastify.prisma.payment.findUnique({
        where: { id: checkoutId },
        include: { bookings: { select: { id: true, status: true } } }
      });

      if (!payment) {
        throw new NotFoundError('Checkout session not found.');
      }

      if (payment.customerId !== request.clientUser!.id) {
        throw new ForbiddenError('You are not authorized to cancel this checkout session.');
      }

      if (
        payment.status === 'SUCCEEDED' ||
        payment.status === 'REFUNDED' ||
        payment.status === 'PARTIALLY_REFUNDED'
      ) {
        throw new ConflictError(
          'This payment has already been completed and cannot be cancelled from checkout.'
        );
      }

      const intent = await stripeGateway.cancelPaymentIntent(
        payment.stripePaymentIntentId,
        `yb-usr-cancel-${payment.id}`
      );
      if (!intent) {
        throw new ServiceUnavailableError(
          'Cancellation could not be verified with Stripe. Please check your booking status before retrying.'
        );
      }

      await synchronizePaymentIntentState(
        fastify.prisma,
        stripeGateway,
        notifications,
        env,
        payment.id,
        intent,
        { logger: request.log }
      );

      if (intent.status !== 'canceled') {
        throw new ConflictError(
          'This payment could not be cancelled because its status has already progressed. Please check your booking confirmation.'
        );
      }

      return {
        data: {
          cancelled: true,
          checkoutReference: payment.checkoutReference
        }
      };
    }
  );

  // 6. Authenticated Client: Retrieve verified booking & payment confirmation details
  fastify.get(
    '/api/v1/checkout/confirmation/:reference',
    { preHandler: [fastify.requireClient] },
    async (request) => {
      const { reference } = z
        .object({ reference: z.string().trim().min(3).max(120) })
        .parse(request.params);
      const queryObj = (request.query ?? {}) as Record<string, unknown>;
      const sessionIdParam =
        typeof queryObj.session_id === 'string' && queryObj.session_id.startsWith('cs_')
          ? queryObj.session_id.trim()
          : null;

      let paymentId: string | null = null;
      let singleBookingId: string | null = null;

      if (reference.startsWith('CHK-')) {
        const p = await fastify.prisma.payment.findUnique({
          where: { checkoutReference: reference },
          select: { id: true, customerId: true }
        });
        if (!p) throw new NotFoundError('Booking confirmation not found.');
        if (p.customerId !== request.clientUser!.id) {
          throw new ForbiddenError('You are not authorized to view this booking confirmation.');
        }
        paymentId = p.id;
      } else if (reference.startsWith('pi_') || reference.startsWith('cs_')) {
        const p = await fastify.prisma.payment.findUnique({
          where: { stripePaymentIntentId: reference },
          select: { id: true, customerId: true }
        });
        if (!p) throw new NotFoundError('Booking confirmation not found.');
        if (p.customerId !== request.clientUser!.id) {
          throw new ForbiddenError('You are not authorized to view this booking confirmation.');
        }
        paymentId = p.id;
      } else {
        const bk = await fastify.prisma.booking.findFirst({
          where: UUID_RE.test(reference)
            ? { id: reference }
            : { referenceCode: reference },
          select: { id: true, customerId: true, paymentId: true }
        });
        if (!bk) throw new NotFoundError('Booking confirmation not found.');
        if (bk.customerId !== request.clientUser!.id) {
          throw new ForbiddenError('You are not authorized to view this booking confirmation.');
        }
        paymentId = bk.paymentId;
        singleBookingId = bk.id;
      }

      // If backed by a Stripe payment that is still in-flight, verify live status directly with Stripe
      if (paymentId) {
        const currentPayment = await fastify.prisma.payment.findUnique({
          where: { id: paymentId },
          select: { id: true, status: true, stripePaymentIntentId: true }
        });
        if (
          currentPayment &&
          stripeGateway.isConfigured() &&
          (currentPayment.status === 'PENDING' ||
            currentPayment.status === 'REQUIRES_ACTION' ||
            currentPayment.status === 'PROCESSING')
        ) {
          try {
            const lookupTarget =
              currentPayment.stripePaymentIntentId.startsWith('cs_') && sessionIdParam
                ? sessionIdParam
                : currentPayment.stripePaymentIntentId;
            const liveIntent = await stripeGateway.retrievePaymentIntent(lookupTarget);
            await synchronizePaymentIntentState(
              fastify.prisma,
              stripeGateway,
              notifications,
              env,
              currentPayment.id,
              liveIntent,
              { logger: request.log }
            );
          } catch (err) {
            request.log.warn(
              { paymentId, err: err instanceof Error ? err.message : 'verify_warn' },
              'Deferred live Stripe check during confirmation load'
            );
          }
        }
      }

      const includeBookingRelations = {
        yacht: {
          include: {
            category: true,
            images: { orderBy: [{ isPrimary: 'desc' as const }, { sortOrder: 'asc' as const }], take: 1 }
          }
        },
        destination: true,
        services: true
      };

      if (paymentId) {
        const payment = await fastify.prisma.payment.findUniqueOrThrow({
          where: { id: paymentId },
          include: {
            customer: { select: { id: true, fullName: true, email: true, phone: true } },
            bookings: {
              include: includeBookingRelations,
              orderBy: { createdAt: 'asc' }
            }
          }
        });

        const formattedBookings = payment.bookings.map((b) => ({
          id: b.id,
          referenceCode: b.referenceCode,
          cartItemId: b.cartItemId,
          status: b.status,
          paymentStatus: b.paymentStatus,
          startDate: formatCalendarDate(b.startDate),
          endDate: formatCalendarDate(b.endDate),
          durationDays: b.durationDays,
          departureTime: b.departureTime,
          returnTime: b.returnTime,
          adults: b.adults,
          children: b.children,
          totalGuests: b.totalGuests,
          charterStyle: b.charterStyle,
          occasion: b.occasion,
          specialRequests: b.specialRequests,
          baseRateCents: b.baseRateCents,
          seasonalAdjustmentCents: b.seasonalAdjustmentCents,
          weekendAdjustmentCents: b.weekendAdjustmentCents,
          guestSurchargeCents: b.guestSurchargeCents,
          extrasCents: b.extrasCents,
          discountCents: b.discountCents,
          taxCents: b.taxCents,
          totalCents: b.totalCents,
          amountPaidCents: b.amountPaidCents,
          amountRefundedCents: b.amountRefundedCents,
          currency: b.currency,
          paidAt: b.paidAt,
          yacht: {
            id: b.yacht.id,
            slug: b.yacht.slug,
            name: b.yacht.name,
            category: b.yacht.category?.name ?? 'Luxury Yacht',
            builder: b.yacht.builder,
            lengthFt: b.yacht.lengthFt !== null ? Number(b.yacht.lengthFt) : null,
            primaryImageUrl: b.yacht.images[0]?.url || `/catalog/${b.yacht.slug}/1.webp`
          },
          destination: {
            id: b.destination.id,
            slug: b.destination.slug,
            name: b.destination.name,
            displayName: b.destination.displayName
          },
          services: b.services
        }));

        return {
          data: {
            checkoutId: payment.id,
            checkoutReference: payment.checkoutReference,
            customer: payment.customer,
            payment: {
              id: payment.id,
              status: payment.status,
              amountCents: payment.amountCents,
              amountReceivedCents: payment.amountReceivedCents,
              amountRefundedCents: payment.amountRefundedCents,
              currency: payment.currency,
              stripePaymentIntentId: payment.stripePaymentIntentId,
              paymentMethodBrand: payment.paymentMethodBrand,
              paymentMethodLast4: payment.paymentMethodLast4,
              failureMessage: payment.failureMessage,
              reconciliationRequired: payment.reconciliationRequired,
              reconciliationReason: payment.reconciliationReason,
              paidAt: payment.paidAt,
              createdAt: payment.createdAt
            },
            bookings: formattedBookings,
            clearCartItemIds:
              payment.status === 'SUCCEEDED' || payment.status === 'PARTIALLY_REFUNDED'
                ? formattedBookings
                    .filter((b) => b.status === 'CONFIRMED' && b.cartItemId)
                    .map((b) => b.cartItemId!)
                : [],
            cancellationPolicy:
              'All Beast YATCH charters observe a 3-calendar-day minimum standard in South Florida (America/New_York). Severe weather or Small Craft Advisories deemed unsafe by your assigned USCG Master Captain qualify for penalty-free rescheduling to an alternative mutually agreeable 3-day charter window.',
            supportContact: {
              email: 'concierge@yatchbeast.store',
              headquarters: '5420 Lagoon Drive, Fort Lauderdale, FL 33312',
              hours: 'Daily 08:00 AM – 08:00 PM EST'
            }
          }
        };
      }

      // Enquiry / manual booking confirmation fallback (no Stripe payment attached)
      const bk = await fastify.prisma.booking.findUniqueOrThrow({
        where: { id: singleBookingId! },
        include: {
          customer: { select: { id: true, fullName: true, email: true, phone: true } },
          ...includeBookingRelations
        }
      });

      return {
        data: {
          checkoutId: null,
          checkoutReference: bk.referenceCode,
          customer: bk.customer,
          payment: null,
          bookings: [
            {
              id: bk.id,
              referenceCode: bk.referenceCode,
              cartItemId: bk.cartItemId,
              status: bk.status,
              paymentStatus: bk.paymentStatus,
              startDate: formatCalendarDate(bk.startDate),
              endDate: formatCalendarDate(bk.endDate),
              durationDays: bk.durationDays,
              departureTime: bk.departureTime,
              returnTime: bk.returnTime,
              adults: bk.adults,
              children: bk.children,
              totalGuests: bk.totalGuests,
              charterStyle: bk.charterStyle,
              occasion: bk.occasion,
              specialRequests: bk.specialRequests,
              baseRateCents: bk.baseRateCents,
              seasonalAdjustmentCents: bk.seasonalAdjustmentCents,
              weekendAdjustmentCents: bk.weekendAdjustmentCents,
              guestSurchargeCents: bk.guestSurchargeCents,
              extrasCents: bk.extrasCents,
              discountCents: bk.discountCents,
              taxCents: bk.taxCents,
              totalCents: bk.totalCents,
              amountPaidCents: bk.amountPaidCents,
              amountRefundedCents: bk.amountRefundedCents,
              currency: bk.currency,
              paidAt: bk.paidAt,
              yacht: {
                id: bk.yacht.id,
                slug: bk.yacht.slug,
                name: bk.yacht.name,
                category: bk.yacht.category?.name ?? 'Luxury Yacht',
                builder: bk.yacht.builder,
                lengthFt: bk.yacht.lengthFt !== null ? Number(bk.yacht.lengthFt) : null,
                primaryImageUrl: bk.yacht.images[0]?.url || `/catalog/${bk.yacht.slug}/1.webp`
              },
              destination: {
                id: bk.destination.id,
                slug: bk.destination.slug,
                name: bk.destination.name,
                displayName: bk.destination.displayName
              },
              services: bk.services
            }
          ],
          clearCartItemIds: [],
          cancellationPolicy:
            'All Beast YATCH charters observe a 3-calendar-day minimum standard in South Florida (America/New_York). Severe weather or Small Craft Advisories deemed unsafe by your assigned USCG Master Captain qualify for penalty-free rescheduling to an alternative mutually agreeable 3-day charter window.',
          supportContact: {
            email: 'concierge@yatchbeast.store',
            headquarters: '5420 Lagoon Drive, Fort Lauderdale, FL 33312',
            hours: 'Daily 08:00 AM – 08:00 PM EST'
          }
        }
      };
    }
  );

  // 7. Administrator Authorized Refund Endpoint (SUPER_ADMIN & MANAGER via payments:refund + CSRF)
  fastify.post(
    '/api/v1/admin/bookings/:id/refund',
    { preHandler: [fastify.requirePermission('payments:refund')] },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const parsed = adminRefundSchema.safeParse(request.body);
      if (!parsed.success) {
        const firstMsg = parsed.error.issues[0]?.message || 'Invalid refund request.';
        throw new BadRequestError(firstMsg, parsed.error.issues);
      }

      const result = await issueAdminBookingRefund(
        fastify.prisma,
        stripeGateway,
        notifications,
        request,
        {
          bookingId: id,
          amountCents: parsed.data.amountCents,
          reason: parsed.data.reason
        }
      );

      return { data: result };
    }
  );

  // 7B. Administrator Stripe Gateway Status & Runtime Key Configuration
  fastify.get(
    '/api/v1/admin/payments/settings',
    { preHandler: [fastify.requireAdmin] },
    async () => {
      const status = stripeGateway.getConfigurationStatus
        ? stripeGateway.getConfigurationStatus()
        : {
            configured: stripeGateway.isConfigured(),
            mode: stripeGateway.isConfigured() ? ('TEST' as const) : ('UNCONFIGURED' as const),
            checkoutMode: stripeGateway.isConfigured()
              ? stripeGateway.getPublishableKey()
                ? ('PAYMENT_ELEMENT' as const)
                : ('HOSTED_CHECKOUT' as const)
              : ('UNCONFIGURED' as const),
            hasPublishableKey: Boolean(stripeGateway.getPublishableKey()),
            webhookConfigured: stripeGateway.isWebhookConfigured(),
            source: stripeGateway.isConfigured() ? ('ENV' as const) : ('NONE' as const),
            secretKeyMasked: stripeGateway.isConfigured() ? 'sk_••••••••' : '',
            publishableKey: stripeGateway.getPublishableKey(),
            webhookSecretMasked: stripeGateway.isWebhookConfigured() ? 'whsec_••••••••' : ''
          };

      const webhookEventsCount = await fastify.prisma.stripeWebhookEvent.count();

      return {
        data: {
          ...status,
          webhookEndpointUrl: `${env.APP_ORIGIN.replace(/\/$/, '')}/api/v1/webhooks/stripe`,
          holdMinutes: env.CHECKOUT_HOLD_MINUTES,
          currency: 'USD',
          webhookEventsProcessed: webhookEventsCount
        }
      };
    }
  );

  fastify.put(
    '/api/v1/admin/payments/settings',
    { preHandler: [fastify.requirePermission('users:manage')] },
    async (request) => {
      const parsed = adminStripeSettingsSchema.safeParse(request.body);
      if (!parsed.success) {
        const firstMsg = parsed.error.issues[0]?.message || 'Invalid Stripe settings payload.';
        throw new BadRequestError(firstMsg, parsed.error.issues);
      }

      if (!(stripeGateway instanceof OfficialStripeGateway)) {
        throw new BadRequestError('Runtime Stripe configuration requires OfficialStripeGateway.');
      }

      const updatedStatus = await stripeGateway.saveRuntimeSettings(
        fastify.prisma,
        request.adminUser!.id,
        parsed.data
      );

      await writeAuditLog(fastify.prisma, request, {
        action: 'STRIPE_SETTINGS_UPDATED',
        entityType: 'AppSetting',
        entityId: 'stripe_runtime_config',
        metadata: {
          configured: updatedStatus.configured,
          mode: updatedStatus.mode,
          checkoutMode: updatedStatus.checkoutMode,
          webhookConfigured: updatedStatus.webhookConfigured
        }
      });

      return {
        data: {
          ...updatedStatus,
          webhookEndpointUrl: `${env.APP_ORIGIN.replace(/\/$/, '')}/api/v1/webhooks/stripe`,
          holdMinutes: env.CHECKOUT_HOLD_MINUTES,
          currency: 'USD'
        }
      };
    }
  );

  // 8. Stripe Signed Webhook Endpoint (Encapsulated raw Buffer parser for cryptographic HMAC verification)
  await fastify.register(async function stripeWebhookScope(scope) {
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: 256 * 1024 },
      (_req, body, done) => {
        done(null, body);
      }
    );

    scope.post(
      '/api/v1/webhooks/stripe',
      {
        config: {
          rateLimit: {
            max: 600,
            timeWindow: '1 minute'
          }
        }
      },
      async (request) => {
        const sigHeader = request.headers['stripe-signature'];
        const signature = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader ?? '';
        const rawBody = Buffer.isBuffer(request.body)
          ? request.body
          : Buffer.from(String(request.body ?? ''), 'utf8');

        const result = await handleStripeWebhookEvent(
          scope.prisma,
          stripeGateway,
          notifications,
          env,
          rawBody,
          signature,
          { logger: request.log }
        );

        return { data: result };
      }
    );
  });
}
