import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { calculateAuthoritativeQuote } from './pricing.service.js';
import { writeAuditLog } from '../../plugins/auth.js';
import { BadRequestError, NotFoundError } from '../../utils/errors.js';
import { parseCalendarDate } from '../../utils/dates.js';

const quoteSchema = z.object({
  yacht: z.string().trim().min(1).max(120),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  adults: z.coerce.number().int().min(1).max(50).default(4),
  children: z.coerce.number().int().min(0).max(30).default(0),
  charterStyle: z
    .string()
    .transform((v) => v.toUpperCase())
    .pipe(z.enum(['DAY', 'OVERNIGHT']))
    .default('DAY'),
  serviceIds: z
    .union([
      z.array(z.string().uuid()),
      z.string().transform((s) =>
        s
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
      )
    ])
    .optional(),
  discountCode: z.string().trim().max(64).optional()
});

const pricingRuleCreateSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    ruleType: z.enum([
      'SEASONAL',
      'WEEKEND',
      'DURATION_DISCOUNT',
      'GUEST_SURCHARGE',
      'TAX_FEE',
      'CUSTOM_DISCOUNT'
    ]),
    yachtId: z.string().uuid().nullable().optional(),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).optional().default([]),
    minDays: z.number().int().min(1).max(365).nullable().optional(),
    maxDays: z.number().int().min(1).max(365).nullable().optional(),
    minGuests: z.number().int().min(1).max(100).nullable().optional(),
    percentageDelta: z.number().min(-100).max(500).nullable().optional(),
    flatDeltaCents: z.number().int().min(-100_000_000).max(100_000_000).nullable().optional(),
    priority: z.number().int().min(1).max(1000).optional().default(100),
    isActive: z.boolean().optional().default(true),
    notes: z.string().max(500).nullable().optional()
  })
  .strict();

const pricingRuleUpdateSchema = pricingRuleCreateSchema.partial();

const serviceCreateSchema = z
  .object({
    slug: z.string().trim().min(2).max(80).regex(/^[a-z0-9-]+$/),
    name: z.string().trim().min(2).max(120),
    description: z.string().trim().min(2).max(500),
    priceCents: z.number().int().min(0).max(50_000_000),
    pricingUnit: z.enum(['FLAT', 'PER_DAY', 'PER_GUEST']).default('FLAT'),
    isActive: z.boolean().optional().default(true),
    sortOrder: z.number().int().min(0).max(1000).optional().default(0)
  })
  .strict();

