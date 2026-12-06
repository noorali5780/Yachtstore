import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { checkYachtAvailability } from './availability.service.js';
import { findYachtByIdOrSlug } from '../pricing/pricing.service.js';
import { writeAuditLog } from '../../plugins/auth.js';
import { BadRequestError, NotFoundError } from '../../utils/errors.js';
import { calculateCalendarDays, formatCalendarDate, parseCalendarDate } from '../../utils/dates.js';

const availabilityQuerySchema = z.object({
  yacht: z.string().trim().min(1).max(160),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
});

const calendarQuerySchema = z.object({
  yacht: z.string().trim().min(1).max(160),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
});

const adminBlockCreateSchema = z
  .object({
    entryType: z.enum(['BLOCK', 'MAINTENANCE']).default('BLOCK'),
    yachtId: z.string().uuid(),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    blockType: z.enum(['UNAVAILABLE', 'BLACKOUT', 'HOLD']).default('UNAVAILABLE'),
    title: z
      .string()
      .trim()
      .min(2)
      .max(160)
      .optional()
      .or(z.literal('').transform(() => undefined)),
    reason: z.string().trim().max(500).optional()
  })
  .strict();

export async function registerAvailabilityRoutes(fastify: FastifyInstance): Promise<void> {
  // Public: check specific yacht date range
  fastify.get('/api/v1/availability', async (request) => {
    const parsed = availabilityQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new BadRequestError('Invalid availability check parameters.', parsed.error.issues);
    }

    const result = await checkYachtAvailability(
      fastify.prisma,
      parsed.data.yacht,
      parsed.data.startDate,
      parsed.data.endDate
    );

    return { data: result };
  });

  // Public: sanitized unavailable intervals for calendar UI (never leaks customer details)
  fastify.get('/api/v1/availability/calendar', async (request) => {
    const parsed = calendarQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new BadRequestError('Invalid calendar query parameters.', parsed.error.issues);
    }

    const yacht = await findYachtByIdOrSlug(fastify.prisma, parsed.data.yacht);
    if (!yacht) throw new NotFoundError('Yacht not found.');

    const fromDate = parsed.data.from ? parseCalendarDate(parsed.data.from) : new Date();
    const toDate = parsed.data.to
      ? parseCalendarDate(parsed.data.to)
      : new Date(fromDate.getTime() + 180 * 24 * 60 * 60 * 1000);

    const now = new Date();
    const [confirmed, pendingHolds, blocks, maintenance] = await Promise.all([
      fastify.prisma.booking.findMany({
        where: {
          yachtId: yacht.id,
          status: 'CONFIRMED',
          startDate: { lt: toDate },
          endDate: { gt: fromDate }
        },
        select: { startDate: true, endDate: true }
      }),
      fastify.prisma.booking.findMany({
        where: {
          yachtId: yacht.id,
          status: { in: ['PENDING', 'APPROVED', 'ENQUIRY'] },
          OR: [{ holdExpiresAt: { gt: now } }, { paymentStatus: 'PROCESSING' }],
          startDate: { lt: toDate },
          endDate: { gt: fromDate }
        },
        select: { startDate: true, endDate: true }
      }),
      fastify.prisma.availabilityBlock.findMany({
        where: {
          yachtId: yacht.id,
          startDate: { lt: toDate },
          endDate: { gt: fromDate }
        },
        select: { startDate: true, endDate: true, blockType: true }
      }),
      fastify.prisma.maintenancePeriod.findMany({
        where: {
          yachtId: yacht.id,
          startDate: { lt: toDate },
          endDate: { gt: fromDate }
        },
        select: { startDate: true, endDate: true }
      })
    ]);

    return {
      data: {
        yachtId: yacht.id,
        yachtSlug: yacht.slug,
        unavailableRanges: [
          ...confirmed.map((c) => ({
            startDate: formatCalendarDate(c.startDate),
            endDate: formatCalendarDate(c.endDate),
            kind: 'RESERVED'
          })),
          ...pendingHolds.map((h) => ({
            startDate: formatCalendarDate(h.startDate),
            endDate: formatCalendarDate(h.endDate),
            kind: 'HOLD'
          })),
          ...blocks.map((b) => ({
            startDate: formatCalendarDate(b.startDate),
            endDate: formatCalendarDate(b.endDate),
            kind: b.blockType
          })),
          ...maintenance.map((m) => ({
            startDate: formatCalendarDate(m.startDate),
            endDate: formatCalendarDate(m.endDate),
            kind: 'MAINTENANCE'
          }))
        ]
      }
    };
  });

  // Admin: view all blocks, maintenance periods, and confirmed bookings
  fastify.get(
    '/api/v1/admin/availability',
    { preHandler: [fastify.requirePermission('availability:read')] },
    async (request) => {
      const { yachtId } = z
        .object({ yachtId: z.string().uuid().optional() })
        .parse(request.query ?? {});

      const [blocks, maintenance, confirmedBookings] = await Promise.all([
        fastify.prisma.availabilityBlock.findMany({
          where: yachtId ? { yachtId } : undefined,
          include: { yacht: { select: { id: true, name: true, slug: true } } },
          orderBy: { startDate: 'asc' }
        }),
        fastify.prisma.maintenancePeriod.findMany({
          where: yachtId ? { yachtId } : undefined,
          include: { yacht: { select: { id: true, name: true, slug: true } } },
          orderBy: { startDate: 'asc' }
        }),
        fastify.prisma.booking.findMany({
          where: {
            status: 'CONFIRMED',
            ...(yachtId ? { yachtId } : {})
          },
          select: {
            id: true,
            referenceCode: true,
            startDate: true,
            endDate: true,
            totalGuests: true,
            yacht: { select: { id: true, name: true, slug: true } }
          },
          orderBy: { startDate: 'asc' }
        })
      ]);

      return { data: { blocks, maintenance, confirmedBookings } };
    }
  );

  // Admin: create availability block or maintenance period
  fastify.post(
    '/api/v1/admin/availability',
    { preHandler: [fastify.requirePermission('availability:write')] },
    async (request, reply) => {
      const parsed = adminBlockCreateSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Invalid availability payload.', parsed.error.issues);
      }
      const d = parsed.data;

      if (calculateCalendarDays(d.startDate, d.endDate) <= 0) {
        throw new BadRequestError('endDate must be strictly after startDate.');
      }

      const yacht = await fastify.prisma.yacht.findUnique({ where: { id: d.yachtId } });
      if (!yacht) throw new NotFoundError('Yacht not found.');

      const startDate = parseCalendarDate(d.startDate);
      const endDate = parseCalendarDate(d.endDate);

      if (d.entryType === 'MAINTENANCE') {
        const created = await fastify.prisma.maintenancePeriod.create({
          data: {
            yachtId: yacht.id,
            startDate,
            endDate,
            title: d.title || 'Scheduled Vessel Maintenance',
            notes: d.reason ?? null,
            createdByAdminId: request.adminUser?.id ?? null
          }
        });

        await writeAuditLog(fastify.prisma, request, {
          action: 'MAINTENANCE_CREATED',
          entityType: 'MaintenancePeriod',
          entityId: created.id,
          metadata: { yachtId: yacht.id, startDate: d.startDate, endDate: d.endDate }
        });

        reply.code(201);
        return { data: { entryType: 'MAINTENANCE', item: created } };
      }

      const created = await fastify.prisma.availabilityBlock.create({
        data: {
          yachtId: yacht.id,
          startDate,
          endDate,
          blockType: d.blockType,
          reason: d.reason ?? d.title ?? null,
          createdByAdminId: request.adminUser?.id ?? null
        }
      });

      await writeAuditLog(fastify.prisma, request, {
        action: 'AVAILABILITY_BLOCK_CREATED',
        entityType: 'AvailabilityBlock',
        entityId: created.id,
        metadata: { yachtId: yacht.id, startDate: d.startDate, endDate: d.endDate, blockType: d.blockType }
      });

      reply.code(201);
      return { data: { entryType: 'BLOCK', item: created } };
    }
  );

  // Admin: delete availability block or maintenance period
  fastify.delete(
    '/api/v1/admin/availability/:id',
    { preHandler: [fastify.requirePermission('availability:write')] },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const { entryType } = z
        .object({ entryType: z.enum(['BLOCK', 'MAINTENANCE']).default('BLOCK') })
        .parse(request.query ?? {});

      if (entryType === 'MAINTENANCE') {
        const existing = await fastify.prisma.maintenancePeriod.findUnique({ where: { id } });
        if (!existing) throw new NotFoundError('Maintenance period not found.');
        await fastify.prisma.maintenancePeriod.delete({ where: { id } });
        await writeAuditLog(fastify.prisma, request, {
          action: 'MAINTENANCE_DELETED',
          entityType: 'MaintenancePeriod',
          entityId: id
        });
        return { data: { deleted: true, id } };
      }

      const existing = await fastify.prisma.availabilityBlock.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError('Availability block not found.');
      await fastify.prisma.availabilityBlock.delete({ where: { id } });
      await writeAuditLog(fastify.prisma, request, {
        action: 'AVAILABILITY_BLOCK_DELETED',
        entityType: 'AvailabilityBlock',
        entityId: id
      });
      return { data: { deleted: true, id } };
    }
  );
}
