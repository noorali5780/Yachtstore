import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AdminRoleName, PrismaClient } from '@prisma/client';
import { ForbiddenError, UnauthorizedError } from '../utils/errors.js';
import { sha256Hex, timingSafeEqualStr } from '../utils/crypto.js';

export const ADMIN_COOKIE_NAME = 'yb_admin_session';
export const CLIENT_COOKIE_NAME = 'yb_client_session';

export interface AuthenticatedAdmin {
  id: string;
  email: string;
  username: string;
  fullName: string;
  role: AdminRoleName;
  accountType: 'ADMIN' | 'STAFF';
  permissions: string[];
}

export interface AuthenticatedClient {
  id: string;
  email: string;
  username: string | null;
  fullName: string;
  phone: string;
  accountType: 'CLIENT';
  role: 'CLIENT';
}

export interface ActiveSessionMeta {
  id: string;
  csrfToken: string;
  expiresAt: Date;
}

declare module 'fastify' {
  interface FastifyRequest {
    adminUser?: AuthenticatedAdmin;
    adminSession?: ActiveSessionMeta;
    clientUser?: AuthenticatedClient;
    clientSession?: ActiveSessionMeta;
  }
  interface FastifyInstance {
    requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireClient: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requirePermission: (
      permissionCode: string
    ) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function writeAuditLog(
  prisma: PrismaClient,
  request: FastifyRequest,
  entry: {
    adminUserId?: string | null;
    action: string;
    entityType: string;
    entityId?: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  await prisma.auditLog.create({
    data: {
      adminUserId: entry.adminUserId ?? request.adminUser?.id ?? null,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      metadata: (entry.metadata ?? {}) as object,
      ipAddress: request.ip ?? null,
      userAgent: (request.headers['user-agent'] ?? '').slice(0, 500) || null
    }
  });
}

function checkCsrfIfMutating(request: FastifyRequest, expectedCsrf: string): void {
  if (!MUTATING_METHODS.has(request.method)) return;
  const csrfHeader = request.headers['x-csrf-token'];
  const provided = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
  if (!provided || !timingSafeEqualStr(provided, expectedCsrf)) {
    throw new ForbiddenError('Invalid or missing CSRF token.');
  }
}

export async function tryResolveAdminSession(
  prisma: PrismaClient,
  request: FastifyRequest,
  enforceCsrf = true
): Promise<boolean> {
  if (request.adminUser && request.adminSession) return true;

  const rawToken = request.cookies?.[ADMIN_COOKIE_NAME];
  if (!rawToken || typeof rawToken !== 'string' || rawToken.length < 32) {
    return false;
  }

  const tokenHash = sha256Hex(rawToken);
  const session = await prisma.adminSession.findUnique({
    where: { tokenHash },
    include: {
      adminUser: {
        include: {
          role: {
            include: {
              permissions: {
                include: { permission: true }
              }
            }
          }
        }
      }
    }
  });

  if (!session || session.revokedAt || session.expiresAt <= new Date()) {
    return false;
  }

  if (!session.adminUser.isActive) {
    throw new ForbiddenError('Account is disabled.');
  }

  const permissions = session.adminUser.role.permissions.map((rp) => rp.permission.code);
  const accountType = session.adminUser.role.name === 'SUPER_ADMIN' ? 'ADMIN' : 'STAFF';

  request.adminUser = {
    id: session.adminUser.id,
    email: session.adminUser.email,
    username: session.adminUser.username,
    fullName: session.adminUser.fullName,
    role: session.adminUser.role.name,
    accountType,
    permissions
  };

  request.adminSession = {
    id: session.id,
    csrfToken: session.csrfToken,
    expiresAt: session.expiresAt
  };

  if (enforceCsrf) {
    checkCsrfIfMutating(request, session.csrfToken);
  }
  return true;
}

export async function tryResolveClientSession(
  prisma: PrismaClient,
  request: FastifyRequest,
  enforceCsrf = true
): Promise<boolean> {
  if (request.clientUser && request.clientSession) return true;

  const rawToken = request.cookies?.[CLIENT_COOKIE_NAME];
  if (!rawToken || typeof rawToken !== 'string' || rawToken.length < 32) {
    return false;
  }

  const tokenHash = sha256Hex(rawToken);
  const session = await prisma.customerSession.findUnique({
    where: { tokenHash },
    include: { customer: true }
  });

  if (!session || session.revokedAt || session.expiresAt <= new Date()) {
    return false;
  }

  if (session.customer.accountStatus === 'SUSPENDED') {
    throw new ForbiddenError('Account is suspended.');
  }

  if (!session.customer.emailVerified) {
    return false;
  }

  request.clientUser = {
    id: session.customer.id,
    email: session.customer.email,
    username: session.customer.username,
    fullName: session.customer.fullName,
    phone: session.customer.phone,
    accountType: 'CLIENT',
    role: 'CLIENT'
  };

  request.clientSession = {
    id: session.id,
    csrfToken: session.csrfToken,
    expiresAt: session.expiresAt
  };

  if (enforceCsrf) {
    checkCsrfIfMutating(request, session.csrfToken);
  }
  return true;
}

export default fp(async function authPlugin(fastify: FastifyInstance) {
  fastify.decorate('requireAdmin', async function (request: FastifyRequest) {
    const ok = await tryResolveAdminSession(fastify.prisma, request, true);
    if (!ok) {
      throw new UnauthorizedError('Valid staff or administrator session required.');
    }
  });

  fastify.decorate('requireClient', async function (request: FastifyRequest) {
    const ok = await tryResolveClientSession(fastify.prisma, request, true);
    if (!ok) {
      throw new UnauthorizedError('Valid member session required.');
    }
  });

  fastify.decorate('requirePermission', function (permissionCode: string) {
    return async function (request: FastifyRequest) {
      const ok = await tryResolveAdminSession(fastify.prisma, request, true);
      if (!ok || !request.adminUser) {
        throw new UnauthorizedError('Valid staff or administrator session required.');
      }
      if (request.adminUser.role === 'SUPER_ADMIN') {
        return;
      }
      if (!request.adminUser.permissions.includes(permissionCode)) {
        throw new ForbiddenError(`Missing required permission: ${permissionCode}`);
      }
    };
  });
});
