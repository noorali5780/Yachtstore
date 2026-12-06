import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { writeAuditLog } from '../../plugins/auth.js';
import { BadRequestError, NotFoundError } from '../../utils/errors.js';

const listCustomersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  status: z.enum(['ACTIVE', 'VIP', 'SUSPENDED']).optional(),
  search: z.string().trim().max(160).optional()
});

const updateCustomerSchema = z
  .object({
    fullName: z.string().trim().min(2).max(160).optional(),
    phone: z.string().trim().min(7).max(40).optional(),
    accountStatus: z.enum(['ACTIVE', 'VIP', 'SUSPENDED']).optional(),
    adminNotes: z.string().max(4000).nullable().optional()
  })
  .strict();

export async function registerCustomerRoutes(fastify: FastifyInstance): Promise<void> {
  // Strictly administrative — customer records are NEVER exposed through public endpoints
  fastify.get(
    '/api/v1/admin/customers',
    { preHandler: [fastify.requirePermission('customers:read')] },
    async (request) => {
      const parsed = listCustomersQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new BadRequestError('Invalid customer query parameters.', parsed.error.issues);
      }
      const q = parsed.data;

      const where: Prisma.CustomerWhereInput = {
        ...(q.status ? { accountStatus: q.status } : {}),
        ...(q.search
          ? {
              OR: [
                { fullName: { contains: q.search, mode: 'insensitive' } },
                { email: { contains: q.search, mode: 'insensitive' } },
                { phone: { contains: q.search, mode: 'insensitive' } }
              ]
            }
          : {})
      };

      const skip = (q.page - 1) * q.pageSize;
      const [total, customers] = await Promise.all([
        fastify.prisma.customer.count({ where }),
        fastify.prisma.customer.findMany({
          where,
          skip,
          take: q.pageSize,
          orderBy: { createdAt: 'desc' },
          include: {
            _count: { select: { bookings: true } },
            bookings: {
              take: 5,
              orderBy: { createdAt: 'desc' },
              select: {
                id: true,
                referenceCode: true,
                status: true,
                startDate: true,
                endDate: true,
                totalCents: true,
                yacht: { select: { id: true, name: true, slug: true } }
              }
            }
          }
        })
      ]);

      return {
        data: customers,
        meta: {
          page: q.page,
          pageSize: q.pageSize,
          total,
          totalPages: Math.max(1, Math.ceil(total / q.pageSize))
        }
      };
    }
  );

  fastify.get(
    '/api/v1/admin/customers/:id',
    { preHandler: [fastify.requirePermission('customers:read')] },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const customer = await fastify.prisma.customer.findUnique({
        where: { id },
        include: {
          bookings: {
            orderBy: { createdAt: 'desc' },
            include: {
              yacht: { select: { id: true, name: true, slug: true } },
              destination: { select: { id: true, name: true, displayName: true } }
            }
          }
        }
      });
      if (!customer) throw new NotFoundError('Customer not found.');
      return { data: customer };
    }
  );

  fastify.patch(
    '/api/v1/admin/customers/:id',
    { preHandler: [fastify.requirePermission('customers:write')] },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const parsed = updateCustomerSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Invalid customer update payload.', parsed.error.issues);
      }

      const existing = await fastify.prisma.customer.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError('Customer not found.');

      const now = new Date();
      const updated = await fastify.prisma.$transaction(async (tx) => {
        const cust = await tx.customer.update({
          where: { id },
          data: parsed.data
        });

        if (parsed.data.accountStatus === 'SUSPENDED') {
          await tx.customerSession.updateMany({
            where: { customerId: id, revokedAt: null },
            data: { revokedAt: now }
          });
          await tx.emailOtpChallenge.updateMany({
            where: { customerId: id, consumedAt: null, invalidatedAt: null },
            data: { invalidatedAt: now }
          });
          await tx.passwordResetToken.updateMany({
            where: { customerId: id, consumedAt: null, invalidatedAt: null },
            data: { invalidatedAt: now }
          });
        }

        return cust;
      });

      await writeAuditLog(fastify.prisma, request, {
        action: 'CUSTOMER_UPDATED',
        entityType: 'Customer',
        entityId: updated.id,
        metadata: { accountStatus: updated.accountStatus }
      });

      return { data: updated };
    }
  );
}