export async function registerPricingRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/api/v1/pricing/quote', async (request) => {
    const parsed = quoteSchema.safeParse(request.query);
    if (!parsed.success) {
      throw new BadRequestError('Invalid quote parameters.', parsed.error.issues);
    }
    const quote = await calculateAuthoritativeQuote(fastify.prisma, {
      yachtIdOrSlug: parsed.data.yacht,
      startDate: parsed.data.startDate,
      endDate: parsed.data.endDate,
      adults: parsed.data.adults,
      children: parsed.data.children,
      charterStyle: parsed.data.charterStyle,
      serviceIds: parsed.data.serviceIds,
      discountCode: parsed.data.discountCode
    });
    return { data: quote };
  });

  fastify.post('/api/v1/pricing/quote', async (request) => {
    const parsed = quoteSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new BadRequestError('Invalid quote payload.', parsed.error.issues);
    }
    const quote = await calculateAuthoritativeQuote(fastify.prisma, {
      yachtIdOrSlug: parsed.data.yacht,
      startDate: parsed.data.startDate,
      endDate: parsed.data.endDate,
      adults: parsed.data.adults,
      children: parsed.data.children,
      charterStyle: parsed.data.charterStyle,
      serviceIds: parsed.data.serviceIds,
      discountCode: parsed.data.discountCode
    });
    return { data: quote };
  });

  fastify.get(
    '/api/v1/admin/pricing',
    { preHandler: [fastify.requirePermission('pricing:read')] },
    async () => {
      const [rules, services] = await Promise.all([
        fastify.prisma.pricingRule.findMany({
          include: { yacht: { select: { id: true, name: true, slug: true } } },
          orderBy: [{ priority: 'asc' }, { createdAt: 'desc' }]
        }),
        fastify.prisma.additionalService.findMany({
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }]
        })
      ]);
      return { data: { rules, services } };
    }
  );

  fastify.post(
    '/api/v1/admin/pricing',
    { preHandler: [fastify.requirePermission('pricing:write')] },
    async (request, reply) => {
      const parsed = pricingRuleCreateSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Invalid pricing rule payload.', parsed.error.issues);
      }
      const d = parsed.data;
      const startObj = d.startDate ? parseCalendarDate(d.startDate) : null;
      const endObj = d.endDate ? parseCalendarDate(d.endDate) : null;
      if (startObj && endObj && endObj < startObj) {
        throw new BadRequestError('Pricing rule endDate cannot be earlier than startDate.');
      }
      if (d.minDays != null && d.maxDays != null && d.maxDays < d.minDays) {
        throw new BadRequestError('Pricing rule maxDays cannot be less than minDays.');
      }
      const created = await fastify.prisma.pricingRule.create({
        data: {
          name: d.name,
          ruleType: d.ruleType,
          yachtId: d.yachtId ?? null,
          startDate: startObj,
          endDate: endObj,
          daysOfWeek: d.daysOfWeek,
          minDays: d.minDays ?? null,
          maxDays: d.maxDays ?? null,
          minGuests: d.minGuests ?? null,
          percentageDelta: d.percentageDelta ?? null,
          flatDeltaCents: d.flatDeltaCents ?? null,
          priority: d.priority,
          isActive: d.isActive,
          notes: d.notes ?? null
        }
      });

      await writeAuditLog(fastify.prisma, request, {
        action: 'PRICING_RULE_CREATED',
        entityType: 'PricingRule',
        entityId: created.id,
        metadata: { name: created.name, ruleType: created.ruleType }
      });

      reply.code(201);
      return { data: created };
    }
  );

  fastify.patch(
    '/api/v1/admin/pricing/:id',
    { preHandler: [fastify.requirePermission('pricing:write')] },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const parsed = pricingRuleUpdateSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Invalid pricing rule update.', parsed.error.issues);
      }

      const existing = await fastify.prisma.pricingRule.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError('Pricing rule not found.');

      const d = parsed.data;
      const nextStart =
        d.startDate !== undefined ? (d.startDate ? parseCalendarDate(d.startDate) : null) : existing.startDate;
      const nextEnd =
        d.endDate !== undefined ? (d.endDate ? parseCalendarDate(d.endDate) : null) : existing.endDate;
      if (nextStart && nextEnd && nextEnd < nextStart) {
        throw new BadRequestError('Pricing rule endDate cannot be earlier than startDate.');
      }
      const nextMinDays = d.minDays !== undefined ? d.minDays : existing.minDays;
      const nextMaxDays = d.maxDays !== undefined ? d.maxDays : existing.maxDays;
      if (nextMinDays != null && nextMaxDays != null && nextMaxDays < nextMinDays) {
        throw new BadRequestError('Pricing rule maxDays cannot be less than minDays.');
      }
      const updated = await fastify.prisma.pricingRule.update({
        where: { id },
        data: {
          ...(d.name !== undefined ? { name: d.name } : {}),
          ...(d.ruleType !== undefined ? { ruleType: d.ruleType } : {}),
          ...(d.yachtId !== undefined ? { yachtId: d.yachtId } : {}),
          ...(d.startDate !== undefined
            ? { startDate: d.startDate ? parseCalendarDate(d.startDate) : null }
            : {}),
          ...(d.endDate !== undefined
            ? { endDate: d.endDate ? parseCalendarDate(d.endDate) : null }
            : {}),
          ...(d.daysOfWeek !== undefined ? { daysOfWeek: d.daysOfWeek } : {}),
          ...(d.minDays !== undefined ? { minDays: d.minDays } : {}),
          ...(d.maxDays !== undefined ? { maxDays: d.maxDays } : {}),
          ...(d.minGuests !== undefined ? { minGuests: d.minGuests } : {}),
          ...(d.percentageDelta !== undefined ? { percentageDelta: d.percentageDelta } : {}),
          ...(d.flatDeltaCents !== undefined ? { flatDeltaCents: d.flatDeltaCents } : {}),
          ...(d.priority !== undefined ? { priority: d.priority } : {}),
          ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
          ...(d.notes !== undefined ? { notes: d.notes } : {})
        }
      });

      await writeAuditLog(fastify.prisma, request, {
        action: 'PRICING_RULE_UPDATED',
        entityType: 'PricingRule',
        entityId: updated.id,
        metadata: { name: updated.name, isActive: updated.isActive }
      });

      return { data: updated };
    }
  );

  fastify.delete(
    '/api/v1/admin/pricing/:id',
    { preHandler: [fastify.requirePermission('pricing:write')] },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const existing = await fastify.prisma.pricingRule.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError('Pricing rule not found.');
      await fastify.prisma.pricingRule.delete({ where: { id } });
      await writeAuditLog(fastify.prisma, request, {
        action: 'PRICING_RULE_DELETED',
        entityType: 'PricingRule',
        entityId: id,
        metadata: { name: existing.name }
      });
      return { data: { deleted: true, id } };
    }
  );

  fastify.post(
    '/api/v1/admin/services',
    { preHandler: [fastify.requirePermission('pricing:write')] },
    async (request, reply) => {
      const parsed = serviceCreateSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Invalid additional service payload.', parsed.error.issues);
      }
      const created = await fastify.prisma.additionalService.create({ data: parsed.data });
      await writeAuditLog(fastify.prisma, request, {
        action: 'SERVICE_CREATED',
        entityType: 'AdditionalService',
        entityId: created.id,
        metadata: { slug: created.slug }
      });
      reply.code(201);
      return { data: created };
    }
  );
}
