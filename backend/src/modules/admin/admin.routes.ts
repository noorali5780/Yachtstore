import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { writeAuditLog } from '../../plugins/auth.js';
import { hashPassword } from '../../utils/crypto.js';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors.js';

const createAdminSchema = z
  .object({
    email: z.string().trim().email().max(180),
    username: z
      .string()
      .trim()
      .min(3)
      .max(60)
      .regex(/^[a-z0-9_.-]+$/i),
    fullName: z.string().trim().min(2).max(160),
    password: z.string().min(10).max(200),
    role: z.enum(['SUPER_ADMIN', 'MANAGER', 'OPERATOR']).default('OPERATOR')
  })
  .strict();

const updateAdminSchema = z
  .object({
    fullName: z.string().trim().min(2).max(160).optional(),
    role: z.enum(['SUPER_ADMIN', 'MANAGER', 'OPERATOR']).optional(),
    isActive: z.boolean().optional(),
    password: z.string().min(10).max(200).optional()
  })
  .strict();

export async function registerAdminRoutes(fastify: FastifyInstance): Promise<void> {
  // Dashboard overview metrics
  fastify.get(
    '/api/v1/admin/dashboard',
    { preHandler: [fastify.requireAdmin] },
    async () => {
      const now = new Date();
      const [
        totalYachts,
        visibleYachts,
        archivedYachts,
        totalCustomers,
        pendingEnquiries,
        activeCheckoutHolds,
        approvedBookings,
        confirmedBookings,
        revenueAgg,
        paymentsAgg,
        reconciliationAlerts,
        recentBookings
      ] = await Promise.all([
        fastify.prisma.yacht.count(),
        fastify.prisma.yacht.count({ where: { isVisible: true, isArchived: false } }),
        fastify.prisma.yacht.count({ where: { isArchived: true } }),
        fastify.prisma.customer.count(),
        fastify.prisma.booking.count({ where: { status: 'ENQUIRY' } }),
        fastify.prisma.booking.count({
          where: {
            status: 'PENDING',
            OR: [{ holdExpiresAt: { gt: now } }, { paymentStatus: 'PROCESSING' }]
          }
        }),
        fastify.prisma.booking.count({ where: { status: 'APPROVED' } }),
        fastify.prisma.booking.count({ where: { status: 'CONFIRMED' } }),
        fastify.prisma.booking.aggregate({
          where: { status: 'CONFIRMED' },
          _sum: { totalCents: true }
        }),
        fastify.prisma.payment.aggregate({
          where: { status: { in: ['SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED'] } },
          _sum: { amountReceivedCents: true, amountRefundedCents: true },
          _count: { id: true }
        }),
        fastify.prisma.payment.count({ where: { reconciliationRequired: true } }),
        fastify.prisma.booking.findMany({
          take: 8,
          orderBy: { createdAt: 'desc' },
          include: {
            customer: { select: { id: true, fullName: true, email: true } },
            yacht: { select: { id: true, name: true, slug: true } },
            destination: { select: { id: true, displayName: true } },
            payment: {
              select: {
                checkoutReference: true,
                stripePaymentIntentId: true,
                status: true,
                amountReceivedCents: true,
                amountRefundedCents: true,
                reconciliationRequired: true
              }
            }
          }
        })
      ]);

      return {
        data: {
          fleet: {
            total: totalYachts,
            visible: visibleYachts,
            archived: archivedYachts
          },
          bookings: {
            enquiries: pendingEnquiries,
            pendingHolds: activeCheckoutHolds,
            approved: approvedBookings,
            confirmed: confirmedBookings,
            confirmedTotalCents: revenueAgg._sum.totalCents ?? 0
          },
          payments: {
            completedCount: paymentsAgg._count.id ?? 0,
            collectedCents: paymentsAgg._sum.amountReceivedCents ?? 0,
            refundedCents: paymentsAgg._sum.amountRefundedCents ?? 0,
            netCollectedCents:
              (paymentsAgg._sum.amountReceivedCents ?? 0) -
              (paymentsAgg._sum.amountRefundedCents ?? 0),
            reconciliationAlerts
          },
          customers: {
            total: totalCustomers
          },
          recentBookings
        }
      };
    }
  );

  // Audit logs
  fastify.get(
    '/api/v1/admin/audit-logs',
    { preHandler: [fastify.requirePermission('audit:read')] },
    async (request) => {
      const q = z
        .object({
          limit: z.coerce.number().int().min(1).max(200).default(50)
        })
        .parse(request.query ?? {});

      const logs = await fastify.prisma.auditLog.findMany({
        take: q.limit,
        orderBy: { createdAt: 'desc' },
        include: {
          adminUser: { select: { id: true, fullName: true, email: true, username: true } }
        }
      });

      return { data: logs };
    }
  );

  // Admin account management (SUPER_ADMIN only via users:manage permission)
  fastify.get(
    '/api/v1/admin/users',
    { preHandler: [fastify.requirePermission('users:manage')] },
    async () => {
      const users = await fastify.prisma.adminUser.findMany({
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          email: true,
          username: true,
          fullName: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
          role: { select: { id: true, name: true } }
        }
      });
      return { data: users };
    }
  );

  fastify.post(
    '/api/v1/admin/users',
    { preHandler: [fastify.requirePermission('users:manage')] },
    async (request, reply) => {
      const parsed = createAdminSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Invalid administrator account payload.', parsed.error.issues);
      }
      const d = parsed.data;
      const email = d.email.toLowerCase();
      const username = d.username.toLowerCase();

      const [duplicate, customerConflict] = await Promise.all([
        fastify.prisma.adminUser.findFirst({
          where: { OR: [{ email }, { username }] }
        }),
        fastify.prisma.customer.findFirst({
          where: { OR: [{ email }, { username }] },
          select: { id: true }
        })
      ]);
      if (duplicate || customerConflict) {
        throw new ConflictError('An account with that email or username already exists.');
      }

      const role = await fastify.prisma.role.findUnique({ where: { name: d.role } });
      if (!role) throw new BadRequestError(`Role '${d.role}' is not initialized.`);

      const passwordHash = await hashPassword(d.password);
      const created = await fastify.prisma.adminUser.create({
        data: {
          email,
          username,
          fullName: d.fullName,
          passwordHash,
          roleId: role.id,
          isActive: true
        },
        select: {
          id: true,
          email: true,
          username: true,
          fullName: true,
          isActive: true,
          createdAt: true,
          role: { select: { name: true } }
        }
      });

      await writeAuditLog(fastify.prisma, request, {
        action: 'ADMIN_USER_CREATED',
        entityType: 'AdminUser',
        entityId: created.id,
        metadata: { email: created.email, role: d.role }
      });

      reply.code(201);
      return { data: created };
    }
  );

  fastify.patch(
    '/api/v1/admin/users/:id',
    { preHandler: [fastify.requirePermission('users:manage')] },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const parsed = updateAdminSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Invalid administrator update payload.', parsed.error.issues);
      }
      const d = parsed.data;

      const existing = await fastify.prisma.adminUser.findUnique({
        where: { id },
        include: { role: true }
      });
      if (!existing) throw new NotFoundError('Administrator not found.');

      if (request.adminUser?.id === id) {
        if (d.isActive === false) {
          throw new BadRequestError('You cannot disable your own active administrator account.');
        }
        if (d.role && d.role !== existing.role?.name) {
          throw new BadRequestError('You cannot change your own administrative role.');
        }
      }

      let roleId: string | undefined;
      if (d.role) {
        const r = await fastify.prisma.role.findUnique({ where: { name: d.role } });
        if (!r) throw new BadRequestError('Invalid role.');
        roleId = r.id;
      }

      const passwordHash = d.password ? await hashPassword(d.password) : undefined;

      const updated = await fastify.prisma.adminUser.update({
        where: { id },
        data: {
          ...(d.fullName !== undefined ? { fullName: d.fullName } : {}),
          ...(roleId !== undefined ? { roleId } : {}),
          ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
          ...(passwordHash !== undefined ? { passwordHash } : {})
        },
        select: {
          id: true,
          email: true,
          username: true,
          fullName: true,
          isActive: true,
          role: { select: { name: true } }
        }
      });

      if (d.isActive === false || passwordHash) {
        await fastify.prisma.adminSession.updateMany({
          where: { adminUserId: id, revokedAt: null },
          data: { revokedAt: new Date() }
        });
      }

      await writeAuditLog(fastify.prisma, request, {
        action: 'ADMIN_USER_UPDATED',
        entityType: 'AdminUser',
        entityId: updated.id,
        metadata: { isActive: updated.isActive, role: updated.role.name }
      });

      return { data: updated };
    }
  );
}
