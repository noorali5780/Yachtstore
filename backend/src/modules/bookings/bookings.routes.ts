import type { FastifyInstance } from 'fastify';
import type { BookingStatus, Prisma } from '@prisma/client';
import { z } from 'zod';
import { calculateAuthoritativeQuote } from '../pricing/pricing.service.js';
import { checkYachtAvailability } from '../availability/availability.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import { tryResolveClientSession, writeAuditLog } from '../../plugins/auth.js';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../utils/errors.js';
import { generateBookingReference } from '../../utils/crypto.js';
import { formatCalendarDate, parseCalendarDate } from '../../utils/dates.js';

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const createBookingSchema = z
  .object({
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
      .default('DAY'),
    fullName: z.string().trim().min(2).max(160),
    email: z.string().trim().email().max(200),
    phone: z.string().trim().min(7).max(40),
    occasion: z.string().trim().max(120).optional(),
    specialRequests: z.string().trim().max(3000).optional(),
    serviceIds: z.array(z.string().uuid()).max(20).optional(),
    discountCode: z.string().trim().max(64).optional(),
    idempotencyKey: z.string().trim().min(8).max(128).optional()
  })
  .strict();

const BOOKING_STATUS_VALUES = [
  'ENQUIRY',
  'PENDING',
  'APPROVED',
  'CONFIRMED',
  'COMPLETED',
  'REJECTED',
  'CANCELLED',
  'EXPIRED'
] as const;

const PAYMENT_STATUS_VALUES = [
  'NOT_REQUIRED',
  'AWAITING_PROVIDER',
  'PENDING_INVOICE',
  'PENDING',
  'REQUIRES_ACTION',
  'PROCESSING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'REFUNDED',
  'PARTIALLY_REFUNDED'
] as const;

const adminBookingsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  status: z.enum(BOOKING_STATUS_VALUES).optional(),
  paymentStatus: z.enum(PAYMENT_STATUS_VALUES).optional(),
  yachtId: z.string().uuid().optional(),
  search: z.string().trim().max(160).optional()
});

const adminUpdateBookingSchema = z
  .object({
    status: z.enum(BOOKING_STATUS_VALUES).optional(),
    approvedTotalCents: z.coerce.number().int().min(50).max(100_000_000).optional(),
    internalNotes: z.string().max(4000).nullable().optional(),
    reason: z.string().max(500).optional(),
    customerMessage: z.string().trim().max(500).optional()
  })
  .strict();

export async function registerBookingRoutes(
  fastify: FastifyInstance,
  notifications: NotificationsService
): Promise<void> {
  // Public: Submit booking enquiry (server-side capacity, dates, availability, pricing, no auto-confirm)
  fastify.post(
    '/api/v1/bookings',
    {
      config: {
        rateLimit: {
          max: 15,
          timeWindow: '15 minutes'
        }
      }
    },
    async (request, reply) => {
      // Explicitly reject any attempt to send payment card data
      const rawBody = (request.body ?? {}) as Record<string, unknown>;
      if ('cardNumber' in rawBody || 'cvv' in rawBody || 'cvc' in rawBody) {
        throw new BadRequestError(
          'Payment card numbers and CVVs are never accepted or stored. Submit booking enquiries without card data.'
        );
      }

      const parsed = createBookingSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Invalid booking submission.', parsed.error.issues);
      }
      const d = parsed.data;
      const normalizedEmail = d.email.toLowerCase();
      await tryResolveClientSession(fastify.prisma, request, true);

      const checkEnquiryOwner = (customer: {
        id: string;
        email: string;
        emailVerified: boolean;
        passwordHash: string | null;
        accountStatus: string;
        identities?: Array<{ id: string }>;
      }) => {
        const hasRegisteredIdentity =
          customer.emailVerified ||
          Boolean(customer.passwordHash) ||
          Boolean(customer.identities && customer.identities.length > 0);
        if (
          customer.email !== normalizedEmail ||
          customer.accountStatus === 'SUSPENDED' ||
          ((hasRegisteredIdentity || Boolean(request.clientUser)) &&
            request.clientUser?.id !== customer.id)
        ) {
          throw new ForbiddenError(
            'Please sign in to the matching customer account to submit this enquiry.'
          );
        }
      };

      // Check idempotency key first so retries never duplicate bookings
      if (d.idempotencyKey) {
        const existingByKey = await fastify.prisma.booking.findUnique({
          where: { idempotencyKey: d.idempotencyKey },
          include: {
            customer: { include: { identities: { select: { id: true } } } },
            yacht: { select: { id: true, name: true, slug: true } },
            destination: { select: { id: true, name: true, slug: true, displayName: true } }
          }
        });
        if (existingByKey) {
          checkEnquiryOwner(existingByKey.customer);
          return {
            data: {
              id: existingByKey.id,
              referenceCode: existingByKey.referenceCode,
              status: existingByKey.status,
              yacht: existingByKey.yacht,
              destination: existingByKey.destination,
              startDate: formatCalendarDate(existingByKey.startDate),
              endDate: formatCalendarDate(existingByKey.endDate),
              durationDays: existingByKey.durationDays,
              departureTime: existingByKey.departureTime,
              returnTime: existingByKey.returnTime,
              totalGuests: existingByKey.totalGuests,
              charterStyle: existingByKey.charterStyle,
              pricingStatus: existingByKey.pricingStatus,
              pricingStatusReason: existingByKey.pricingStatusReason,
              totalCents: existingByKey.totalCents,
              currency: existingByKey.currency,
              pricingBreakdown: existingByKey.pricingBreakdown,
              message:
                'Your charter itinerary has already been saved and is ready for online checkout and payment.'
            }
          };
        }
      }

      // Resolve destination
      const destination = await fastify.prisma.destination.findFirst({
        where: {
          isActive: true,
          OR: [
            { id: /^[0-9a-f-]{36}$/i.test(d.destination) ? d.destination : undefined },
            { slug: { equals: d.destination, mode: 'insensitive' } },
            { name: { equals: d.destination, mode: 'insensitive' } },
            { displayName: { equals: d.destination, mode: 'insensitive' } }
          ]
        }
      });
      if (!destination) {
        throw new BadRequestError(`Planning area '${d.destination}' is not valid.`);
      }

      // 1. Server-side authoritative pricing & capacity validation (never trusts frontend price)
      const quote = await calculateAuthoritativeQuote(fastify.prisma, {
        yachtIdOrSlug: d.yacht,
        startDate: d.startDate,
        endDate: d.endDate,
        adults: d.adults,
        children: d.children,
        charterStyle: d.charterStyle,
        serviceIds: d.serviceIds,
        discountCode: d.discountCode
      });

      // 2. Server-side availability validation (never trusts frontend availability)
      const availability = await checkYachtAvailability(
        fastify.prisma,
        quote.yachtId,
        d.startDate,
        d.endDate
      );
      if (!availability.available) {
        throw new ConflictError(
          `Selected dates (${d.startDate} to ${d.endDate}) are unavailable for ${quote.yachtName}.`,
          availability.conflicts
        );
      }

      const referenceCode = generateBookingReference();
      const startDateObj = parseCalendarDate(d.startDate);
      const endDateObj = parseCalendarDate(d.endDate);

      // 3. Transaction-safe booking & customer persistence (status is ENQUIRY until Stripe payment confirms it)
      const now = new Date();
      const created = await fastify.prisma.$transaction(async (tx) => {
        // Re-check inside transaction after locking yacht row to prevent race conditions across concurrent customers
        await tx.$queryRaw`SELECT id FROM yachts WHERE id = ${quote.yachtId}::uuid FOR UPDATE`;

        const [overlappingConfirmed, overlappingHold, overlappingBlock, overlappingMaint] =
          await Promise.all([
            tx.booking.findFirst({
              where: {
                yachtId: quote.yachtId,
                status: 'CONFIRMED',
                startDate: { lt: endDateObj },
                endDate: { gt: startDateObj }
              },
              select: { id: true }
            }),
            tx.booking.findFirst({
              where: {
                yachtId: quote.yachtId,
                status: { in: ['PENDING', 'APPROVED', 'ENQUIRY'] },
                ...(request.clientUser ? { customerId: { not: request.clientUser.id } } : {}),
                OR: [{ holdExpiresAt: { gt: now } }, { paymentStatus: 'PROCESSING' }],
                startDate: { lt: endDateObj },
                endDate: { gt: startDateObj }
              },
              select: { id: true }
            }),
            tx.availabilityBlock.findFirst({
              where: {
                yachtId: quote.yachtId,
                startDate: { lt: endDateObj },
                endDate: { gt: startDateObj }
              },
              select: { id: true }
            }),
            tx.maintenancePeriod.findFirst({
              where: {
                yachtId: quote.yachtId,
                startDate: { lt: endDateObj },
                endDate: { gt: startDateObj }
              },
              select: { id: true }
            })
          ]);
        if (overlappingConfirmed || overlappingHold || overlappingBlock || overlappingMaint) {
          throw new ConflictError(
            `Selected dates (${d.startDate} to ${d.endDate}) were just reserved on ${quote.yachtName}.`
          );
        }

        const customer = await tx.customer.upsert({
          where: { email: normalizedEmail },
          update: {},
          create: {
            fullName: d.fullName,
            email: normalizedEmail,
            phone: d.phone
          },
          include: { identities: { select: { id: true } } }
        });

        checkEnquiryOwner(customer);

        const booking = await tx.booking.create({
          data: {
            referenceCode,
            customerId: customer.id,
            yachtId: quote.yachtId,
            destinationId: destination.id,
            startDate: startDateObj,
            endDate: endDateObj,
            durationDays: quote.durationDays,
            departureTime: d.departureTime,
            returnTime: d.returnTime,
            adults: quote.adults,
            children: quote.children,
            totalGuests: quote.totalGuests,
            charterStyle: quote.charterStyle,
            occasion: d.occasion ?? null,
            specialRequests: d.specialRequests ?? null,
            status: 'ENQUIRY',
            billingDetails: {
              contactName: d.fullName,
              contactEmail: normalizedEmail,
              contactPhone: d.phone
            },
            pricingStatus: quote.pricingStatus,
            pricingStatusReason: quote.pricingStatusReason,
            baseRateCents: quote.baseRateCents,
            extrasCents: quote.extrasCents,
            seasonalAdjustmentCents: quote.seasonalAdjustmentCents,
            weekendAdjustmentCents: quote.weekendAdjustmentCents,
            guestSurchargeCents: quote.guestSurchargeCents,
            discountCents: quote.discountCents,
            taxCents: quote.taxCents,
            totalCents: quote.totalCents,
            currency: 'USD',
            pricingBreakdown: quote as unknown as Prisma.InputJsonValue,
            paymentStatus: 'AWAITING_PROVIDER',
            idempotencyKey: d.idempotencyKey ?? null,
            services:
              quote.services.length > 0
                ? {
                    create: quote.services.map((s) => ({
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
                toStatus: 'ENQUIRY',
                reason: 'Customer submitted charter booking enquiry'
              }
            }
          },
          include: {
            yacht: { select: { id: true, name: true, slug: true } },
            destination: { select: { id: true, name: true, displayName: true } },
            services: true
          }
        });

        return { booking, customer };
      });

      // 4. Non-blocking email notifications (isolated after DB commit so email failures never affect or duplicate bookings)
      const totalUsdFormatted =
        created.booking.totalCents > 0
          ? `$${(created.booking.totalCents / 100).toLocaleString()} USD`
          : 'Operator Quote Required';

      await notifications.notifyBookingEnquiryCreated({
        bookingId: created.booking.id,
        referenceCode: created.booking.referenceCode,
        customerName: d.fullName,
        customerEmail: created.customer.email,
        yachtName: created.booking.yacht.name,
        destinationName: created.booking.destination.displayName,
        startDate: d.startDate,
        endDate: d.endDate,
        totalGuests: created.booking.totalGuests,
        totalUsdFormatted,
        totalCents: created.booking.totalCents
      });

      reply.code(201);
      return {
        data: {
          id: created.booking.id,
          referenceCode: created.booking.referenceCode,
          status: created.booking.status,
          yacht: created.booking.yacht,
          destination: created.booking.destination,
          startDate: d.startDate,
          endDate: d.endDate,
          durationDays: created.booking.durationDays,
          departureTime: created.booking.departureTime,
          returnTime: created.booking.returnTime,
          adults: created.booking.adults,
          children: created.booking.children,
          totalGuests: created.booking.totalGuests,
          charterStyle: created.booking.charterStyle,
          pricingStatus: created.booking.pricingStatus,
          pricingStatusReason: created.booking.pricingStatusReason,
          totalCents: created.booking.totalCents,
          currency: created.booking.currency,
          pricingBreakdown: created.booking.pricingBreakdown,
          message:
            'Your charter itinerary has been saved with authoritative pricing and is ready for immediate online checkout and payment.'
        }
      };
    }
  );

  // Admin: list & filter bookings
  fastify.get(
    '/api/v1/admin/bookings',
    { preHandler: [fastify.requirePermission('bookings:read')] },
    async (request) => {
      const parsed = adminBookingsQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new BadRequestError('Invalid booking query parameters.', parsed.error.issues);
      }
      const q = parsed.data;

      const where: Prisma.BookingWhereInput = {
        ...(q.status ? { status: q.status } : {}),
        ...(q.paymentStatus ? { paymentStatus: q.paymentStatus } : {}),
        ...(q.yachtId ? { yachtId: q.yachtId } : {}),
        ...(q.search
          ? {
              OR: [
                { referenceCode: { contains: q.search, mode: 'insensitive' } },
                { paymentProviderRef: { contains: q.search, mode: 'insensitive' } },
                { payment: { checkoutReference: { contains: q.search, mode: 'insensitive' } } },
                { customer: { fullName: { contains: q.search, mode: 'insensitive' } } },
                { customer: { email: { contains: q.search, mode: 'insensitive' } } },
                { yacht: { name: { contains: q.search, mode: 'insensitive' } } }
              ]
            }
          : {})
      };

      const skip = (q.page - 1) * q.pageSize;
      const [total, bookings] = await Promise.all([
        fastify.prisma.booking.count({ where }),
        fastify.prisma.booking.findMany({
          where,
          skip,
          take: q.pageSize,
          orderBy: { createdAt: 'desc' },
          include: {
            customer: true,
            yacht: { select: { id: true, name: true, slug: true } },
            destination: { select: { id: true, name: true, displayName: true } },
            services: true,
            payment: {
              select: {
                id: true,
                checkoutReference: true,
                stripePaymentIntentId: true,
                paymentMethodBrand: true,
                paymentMethodLast4: true,
                amountCents: true,
                amountReceivedCents: true,
                amountRefundedCents: true,
                currency: true,
                status: true,
                failureCode: true,
                failureMessage: true,
                reconciliationRequired: true,
                reconciliationReason: true,
                paidAt: true,
                cancelledAt: true,
                createdAt: true,
                refunds: {
                  orderBy: { createdAt: 'desc' },
                  select: {
                    id: true,
                    stripeRefundId: true,
                    amountCents: true,
                    currency: true,
                    status: true,
                    reason: true,
                    createdAt: true
                  }
                }
              }
            },
            statusHistory: {
              orderBy: { createdAt: 'desc' },
              include: {
                changedByAdmin: { select: { id: true, fullName: true, email: true } }
              }
            }
          }
        })
      ]);

      return {
        data: bookings,
        meta: {
          page: q.page,
          pageSize: q.pageSize,
          total,
          totalPages: Math.max(1, Math.ceil(total / q.pageSize))
        }
      };
    }
  );

  // Admin: single booking detail
  fastify.get(
    '/api/v1/admin/bookings/:id',
    { preHandler: [fastify.requirePermission('bookings:read')] },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const booking = await fastify.prisma.booking.findUnique({
        where: { id },
        include: {
          customer: true,
          yacht: true,
          destination: true,
          services: true,
          payment: {
            include: {
              refunds: {
                orderBy: { createdAt: 'desc' },
                include: {
                  initiatedByAdmin: { select: { id: true, fullName: true, email: true } }
                }
              }
            }
          },
          notifications: { orderBy: { createdAt: 'desc' } },
          statusHistory: {
            orderBy: { createdAt: 'desc' },
            include: { changedByAdmin: { select: { id: true, fullName: true, email: true } } }
          }
        }
      });
      if (!booking) throw new NotFoundError('Booking not found.');
      return { data: booking };
    }
  );

  // Admin: approve, reject, confirm, cancel, or update internal notes (transaction-safe conflict prevention)
  fastify.patch(
    '/api/v1/admin/bookings/:id',
    { preHandler: [fastify.requirePermission('bookings:manage')] },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const parsed = adminUpdateBookingSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Invalid booking update payload.', parsed.error.issues);
      }
      const d = parsed.data;

      let statusChangedTo: BookingStatus | null = null;

      let updated;
      try {
        updated = await fastify.prisma.$transaction(async (tx) => {
          // Lock the yacht row before reading current booking status so concurrent updates serialize cleanly
          await tx.$queryRaw`SELECT y.id FROM yachts y JOIN bookings b ON b.yacht_id = y.id WHERE b.id = ${id}::uuid FOR UPDATE OF y`;

          const existing = await tx.booking.findUnique({
            where: { id },
            include: {
              customer: true,
              yacht: { select: { id: true, name: true, slug: true } }
            }
          });
          if (!existing) throw new NotFoundError('Booking not found.');

          if (d.status && d.status !== existing.status) {
            if (['CANCELLED', 'REJECTED', 'EXPIRED', 'COMPLETED'].includes(existing.status)) {
              throw new ConflictError('This booking has already reached a final status.');
            }
            if (d.status === 'COMPLETED' && existing.status !== 'CONFIRMED') {
              throw new ConflictError('Only a confirmed charter reservation can be marked completed.');
            }
            if (existing.paymentId && d.status !== 'COMPLETED') {
              throw new ConflictError(
                'Use the payment verification or Stripe refund workflow to cancel or modify a card reservation.'
              );
            }
            if (d.status === 'PENDING' || d.status === 'EXPIRED') {
              throw new ConflictError('Checkout automatically manages reservation holds and expiry.');
            }
          }

          if (
            (d.status === 'APPROVED' || d.status === 'CONFIRMED') &&
            !existing.paymentId && !existing.amountPaidCents &&
            (d.approvedTotalCents ?? existing.totalCents) < 50
          ) {
            throw new BadRequestError('Enter the final charter total with this approval to enable checkout.');
          }

          if (d.approvedTotalCents !== undefined && (existing.paymentId || existing.amountPaidCents > 0)) {
            throw new ConflictError(
              'Charter price cannot be modified after a card payment session or capture has occurred.'
            );
          }

          if (
            (d.status === 'CONFIRMED' && existing.status !== 'CONFIRMED') ||
            (d.status === 'APPROVED' && existing.status !== 'APPROVED')
          ) {
            const now = new Date();
            const [conflictingBooking, conflictingHold, conflictingBlock, conflictingMaint] =
              await Promise.all([
                tx.booking.findFirst({
                  where: {
                    yachtId: existing.yachtId,
                    status: 'CONFIRMED',
                    id: { not: existing.id },
                    startDate: { lt: existing.endDate },
                    endDate: { gt: existing.startDate }
                  },
                  select: { referenceCode: true, startDate: true, endDate: true }
                }),
                tx.booking.findFirst({
                  where: {
                    yachtId: existing.yachtId,
                    status: { in: ['PENDING', 'APPROVED', 'ENQUIRY'] },
                    id: { not: existing.id },
                    OR: [{ holdExpiresAt: { gt: now } }, { paymentStatus: 'PROCESSING' }],
                    startDate: { lt: existing.endDate },
                    endDate: { gt: existing.startDate }
                  },
                  select: { referenceCode: true }
                }),
                tx.availabilityBlock.findFirst({
                  where: {
                    yachtId: existing.yachtId,
                    startDate: { lt: existing.endDate },
                    endDate: { gt: existing.startDate }
                  },
                  select: { id: true, reason: true }
                }),
                tx.maintenancePeriod.findFirst({
                  where: {
                    yachtId: existing.yachtId,
                    startDate: { lt: existing.endDate },
                    endDate: { gt: existing.startDate }
                  },
                  select: { id: true, title: true }
                })
              ]);

            if (conflictingBooking) {
              throw new ConflictError(
                `Cannot approve/confirm reservation: overlaps with confirmed booking ${conflictingBooking.referenceCode}.`
              );
            }
            if (conflictingHold) {
              throw new ConflictError(
                `Cannot approve/confirm reservation: overlaps with active checkout hold ${conflictingHold.referenceCode}.`
              );
            }
            if (conflictingBlock) {
              throw new ConflictError(
                `Cannot approve/confirm reservation: overlaps with an unavailable calendar block (${conflictingBlock.reason || 'blocked'}).`
              );
            }
            if (conflictingMaint) {
              throw new ConflictError(
                `Cannot approve/confirm reservation: overlaps with maintenance period (${conflictingMaint.title}).`
              );
            }
          }

          const nextStatus = d.status ?? existing.status;
          if (d.status && d.status !== existing.status) {
            statusChangedTo = d.status;
            await tx.bookingStatusHistory.create({
              data: {
                bookingId: existing.id,
                fromStatus: existing.status,
                toStatus: d.status,
                changedByAdminId: request.adminUser?.id ?? null,
                reason: d.reason ?? null
              }
            });
          }

          let priceOverrideData: Prisma.BookingUpdateInput = {};
          if (d.approvedTotalCents !== undefined) {
            const nonBaseAdjustments =
              existing.extrasCents +
              existing.seasonalAdjustmentCents +
              existing.weekendAdjustmentCents +
              existing.guestSurchargeCents -
              existing.discountCents +
              existing.taxCents;
            const computedBase = Math.max(0, d.approvedTotalCents - nonBaseAdjustments);
            const prevBreakdown =
              existing.pricingBreakdown && typeof existing.pricingBreakdown === 'object'
                ? (existing.pricingBreakdown as Record<string, unknown>)
                : {};
            priceOverrideData = {
              totalCents: d.approvedTotalCents,
              baseRateCents: computedBase,
              pricingStatus: 'ESTIMATED',
              pricingStatusReason: 'Custom charter total configured and ready for payment.',
              pricingBreakdown: {
                ...prevBreakdown,
                pricingStatus: 'ESTIMATED',
                pricingStatusReason: 'Custom charter total configured and ready for payment.',
                baseRateCents: computedBase,
                totalCents: d.approvedTotalCents
              } as Prisma.InputJsonValue
            };
          }

          return tx.booking.update({
            where: { id: existing.id },
            data: {
              status: nextStatus,
              ...priceOverrideData,
              ...(d.internalNotes !== undefined ? { internalNotes: d.internalNotes } : {})
            },
            include: {
              customer: true,
              yacht: { select: { id: true, name: true, slug: true } },
              destination: { select: { id: true, name: true, displayName: true } },
              statusHistory: { orderBy: { createdAt: 'desc' } }
            }
          });
        });
      } catch (err: any) {
        // Catch PostgreSQL exclusion constraint violation (23P01) as a 409 ConflictError
        if (err?.code === 'P2004' || err?.meta?.code === '23P01' || String(err?.message).includes('bookings_no_overlap_confirmed')) {
          throw new ConflictError(
            'Cannot confirm reservation: overlapping confirmed reservation constraint triggered.'
          );
        }
        throw err;
      }

      await writeAuditLog(fastify.prisma, request, {
        action: 'BOOKING_UPDATED',
        entityType: 'Booking',
        entityId: updated.id,
        metadata: {
          referenceCode: updated.referenceCode,
          status: updated.status,
          reason: d.reason ?? null
        }
      });

      if (statusChangedTo && statusChangedTo !== 'PENDING') {
        const amountDueCents =
          updated.amountPaidCents > 0 ? 0 : Math.max(0, updated.totalCents || 0);
        // Never leak internal `d.reason` or `d.internalNotes` into customer-facing emails!
        await notifications.notifyBookingStatusChange({
          bookingId: updated.id,
          referenceCode: updated.referenceCode,
          customerName: updated.customer.fullName,
          customerEmail: updated.customer.email,
          yachtName: updated.yacht.name,
          newStatus: statusChangedTo,
          customerMessage: d.customerMessage,
          amountDueCents
        });
      }

      return { data: updated };
    }
  );
}
