import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Stripe from 'stripe';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { ADMIN_COOKIE_NAME, CLIENT_COOKIE_NAME } from '../src/plugins/auth.js';
import { hashPassword, sha256Hex } from '../src/utils/crypto.js';
import type { FetchLike } from '../src/modules/notifications/notifications.service.js';
import type {
  CreatePaymentIntentParams,
  CreateRefundParams,
  NormalizedStripePaymentIntent,
  NormalizedStripeRefund,
  StripeGateway
} from '../src/modules/payments/stripe.service.js';

function futureDateStr(daysFromNow: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + daysFromNow);
  return d.toISOString().slice(0, 10);
}

function extractCookieValue(setCookieHeader: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const item of list) {
    const match = item.match(new RegExp(`^${name}=([^;]+)`));
    if (match) return match[1];
  }
  return '';
}

function cloneState<T>(obj: T): T {
  return structuredClone(obj);
}

function matchesFieldCondition(actual: any, cond: any): boolean {
  if (cond === undefined) return true;
  if (cond === null || typeof cond !== 'object' || cond instanceof Date) {
    if (actual instanceof Date && cond instanceof Date) {
      return actual.getTime() === cond.getTime();
    }
    return actual === cond;
  }

  if ('equals' in cond) {
    if (cond.equals === undefined) return false;
    if (cond.mode === 'insensitive') {
      return String(actual ?? '').toLowerCase() === String(cond.equals).toLowerCase();
    }
    return actual === cond.equals;
  }
  if ('contains' in cond) {
    if (cond.mode === 'insensitive') {
      return String(actual ?? '')
        .toLowerCase()
        .includes(String(cond.contains).toLowerCase());
    }
    return String(actual ?? '').includes(String(cond.contains));
  }
  if ('in' in cond && Array.isArray(cond.in)) {
    if (!cond.in.includes(actual)) return false;
  }
  if ('notIn' in cond && Array.isArray(cond.notIn)) {
    if (cond.notIn.includes(actual)) return false;
  }
  if ('not' in cond) {
    if (actual === cond.not) return false;
  }
  if ('gt' in cond) {
    const a = actual instanceof Date ? actual.getTime() : actual;
    const b = cond.gt instanceof Date ? cond.gt.getTime() : cond.gt;
    if (!(a !== null && a !== undefined && a > b)) return false;
  }
  if ('gte' in cond) {
    const a = actual instanceof Date ? actual.getTime() : actual;
    const b = cond.gte instanceof Date ? cond.gte.getTime() : cond.gte;
    if (!(a !== null && a !== undefined && a >= b)) return false;
  }
  if ('lt' in cond) {
    const a = actual instanceof Date ? actual.getTime() : actual;
    const b = cond.lt instanceof Date ? cond.lt.getTime() : cond.lt;
    if (!(a !== null && a !== undefined && a < b)) return false;
  }
  if ('lte' in cond) {
    const a = actual instanceof Date ? actual.getTime() : actual;
    const b = cond.lte instanceof Date ? cond.lte.getTime() : cond.lte;
    if (!(a !== null && a !== undefined && a <= b)) return false;
  }
  return true;
}

/**
 * Isolated transactional relational store implementing the Prisma subset used by YachtBeast,
 * including atomic snapshot rollback on transaction failure and `bookings_no_overlap_confirmed`.
 */
function createIsolatedTransactionalPrisma() {
  interface DbState {
    roles: any[];
    permissions: any[];
    rolePermissions: any[];
    adminUsers: any[];
    adminSessions: any[];
    customers: any[];
    customerIdentities: any[];
    customerSessions: any[];
    emailOtpChallenges: any[];
    yachtCategories: any[];
    yachts: any[];
    yachtImages: any[];
    destinations: any[];
    yachtDestinations: any[];
    pricingRules: any[];
    additionalServices: any[];
    availabilityBlocks: any[];
    maintenancePeriods: any[];
    payments: any[];
    paymentRefunds: any[];
    stripeWebhookEvents: any[];
    bookings: any[];
    bookingServices: any[];
    bookingStatusHistory: any[];
    notifications: any[];
    auditLogs: any[];
  }

  let state: DbState = {
    roles: [],
    permissions: [],
    rolePermissions: [],
    adminUsers: [],
    adminSessions: [],
    customers: [],
    customerIdentities: [],
    customerSessions: [],
    emailOtpChallenges: [],
    yachtCategories: [],
    yachts: [],
    yachtImages: [],
    destinations: [],
    yachtDestinations: [],
    pricingRules: [],
    additionalServices: [],
    availabilityBlocks: [],
    maintenancePeriods: [],
    payments: [],
    paymentRefunds: [],
    stripeWebhookEvents: [],
    bookings: [],
    bookingServices: [],
    bookingStatusHistory: [],
    notifications: [],
    auditLogs: []
  };

  let failNextBookingCreateInTx = false;

  function enforceConfirmedBookingExclusion(s: DbState) {
    const confirmed = s.bookings.filter((b) => b.status === 'CONFIRMED');
    for (let i = 0; i < confirmed.length; i++) {
      for (let j = i + 1; j < confirmed.length; j++) {
        const a = confirmed[i];
        const b = confirmed[j];
        if (
          a.yachtId === b.yachtId &&
          a.startDate.getTime() < b.endDate.getTime() &&
          b.startDate.getTime() < a.endDate.getTime()
        ) {
          const err: any = new Error(
            'conflicting key value violates exclusion constraint "bookings_no_overlap_confirmed"'
          );
          err.code = 'P2004';
          err.meta = { code: '23P01' };
          throw err;
        }
      }
    }
  }

  function matchRow(s: DbState, table: keyof DbState, row: any, where: any): boolean {
    if (!where) return true;
    for (const [k, v] of Object.entries(where)) {
      if (v === undefined) continue;
      if (k === 'OR' && Array.isArray(v)) {
        if (!v.some((branch) => matchRow(s, table, row, branch))) return false;
        continue;
      }
      if (k === 'AND' && Array.isArray(v)) {
        if (!v.every((branch) => matchRow(s, table, row, branch))) return false;
        continue;
      }
      // Relational filters
      if (table === 'payments' && k === 'bookings' && v && typeof v === 'object' && 'some' in v) {
        const linked = s.bookings.filter((b) => b.paymentId === row.id);
        if (!linked.some((b) => matchRow(s, 'bookings', b, (v as any).some))) return false;
        continue;
      }
      if (table === 'bookings' && k === 'customer') {
        const cust = s.customers.find((c) => c.id === row.customerId);
        if (!cust || !matchRow(s, 'customers', cust, v)) return false;
        continue;
      }
      if (table === 'bookings' && k === 'yacht') {
        const y = s.yachts.find((x) => x.id === row.yachtId);
        if (!y || !matchRow(s, 'yachts', y, v)) return false;
        continue;
      }
      if (table === 'bookings' && k === 'payment') {
        const p = s.payments.find((x) => x.id === row.paymentId);
        if (!p || !matchRow(s, 'payments', p, v)) return false;
        continue;
      }
      if (!matchesFieldCondition(row[k], v)) return false;
    }
    return true;
  }

  function hydrateBooking(s: DbState, b: any): any {
    const yacht = s.yachts.find((y) => y.id === b.yachtId);
    const cat = yacht ? s.yachtCategories.find((c) => c.id === yacht.categoryId) : null;
    const imgs = yacht
      ? s.yachtImages
          .filter((im) => im.yachtId === yacht.id)
          .sort((x, y) => Number(y.isPrimary) - Number(x.isPrimary) || x.sortOrder - y.sortOrder)
      : [];
    const dest = s.destinations.find((d) => d.id === b.destinationId) ?? null;
    const cust = s.customers.find((c) => c.id === b.customerId) ?? null;
    const svcs = s.bookingServices.filter((bs) => bs.bookingId === b.id);
    const hist = s.bookingStatusHistory
      .filter((h) => h.bookingId === b.id)
      .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())
      .map((h) => ({
        ...cloneState(h),
        changedByAdmin: s.adminUsers.find((a) => a.id === h.changedByAdminId) ?? null
      }));
    const notifs = s.notifications
      .filter((n) => n.bookingId === b.id)
      .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime());
    const pay = b.paymentId
      ? hydratePayment(s, s.payments.find((p) => p.id === b.paymentId), 'shallow')
      : null;

    return {
      ...cloneState(b),
      customer: cust ? cloneState(cust) : null,
      yacht: yacht
        ? {
            ...cloneState(yacht),
            category: cat ? cloneState(cat) : null,
            images: cloneState(imgs)
          }
        : null,
      destination: dest ? cloneState(dest) : null,
      services: cloneState(svcs),
      statusHistory: hist,
      notifications: cloneState(notifs),
      payment: pay
    };
  }

  function hydratePayment(
    s: DbState,
    p: any,
    includeBookings: boolean | 'shallow' = true
  ): any {
    if (!p) return null;
    const cust = s.customers.find((c) => c.id === p.customerId) ?? null;
    const refunds = s.paymentRefunds
      .filter((r) => r.paymentId === p.id)
      .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())
      .map((r) => ({
        ...cloneState(r),
        initiatedByAdmin: s.adminUsers.find((a) => a.id === r.initiatedByAdminId) ?? null
      }));
    const bookings =
      includeBookings === true
        ? s.bookings
            .filter((b) => b.paymentId === p.id)
            .sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime())
            .map((b) => hydrateBooking(s, b))
        : includeBookings === 'shallow'
          ? s.bookings
              .filter((b) => b.paymentId === p.id)
              .sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime())
              .map((b) => cloneState(b))
          : [];

    return {
      ...cloneState(p),
      customer: cust ? cloneState(cust) : null,
      refunds,
      ...(includeBookings ? { bookings } : {})
    };
  }

  function applyUpdateData(target: any, data: Record<string, any>) {
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      if (v && typeof v === 'object' && !(v instanceof Date) && 'increment' in v) {
        target[k] = (target[k] ?? 0) + v.increment;
      } else {
        target[k] = v;
      }
    }
    if ('updatedAt' in target) {
      target.updatedAt = new Date();
    }
  }

  let txQueue: Promise<void> = Promise.resolve();

  function buildClientForState(getState: () => DbState, isInsideTx = false): any {
    const client: any = {
      $connect: async () => {},
      $disconnect: async () => {},
      $queryRaw: async () => [{ '?column?': 1 }],
      $transaction: async (arg: any) => {
        if (Array.isArray(arg)) {
          // Note: when passed an array of promises, Prisma evaluates them sequentially;
          // in JS, promises passed into an array were already invoked against `state`,
          // so resolve them directly.
          const results = await Promise.all(arg);
          enforceConfirmedBookingExclusion(getState());
          return results;
        }
        if (isInsideTx) {
          const snapshot = cloneState(getState());
          const txClient = buildClientForState(() => snapshot, true);
          const res = await arg(txClient);
          enforceConfirmedBookingExclusion(snapshot);
          state = snapshot;
          return res;
        }
        let releaseTx!: () => void;
        const prevTx = txQueue;
        txQueue = new Promise<void>((resolve) => {
          releaseTx = resolve;
        });
        await prevTx;
        try {
          const snapshot = cloneState(getState());
          const txClient = buildClientForState(() => snapshot, true);
          const res = await arg(txClient);
          enforceConfirmedBookingExclusion(snapshot);
          state = snapshot;
          return res;
        } finally {
          releaseTx();
        }
      },

      role: {
        findUnique: async ({ where }: any) =>
          cloneState(getState().roles.find((r) => matchRow(getState(), 'roles', r, where)) ?? null),
        findUniqueOrThrow: async ({ where }: any) => {
          const r = getState().roles.find((x) => matchRow(getState(), 'roles', x, where));
          if (!r) throw new Error('Role not found');
          return cloneState(r);
        }
      },

      adminUser: {
        findFirst: async ({ where }: any) => {
          const s = getState();
          const u = s.adminUsers.find((x) => matchRow(s, 'adminUsers', x, where));
          if (!u) return null;
          const role = s.roles.find((r) => r.id === u.roleId);
          const rps = s.rolePermissions
            .filter((rp) => rp.roleId === u.roleId)
            .map((rp) => ({
              ...rp,
              permission: s.permissions.find((p) => p.id === rp.permissionId)
            }));
          return { ...cloneState(u), role: { ...cloneState(role), permissions: rps } };
        },
        findUnique: async ({ where }: any) =>
          cloneState(
            getState().adminUsers.find((x) => matchRow(getState(), 'adminUsers', x, where)) ?? null
          ),
        update: async ({ where, data }: any) => {
          const u = getState().adminUsers.find((x) => matchRow(getState(), 'adminUsers', x, where));
          if (!u) throw new Error('AdminUser not found');
          applyUpdateData(u, data);
          return cloneState(u);
        }
      },

      adminSession: {
        create: async ({ data }: any) => {
          const row = { id: crypto.randomUUID(), createdAt: new Date(), revokedAt: null, ...data };
          getState().adminSessions.push(row);
          return cloneState(row);
        },
        findUnique: async ({ where }: any) => {
          const s = getState();
          const sess = s.adminSessions.find((x) => matchRow(s, 'adminSessions', x, where));
          if (!sess) return null;
          const u = s.adminUsers.find((a) => a.id === sess.adminUserId)!;
          const role = s.roles.find((r) => r.id === u.roleId)!;
          const rps = s.rolePermissions
            .filter((rp) => rp.roleId === u.roleId)
            .map((rp) => ({
              ...rp,
              permission: s.permissions.find((p) => p.id === rp.permissionId)!
            }));
          return {
            ...cloneState(sess),
            adminUser: { ...cloneState(u), role: { ...cloneState(role), permissions: rps } }
          };
        },
        update: async ({ where, data }: any) => {
          const sess = getState().adminSessions.find((x) =>
            matchRow(getState(), 'adminSessions', x, where)
          );
          if (!sess) throw new Error('AdminSession not found');
          applyUpdateData(sess, data);
          return cloneState(sess);
        }
      },

      customer: {
        count: async ({ where }: any = {}) =>
          getState().customers.filter((c) => matchRow(getState(), 'customers', c, where)).length,
        findUnique: async ({ where }: any) => {
          const s = getState();
          const c = s.customers.find((x) => matchRow(s, 'customers', x, where));
          if (!c) return null;
          return {
            ...cloneState(c),
            identities: cloneState(s.customerIdentities.filter((i) => i.customerId === c.id)),
            bookings: s.bookings
              .filter((b) => b.customerId === c.id)
              .map((b) => hydrateBooking(s, b))
          };
        },
        findUniqueOrThrow: async ({ where }: any) => {
          const res = await client.customer.findUnique({ where });
          if (!res) throw new Error('Customer not found');
          return res;
        },
        findFirst: async ({ where }: any) => {
          const s = getState();
          const c = s.customers.find((x) => matchRow(s, 'customers', x, where));
          if (!c) return null;
          return {
            ...cloneState(c),
            identities: cloneState(s.customerIdentities.filter((i) => i.customerId === c.id))
          };
        },
        create: async ({ data }: any) => {
          const row = {
            id: crypto.randomUUID(),
            username: null,
            phone: '',
            passwordHash: null,
            emailVerified: false,
            emailVerifiedAt: null,
            isPrivateRelayEmail: false,
            accountStatus: 'ACTIVE',
            adminNotes: null,
            lastLoginAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data
          };
          getState().customers.push(row);
          return cloneState(row);
        },
        update: async ({ where, data }: any) => {
          const c = getState().customers.find((x) => matchRow(getState(), 'customers', x, where));
          if (!c) throw new Error('Customer not found');
          applyUpdateData(c, data);
          return cloneState(c);
        },
        upsert: async ({ where, update, create }: any) => {
          const existing = getState().customers.find((x) =>
            matchRow(getState(), 'customers', x, where)
          );
          if (existing) {
            applyUpdateData(existing, update);
            return cloneState(existing);
          }
          return client.customer.create({ data: create });
        }
      },

      customerIdentity: {
        findMany: async ({ where }: any) =>
          cloneState(
            getState().customerIdentities.filter((i) =>
              matchRow(getState(), 'customerIdentities', i, where)
            )
          ),
        create: async ({ data }: any) => {
          const row = {
            id: crypto.randomUUID(),
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data
          };
          getState().customerIdentities.push(row);
          return cloneState(row);
        }
      },

      customerSession: {
        create: async ({ data }: any) => {
          const row = { id: crypto.randomUUID(), createdAt: new Date(), revokedAt: null, ...data };
          getState().customerSessions.push(row);
          return cloneState(row);
        },
        findUnique: async ({ where }: any) => {
          const s = getState();
          const sess = s.customerSessions.find((x) =>
            matchRow(s, 'customerSessions', x, where)
          );
          if (!sess) return null;
          const customer = s.customers.find((c) => c.id === sess.customerId)!;
          return { ...cloneState(sess), customer: cloneState(customer) };
        },
        update: async ({ where, data }: any) => {
          const sess = getState().customerSessions.find((x) =>
            matchRow(getState(), 'customerSessions', x, where)
          );
          if (!sess) throw new Error('CustomerSession not found');
          applyUpdateData(sess, data);
          return cloneState(sess);
        }
      },

      yacht: {
        count: async ({ where }: any = {}) =>
          getState().yachts.filter((y) => matchRow(getState(), 'yachts', y, where)).length,
        findFirst: async ({ where }: any) => {
          const s = getState();
          const y = s.yachts.find((x) => matchRow(s, 'yachts', x, where));
          if (!y) return null;
          return {
            ...cloneState(y),
            category: s.yachtCategories.find((c) => c.id === y.categoryId) ?? null,
            images: s.yachtImages.filter((im) => im.yachtId === y.id),
            destinations: s.yachtDestinations
              .filter((yd) => yd.yachtId === y.id)
              .map((yd) => ({
                ...yd,
                destination: s.destinations.find((d) => d.id === yd.destinationId)
              })),
            amenities: []
          };
        },
        findUnique: async ({ where }: any) => client.yacht.findFirst({ where })
      },

      yachtDestination: {
        findFirst: async ({ where }: any) => {
          const s = getState();
          return cloneState(s.yachtDestinations.find((d) => matchRow(s, 'yachtDestinations', d, where)) ?? null);
        }
      },

      destination: {
        findFirst: async ({ where }: any) =>
          cloneState(
            getState().destinations.find((d) => matchRow(getState(), 'destinations', d, where)) ??
              null
          ),
        findMany: async ({ where }: any = {}) =>
          cloneState(
            getState().destinations.filter((d) => matchRow(getState(), 'destinations', d, where))
          )
      },

      pricingRule: {
        findMany: async ({ where }: any = {}) =>
          cloneState(
            getState()
              .pricingRules.filter((r) => matchRow(getState(), 'pricingRules', r, where))
              .sort((a, b) => a.priority - b.priority)
          )
      },

      additionalService: {
        findMany: async ({ where }: any = {}) =>
          cloneState(
            getState()
              .additionalServices.filter((s) =>
                matchRow(getState(), 'additionalServices', s, where)
              )
              .sort((a, b) => a.sortOrder - b.sortOrder)
          )
      },

      availabilityBlock: {
        findMany: async ({ where }: any = {}) =>
          cloneState(
            getState().availabilityBlocks.filter((b) =>
              matchRow(getState(), 'availabilityBlocks', b, where)
            )
          ),
        findFirst: async ({ where }: any = {}) =>
          cloneState(
            getState().availabilityBlocks.find((b) =>
              matchRow(getState(), 'availabilityBlocks', b, where)
            ) ?? null
          )
      },

      maintenancePeriod: {
        findMany: async ({ where }: any = {}) =>
          cloneState(
            getState().maintenancePeriods.filter((m) =>
              matchRow(getState(), 'maintenancePeriods', m, where)
            )
          ),
        findFirst: async ({ where }: any = {}) =>
          cloneState(
            getState().maintenancePeriods.find((m) =>
              matchRow(getState(), 'maintenancePeriods', m, where)
            ) ?? null
          )
      },

      payment: {
        create: async ({ data }: any) => {
          const row = {
            id: data.id ?? crypto.randomUUID(),
            stripeCustomerId: null,
            stripeLatestChargeId: null,
            paymentMethodBrand: null,
            paymentMethodLast4: null,
            amountReceivedCents: 0,
            amountRefundedCents: 0,
            currency: 'USD',
            status: 'PENDING',
            failureCode: null,
            failureMessage: null,
            reconciliationRequired: false,
            reconciliationReason: null,
            receiptSentAt: null,
            paidAt: null,
            cancelledAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data
          };
          getState().payments.push(row);
          return hydratePayment(getState(), row);
        },
        findUnique: async ({ where }: any) => {
          const s = getState();
          const p = s.payments.find((x) => matchRow(s, 'payments', x, where));
          return p ? hydratePayment(s, p) : null;
        },
        findUniqueOrThrow: async ({ where }: any) => {
          const res = await client.payment.findUnique({ where });
          if (!res) throw new Error('Payment not found');
          return res;
        },
        findFirst: async ({ where }: any) => {
          const s = getState();
          const matches = s.payments
            .filter((x) => matchRow(s, 'payments', x, where))
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
          return matches[0] ? hydratePayment(s, matches[0]) : null;
        },
        findMany: async ({ where }: any = {}) => {
          const s = getState();
          return s.payments
            .filter((x) => matchRow(s, 'payments', x, where))
            .map((p) => hydratePayment(s, p));
        },
        update: async ({ where, data }: any) => {
          const s = getState();
          const p = s.payments.find((x) => matchRow(s, 'payments', x, where));
          if (!p) throw new Error('Payment not found');
          applyUpdateData(p, data);
          return hydratePayment(s, p);
        },
        updateMany: async ({ where, data }: any) => {
          const s = getState();
          const matches = s.payments.filter((x) => matchRow(s, 'payments', x, where));
          for (const p of matches) applyUpdateData(p, data);
          return { count: matches.length };
        },
        count: async ({ where }: any = {}) =>
          getState().payments.filter((x) => matchRow(getState(), 'payments', x, where)).length,
        aggregate: async ({ where }: any = {}) => {
          const matches = getState().payments.filter((x) =>
            matchRow(getState(), 'payments', x, where)
          );
          return {
            _count: { id: matches.length },
            _sum: {
              amountReceivedCents: matches.reduce((acc, p) => acc + (p.amountReceivedCents || 0), 0),
              amountRefundedCents: matches.reduce((acc, p) => acc + (p.amountRefundedCents || 0), 0)
            }
          };
        }
      },

      paymentRefund: {
        findUnique: async ({ where }: any) =>
          cloneState(
            getState().paymentRefunds.find((r) =>
              matchRow(getState(), 'paymentRefunds', r, where)
            ) ?? null
          ),
        create: async ({ data }: any) => {
          const row = {
            id: crypto.randomUUID(),
            currency: 'USD',
            status: 'SUCCEEDED',
            reason: null,
            initiatedByAdminId: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data
          };
          getState().paymentRefunds.push(row);
          return cloneState(row);
        },
        upsert: async ({ where, update, create }: any) => {
          const existing = getState().paymentRefunds.find((r) =>
            matchRow(getState(), 'paymentRefunds', r, where)
          );
          if (existing) {
            applyUpdateData(existing, update);
            return cloneState(existing);
          }
          return client.paymentRefund.create({ data: create });
        }
      },

      stripeWebhookEvent: {
        count: async () => getState().stripeWebhookEvents.length,
        findUnique: async ({ where }: any) =>
          cloneState(
            getState().stripeWebhookEvents.find((e) =>
              matchRow(getState(), 'stripeWebhookEvents', e, where)
            ) ?? null
          ),
        create: async ({ data }: any) => {
          const row = {
            id: crypto.randomUUID(),
            livemode: false,
            paymentId: null,
            stripeObjectId: null,
            status: 'PROCESSED',
            errorMessage: null,
            processedAt: null,
            createdAt: new Date(),
            ...data
          };
          getState().stripeWebhookEvents.push(row);
          return cloneState(row);
        },
        update: async ({ where, data }: any) => {
          const ev = getState().stripeWebhookEvents.find((e) =>
            matchRow(getState(), 'stripeWebhookEvents', e, where)
          );
          if (!ev) throw new Error('StripeWebhookEvent not found');
          applyUpdateData(ev, data);
          return cloneState(ev);
        }
      },

      booking: {
        count: async ({ where }: any = {}) =>
          getState().bookings.filter((b) => matchRow(getState(), 'bookings', b, where)).length,
        aggregate: async ({ where }: any = {}) => {
          const matches = getState().bookings.filter((b) =>
            matchRow(getState(), 'bookings', b, where)
          );
          return {
            _sum: {
              totalCents: matches.reduce((acc, b) => acc + (b.totalCents || 0), 0)
            }
          };
        },
        findUnique: async ({ where }: any) => {
          const s = getState();
          const b = s.bookings.find((x) => matchRow(s, 'bookings', x, where));
          return b ? hydrateBooking(s, b) : null;
        },
        findUniqueOrThrow: async ({ where }: any) => {
          const res = await client.booking.findUnique({ where });
          if (!res) throw new Error('Booking not found');
          return res;
        },
        findFirst: async ({ where }: any) => {
          const s = getState();
          const b = s.bookings.find((x) => matchRow(s, 'bookings', x, where));
          return b ? hydrateBooking(s, b) : null;
        },
        findMany: async ({ where, skip = 0, take }: any = {}) => {
          const s = getState();
          let list = s.bookings
            .filter((x) => matchRow(s, 'bookings', x, where))
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
          if (skip) list = list.slice(skip);
          if (take !== undefined) list = list.slice(0, take);
          return list.map((b) => hydrateBooking(s, b));
        },
        create: async ({ data }: any) => {
          if (isInsideTx && failNextBookingCreateInTx) {
            failNextBookingCreateInTx = false;
            throw new Error('Simulated database transaction failure during booking persistence');
          }
          const s = getState();
          const { services, statusHistory, ...scalar } = data;
          const bookingId = scalar.id ?? crypto.randomUUID();
          const row = {
            id: bookingId,
            checkoutGroupId: null,
            cartItemId: null,
            paymentId: null,
            occasion: null,
            specialRequests: null,
            internalNotes: null,
            status: 'ENQUIRY',
            holdExpiresAt: null,
            pricingStatusReason: null,
            baseRateCents: 0,
            extrasCents: 0,
            seasonalAdjustmentCents: 0,
            weekendAdjustmentCents: 0,
            guestSurchargeCents: 0,
            discountCents: 0,
            taxCents: 0,
            totalCents: 0,
            amountPaidCents: 0,
            amountRefundedCents: 0,
            currency: 'USD',
            billingDetails: null,
            termsAcceptedAt: null,
            paymentStatus: 'PENDING',
            paymentProviderRef: null,
            paidAt: null,
            cancelledAt: null,
            idempotencyKey: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...scalar
          };
          s.bookings.push(row);

          if (services?.create) {
            const items = Array.isArray(services.create) ? services.create : [services.create];
            for (const svc of items) {
              s.bookingServices.push({
                id: crypto.randomUUID(),
                bookingId,
                ...svc
              });
            }
          }

          if (statusHistory?.create) {
            const items = Array.isArray(statusHistory.create)
              ? statusHistory.create
              : [statusHistory.create];
            for (const st of items) {
              s.bookingStatusHistory.push({
                id: crypto.randomUUID(),
                bookingId,
                changedByAdminId: null,
                reason: null,
                createdAt: new Date(),
                ...st
              });
            }
          }

          enforceConfirmedBookingExclusion(s);
          return hydrateBooking(s, row);
        },
        update: async ({ where, data }: any) => {
          const s = getState();
          const b = s.bookings.find((x) => matchRow(s, 'bookings', x, where));
          if (!b) throw new Error('Booking not found');
          const { payment, ...fields } = data;
          if (payment?.connect) b.paymentId = payment.connect.id;
          applyUpdateData(b, fields);
          enforceConfirmedBookingExclusion(s);
          return hydrateBooking(s, b);
        },
        updateMany: async ({ where, data }: any) => {
          const s = getState();
          const matches = s.bookings.filter((x) => matchRow(s, 'bookings', x, where));
          for (const b of matches) applyUpdateData(b, data);
          enforceConfirmedBookingExclusion(s);
          return { count: matches.length };
        }
      },

      bookingStatusHistory: {
        create: async ({ data }: any) => {
          const row = {
            id: crypto.randomUUID(),
            changedByAdminId: null,
            reason: null,
            createdAt: new Date(),
            ...data
          };
          getState().bookingStatusHistory.push(row);
          return cloneState(row);
        }
      },

      notification: {
        create: async ({ data }: any) => {
          const row = {
            id: crypto.randomUUID(),
            bookingId: null,
            bodyPreview: null,
            status: 'PENDING',
            providerMessageId: null,
            errorMessage: null,
            attempts: 1,
            sentAt: null,
            createdAt: new Date(),
            ...data
          };
          getState().notifications.push(row);
          return cloneState(row);
        },
        update: async ({ where, data }: any) => {
          const n = getState().notifications.find((x) =>
            matchRow(getState(), 'notifications', x, where)
          );
          if (!n) throw new Error('Notification not found');
          applyUpdateData(n, data);
          return cloneState(n);
        },
        findMany: async ({ where }: any = {}) =>
          cloneState(
            getState().notifications.filter((n) => matchRow(getState(), 'notifications', n, where))
          )
      },

      auditLog: {
        create: async ({ data }: any) => {
          const row = {
            id: crypto.randomUUID(),
            adminUserId: null,
            entityId: null,
            metadata: {},
            ipAddress: null,
            userAgent: null,
            createdAt: new Date(),
            ...data
          };
          getState().auditLogs.push(row);
          return cloneState(row);
        },
        findMany: async ({ take = 50 }: any = {}) => {
          const s = getState();
          return s.auditLogs
            .slice()
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
            .slice(0, take)
            .map((l) => ({
              ...cloneState(l),
              adminUser: s.adminUsers.find((a) => a.id === l.adminUserId) ?? null
            }));
        }
      },

      appSetting: {
        findUnique: async ({ where }: any) => {
          const settings: any[] = ((getState() as any).appSettings ??= []);
          const found = settings.find((r) => r.key === where.key);
          return found ? cloneState(found) : null;
        },
        upsert: async ({ where, update, create }: any) => {
          const settings: any[] = ((getState() as any).appSettings ??= []);
          const found = settings.find((r) => r.key === where.key);
          if (found) {
            Object.assign(found, update, { updatedAt: new Date() });
            return cloneState(found);
          }
          const row = { ...create, updatedAt: new Date() };
          settings.push(row);
          return cloneState(row);
        }
      }
    };

    return client;
  }

  return {
    prisma: buildClientForState(() => state, false) as unknown as PrismaClient,
    getRawState: () => state,
    triggerNextBookingTxFailure: () => {
      failNextBookingCreateInTx = true;
    }
  };
}

/**
 * In-memory Stripe Test Mode Gateway backed by the REAL official `stripe` SDK for cryptographic
 * webhook signature verification (`Stripe.webhooks.constructEvent`).
 */
class TestStripeGateway implements StripeGateway {
  public intents = new Map<string, NormalizedStripePaymentIntent>();
  public refunds = new Map<string, NormalizedStripeRefund>();
  public idempotentIntents = new Map<string, string>();
  public idempotentRefunds = new Map<string, string>();
  public simulateOutage = false;
  public simulateRefundOutage = false;

  constructor(
    private readonly publishableKey: string,
    private readonly webhookSecret: string
  ) {}

  isConfigured(): boolean {
    return true;
  }

  isWebhookConfigured(): boolean {
    return true;
  }

  getPublishableKey(): string {
    return this.publishableKey;
  }

  async createPaymentIntent(
    params: CreatePaymentIntentParams
  ): Promise<NormalizedStripePaymentIntent> {
    if (this.simulateOutage) {
      const { ServiceUnavailableError } = await import('../src/utils/errors.js');
      throw new ServiceUnavailableError('Simulated Stripe API service interruption', 'STRIPE_UNAVAILABLE');
    }

    const existingId = this.idempotentIntents.get(params.idempotencyKey);
    if (existingId && this.intents.has(existingId)) {
      return cloneState(this.intents.get(existingId)!);
    }

    const id = `pi_test_${crypto.randomBytes(8).toString('hex')}`;
    const secret = `${id}_secret_${crypto.randomBytes(12).toString('hex')}`;
    const pi: NormalizedStripePaymentIntent = {
      id,
      status: 'requires_payment_method',
      amount: params.amountCents,
      amountReceived: 0,
      currency: params.currency.toLowerCase(),
      clientSecret: secret,
      latestChargeId: null,
      paymentMethodBrand: null,
      paymentMethodLast4: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      metadata: { ...params.metadata }
    };
    this.intents.set(id, pi);
    this.idempotentIntents.set(params.idempotencyKey, id);
    return cloneState(pi);
  }

  async retrievePaymentIntent(paymentIntentId: string): Promise<NormalizedStripePaymentIntent> {
    const pi = this.intents.get(paymentIntentId);
    if (!pi) throw new Error(`PaymentIntent ${paymentIntentId} not found`);
    return cloneState(pi);
  }

  async cancelPaymentIntent(
    paymentIntentId: string
  ): Promise<NormalizedStripePaymentIntent | null> {
    const pi = this.intents.get(paymentIntentId);
    if (!pi) return null;
    if (pi.status !== 'succeeded') {
      pi.status = 'canceled';
    }
    return cloneState(pi);
  }

  async createRefund(params: CreateRefundParams): Promise<NormalizedStripeRefund> {
    if (this.simulateRefundOutage) {
      const { ServiceUnavailableError } = await import('../src/utils/errors.js');
      throw new ServiceUnavailableError('Simulated Stripe Refund outage', 'STRIPE_REFUND_UNAVAILABLE');
    }

    const existingId = this.idempotentRefunds.get(params.idempotencyKey);
    if (existingId && this.refunds.has(existingId)) {
      return cloneState(this.refunds.get(existingId)!);
    }

    const pi = this.intents.get(params.paymentIntentId);
    if (!pi) throw new Error('PI not found for refund');

    const amount = params.amountCents ?? pi.amountReceived;
    const id = `re_test_${crypto.randomBytes(8).toString('hex')}`;
    const ref: NormalizedStripeRefund = {
      id,
      paymentIntentId: pi.id,
      amount,
      currency: pi.currency,
      status: 'succeeded',
      reason: params.reason ?? null
    };
    this.refunds.set(id, ref);
    this.idempotentRefunds.set(params.idempotencyKey, id);
    return cloneState(ref);
  }

  constructWebhookEvent(rawBody: Buffer, signature: string): Stripe.Event {
    const { BadRequestError } = requireErrorHelper();
    if (!signature) throw new BadRequestError('Missing Stripe-Signature header.');
    try {
      return Stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
    } catch {
      throw new BadRequestError('Invalid Stripe webhook signature.');
    }
  }
}

import { BadRequestError } from '../src/utils/errors.js';
function requireErrorHelper() {
  return { BadRequestError };
}

describe('YachtBeast Booking Page & Stripe Payment Integration — Isolated Verification Suite', () => {
  const webhookSecret = 'whsec_test_dummy_isolated';
  const publishableKey = 'pk_test_dummy_isolated';
  const stripeHelper = new Stripe('sk_test_dummy_isolated');

  let app: FastifyInstance;
  let tempUploadDir: string;
  let harness: ReturnType<typeof createIsolatedTransactionalPrisma>;
  let stripeGateway: TestStripeGateway;

  let clientACookie = '';
  let clientACsrf = '';
  let clientBCookie = '';
  let clientBCsrf = '';
  let superAdminCookie = '';
  let superAdminCsrf = '';
  let operatorCookie = '';
  let operatorCsrf = '';

  let chefServiceId = '';
  let jetSkiServiceId = '';

  let resendMode: 'OK' | 'TRANSIENT_ONCE' | 'ALWAYS_FAIL' = 'OK';
  let transientTriggered = false;
  const capturedEmails: Array<{ to: string[]; subject: string; text: string; html?: string }> = [];

  function signWebhookPayload(eventPayload: Record<string, unknown>): {
    rawPayload: string;
    signature: string;
  } {
    const rawPayload = JSON.stringify(eventPayload);
    const signature = stripeHelper.webhooks.generateTestHeaderString({
      payload: rawPayload,
      secret: webhookSecret
    });
    return { rawPayload, signature };
  }

  async function issueVerifiedClientSession(params: {
    email: string;
    fullName: string;
    phone: string;
    provider?: 'EMAIL' | 'GOOGLE';
  }): Promise<{ cookie: string; csrfToken: string; customerId: string }> {
    const s = harness.getRawState();
    const customerId = crypto.randomUUID();
    const rawToken = crypto.randomBytes(32).toString('hex');
    const csrfToken = crypto.randomBytes(24).toString('hex');
    const now = new Date();

    s.customers.push({
      id: customerId,
      fullName: params.fullName,
      username: null,
      email: params.email.toLowerCase(),
      phone: params.phone,
      passwordHash: params.provider === 'GOOGLE' ? null : await hashPassword('CharterPass!2026'),
      emailVerified: true,
      emailVerifiedAt: now,
      isPrivateRelayEmail: false,
      accountStatus: 'ACTIVE',
      adminNotes: null,
      lastLoginAt: now,
      createdAt: now,
      updatedAt: now
    });

    s.customerIdentities.push({
      id: crypto.randomUUID(),
      customerId,
      provider: params.provider ?? 'EMAIL',
      providerSubject: params.email.toLowerCase(),
      providerEmail: params.email.toLowerCase(),
      emailVerified: true,
      createdAt: now,
      updatedAt: now
    });

    s.customerSessions.push({
      id: crypto.randomUUID(),
      customerId,
      tokenHash: sha256Hex(rawToken),
      csrfToken,
      ipAddress: '198.51.100.10',
      userAgent: 'Vitest',
      expiresAt: new Date(now.getTime() + 12 * 3600 * 1000),
      revokedAt: null,
      createdAt: now
    });

    return { cookie: rawToken, csrfToken, customerId };
  }

  beforeAll(async () => {
    tempUploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yb-stripe-test-'));
    harness = createIsolatedTransactionalPrisma();
    stripeGateway = new TestStripeGateway(publishableKey, webhookSecret);

    const s = harness.getRawState();
    const now = new Date();

    // Seed RBAC Roles & Permissions (including payments:refund on SUPER_ADMIN/MANAGER only)
    const permCodes = [
      'bookings:read',
      'bookings:manage',
      'payments:refund',
      'customers:read',
      'customers:write',
      'yachts:read',
      'availability:read',
      'pricing:read',
      'audit:read',
      'users:manage'
    ];
    for (const code of permCodes) {
      s.permissions.push({ id: crypto.randomUUID(), code, description: code });
    }

    const superRoleId = crypto.randomUUID();
    const operatorRoleId = crypto.randomUUID();
    s.roles.push(
      { id: superRoleId, name: 'SUPER_ADMIN', description: 'Super Admin', createdAt: now, updatedAt: now },
      { id: operatorRoleId, name: 'OPERATOR', description: 'Operator', createdAt: now, updatedAt: now }
    );

    for (const p of s.permissions) {
      s.rolePermissions.push({ roleId: superRoleId, permissionId: p.id });
      if (p.code !== 'payments:refund' && p.code !== 'users:manage' && p.code !== 'audit:read') {
        s.rolePermissions.push({ roleId: operatorRoleId, permissionId: p.id });
      }
    }

    // Seed Admin & Operator Accounts + Sessions
    const superAdminId = crypto.randomUUID();
    const operatorId = crypto.randomUUID();
    s.adminUsers.push(
      {
        id: superAdminId,
        email: 'admin@test.yatchbeast.store',
        username: 'admin_test',
        fullName: 'Captain Admin',
        passwordHash: await hashPassword('AdminStrong!2026'),
        roleId: superRoleId,
        isActive: true,
        lastLoginAt: now,
        createdAt: now,
        updatedAt: now
      },
      {
        id: operatorId,
        email: 'operator@test.yatchbeast.store',
        username: 'operator_test',
        fullName: 'Dock Operator',
        passwordHash: await hashPassword('OperatorStrong!2026'),
        roleId: operatorRoleId,
        isActive: true,
        lastLoginAt: now,
        createdAt: now,
        updatedAt: now
      }
    );

    superAdminCookie = crypto.randomBytes(32).toString('hex');
    superAdminCsrf = crypto.randomBytes(24).toString('hex');
    s.adminSessions.push({
      id: crypto.randomUUID(),
      adminUserId: superAdminId,
      tokenHash: sha256Hex(superAdminCookie),
      csrfToken: superAdminCsrf,
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest',
      expiresAt: new Date(now.getTime() + 12 * 3600 * 1000),
      revokedAt: null,
      createdAt: now
    });

    operatorCookie = crypto.randomBytes(32).toString('hex');
    operatorCsrf = crypto.randomBytes(24).toString('hex');
    s.adminSessions.push({
      id: crypto.randomUUID(),
      adminUserId: operatorId,
      tokenHash: sha256Hex(operatorCookie),
      csrfToken: operatorCsrf,
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest',
      expiresAt: new Date(now.getTime() + 12 * 3600 * 1000),
      revokedAt: null,
      createdAt: now
    });

    // Seed Destinations
    const miamiId = crypto.randomUUID();
    const ftlId = crypto.randomUUID();
    s.destinations.push(
      {
        id: miamiId,
        slug: 'miami',
        name: 'Miami, FL',
        displayName: 'Miami • Biscayne Bay',
        waterfrontFocus: 'Biscayne Bay',
        description: 'Miami charter waters',
        isActive: true,
        sortOrder: 1,
        createdAt: now,
        updatedAt: now
      },
      {
        id: ftlId,
        slug: 'fort-lauderdale',
        name: 'Fort Lauderdale, FL',
        displayName: 'Fort Lauderdale • Las Olas',
        waterfrontFocus: 'Las Olas',
        description: 'Fort Lauderdale charter waters',
        isActive: true,
        sortOrder: 2,
        createdAt: now,
        updatedAt: now
      }
    );

    // Seed Yachts matching workbook rates
    const motorCatId = crypto.randomUUID();
    s.yachtCategories.push({
      id: motorCatId,
      slug: 'motor-yachts',
      name: 'Motor Yachts',
      sortOrder: 1,
      createdAt: now,
      updatedAt: now
    });

    const fly53Id = crypto.randomUUID();
    const azimutS7Id = crypto.randomUUID();
    const lagoon60Id = crypto.randomUUID();

    s.yachts.push(
      {
        id: fly53Id,
        slug: 'azimut-fly-53',
        name: 'Azimut Fly 53',
        categoryId: motorCatId,
        description: 'Italian flybridge luxury motor yacht.',
        berthNotes: '6 berths in 3 cabins.',
        baseBerths: 6,
        maxBerths: 6,
        maxDayGuests: null,
        dayHireEst: 4600,
        overnightHireEst: 5400,
        published3DayBase: null,
        minCharterDays: 3,
        lengthFt: 55,
        builder: 'Azimut',
        cabins: 3,
        crewCount: 2,
        features: ['Flybridge'],
        isFeatured: true,
        isVisible: true,
        isArchived: false,
        sortOrder: 1,
        createdAt: now,
        updatedAt: now
      },
      {
        id: azimutS7Id,
        slug: 'azimut-s7',
        name: 'Azimut S7',
        categoryId: motorCatId,
        description: 'Sport yacht flagship.',
        berthNotes: '8 berths in 4 cabins.',
        baseBerths: 8,
        maxBerths: 8,
        maxDayGuests: null,
        dayHireEst: 7500,
        overnightHireEst: 8500,
        published3DayBase: 24000,
        minCharterDays: 3,
        lengthFt: 71,
        builder: 'Azimut',
        cabins: 4,
        crewCount: 3,
        features: ['Sportbridge'],
        isFeatured: true,
        isVisible: true,
        isArchived: false,
        sortOrder: 2,
        createdAt: now,
        updatedAt: now
      },
      {
        id: lagoon60Id,
        slug: 'lagoon-60',
        name: 'Lagoon 60',
        categoryId: motorCatId,
        description: 'Sailing catamaran.',
        berthNotes: '8 berths.',
        baseBerths: 8,
        maxBerths: 10,
        maxDayGuests: null,
        dayHireEst: 5200,
        overnightHireEst: 6000,
        published3DayBase: null,
        minCharterDays: 3,
        lengthFt: 60,
        builder: 'Lagoon',
        cabins: 4,
        crewCount: 2,
        features: ['Catamaran'],
        isFeatured: true,
        isVisible: true,
        isArchived: false,
        sortOrder: 3,
        createdAt: now,
        updatedAt: now
      }
    );

    s.yachtImages.push(
      { id: crypto.randomUUID(), yachtId: fly53Id, url: '/catalog/azimut-fly-53/1.webp', sortOrder: 0, isPrimary: true, createdAt: now },
      { id: crypto.randomUUID(), yachtId: azimutS7Id, url: '/catalog/azimut-s7/1.webp', sortOrder: 0, isPrimary: true, createdAt: now },
      { id: crypto.randomUUID(), yachtId: lagoon60Id, url: '/catalog/lagoon-60/1.webp', sortOrder: 0, isPrimary: true, createdAt: now }
    );

    s.yachtDestinations.push(
      { yachtId: fly53Id, destinationId: miamiId, marinaName: 'Miami Beach Marina', isHomePort: true },
      { yachtId: azimutS7Id, destinationId: ftlId, marinaName: 'Pier Sixty-Six Marina', isHomePort: true },
      { yachtId: lagoon60Id, destinationId: miamiId, marinaName: 'Dinner Key Marina', isHomePort: true }
    );

    // Seed Additional Services & Authorized Discount Rule
    chefServiceId = crypto.randomUUID();
    jetSkiServiceId = crypto.randomUUID();
    s.additionalServices.push(
      {
        id: chefServiceId,
        slug: 'private-chef',
        name: 'Private Executive Chef',
        description: 'Bespoke gourmet dining per charter day',
        priceCents: 95000, // $950 / day
        pricingUnit: 'PER_DAY',
        isActive: true,
        sortOrder: 1,
        createdAt: now,
        updatedAt: now
      },
      {
        id: jetSkiServiceId,
        slug: 'seabob-tender-pack',
        name: 'Seabob & Water Toy Package',
        description: 'Flat charter water sports bundle',
        priceCents: 120000, // $1,200 flat
        pricingUnit: 'FLAT',
        isActive: true,
        sortOrder: 2,
        createdAt: now,
        updatedAt: now
      }
    );

    s.pricingRules.push({
      id: crypto.randomUUID(),
      name: 'VIP10',
      ruleType: 'CUSTOM_DISCOUNT',
      yachtId: null,
      startDate: null,
      endDate: null,
      daysOfWeek: [],
      minDays: 3,
      maxDays: null,
      minGuests: null,
      percentageDelta: -10,
      flatDeltaCents: null,
      priority: 10,
      isActive: true,
      notes: '10% VIP Charter Privileges Discount',
      createdAt: now,
      updatedAt: now
    });

    // Issue verified sessions for Client A (Google OAuth — no password) and Client B (Email+OTP)
    const sessionA = await issueVerifiedClientSession({
      email: 'sophia.guest@example.com',
      fullName: 'Sophia Laurent',
      phone: '+1 (305) 555-0144',
      provider: 'GOOGLE'
    });
    clientACookie = sessionA.cookie;
    clientACsrf = sessionA.csrfToken;

    const sessionB = await issueVerifiedClientSession({
      email: 'marcus.guest@example.com',
      fullName: 'Marcus Vance',
      phone: '+1 (954) 555-0188',
      provider: 'EMAIL'
    });
    clientBCookie = sessionB.cookie;
    clientBCsrf = sessionB.csrfToken;

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url === 'https://api.resend.com/emails') {
        if (resendMode === 'ALWAYS_FAIL') {
          return {
            ok: false,
            status: 503,
            json: async () => ({ error: 'resend_down' }),
            text: async () => 'Service temporarily unavailable'
          };
        }
        if (resendMode === 'TRANSIENT_ONCE' && !transientTriggered) {
          transientTriggered = true;
          return {
            ok: false,
            status: 502,
            json: async () => ({ error: 'bad_gateway' }),
            text: async () => 'Upstream gateway timeout'
          };
        }
        const body = JSON.parse(String(init?.body ?? '{}'));
        capturedEmails.push({
          to: body.to,
          subject: body.subject,
          text: body.text,
          html: body.html
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: `resend_${capturedEmails.length}` }),
          text: async () => JSON.stringify({ id: `resend_${capturedEmails.length}` })
        };
      }
      throw new Error(`Unexpected external fetch: ${url}`);
    };

    const env = loadEnv({
      NODE_ENV: 'test',
      PORT: '3000',
      HOST: '127.0.0.1',
      APP_ORIGIN: 'https://yatchbeast.store',
      CORS_ORIGINS: 'https://yatchbeast.store',
      DATABASE_URL: 'postgresql://isolated:isolated@127.0.0.1:5432/db_yatchbeast_test',
      SESSION_SECRET: 'isolated_test_session_secret_at_least_32_chars_long_999',
      COOKIE_SECURE: 'false',
      UPLOAD_DIR: tempUploadDir,
      RESEND_API_KEY: 're_test_isolated_mock',
      ADMIN_ALERT_EMAIL: 'concierge@yatchbeast.store',
      STRIPE_PUBLISHABLE_KEY: publishableKey,
      STRIPE_SECRET_KEY: 'sk_test_isolated_mock_not_live',
      STRIPE_WEBHOOK_SECRET: webhookSecret,
      STRIPE_CURRENCY: 'usd',
      CHECKOUT_HOLD_MINUTES: '15'
    });

    app = await buildApp({
      env,
      prisma: harness.prisma,
      stripeGateway,
      fetchImpl: mockFetch
    });
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (tempUploadDir) await fs.rm(tempUploadDir, { recursive: true, force: true });
  });

  it('1. Rejects unauthenticated, missing-CSRF, raw card numbers/CVVs, empty carts, <3-day durations, and price tampering', async () => {
    const start = futureDateStr(15);
    const end3 = futureDateStr(18);
    const end2 = futureDateStr(17);

    // Unauthenticated preview -> 401
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/preview',
      payload: {
        items: [{ yacht: 'azimut-fly-53', destination: 'Miami, FL', startDate: start, endDate: end3, adults: 4, children: 0, charterStyle: 'DAY' }]
      }
    });
    expect(unauth.statusCode).toBe(401);

    // Missing CSRF -> 403
    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/preview',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      payload: {
        items: [{ yacht: 'azimut-fly-53', destination: 'Miami, FL', startDate: start, endDate: end3, adults: 4, children: 0, charterStyle: 'DAY' }]
      }
    });
    expect(noCsrf.statusCode).toBe(403);

    // Raw card number / CVV submitted to server -> strictly rejected (400)
    const rawCard = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/preview',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        cardNumber: '4242424242424242',
        cvc: '123',
        items: [{ yacht: 'azimut-fly-53', destination: 'Miami, FL', startDate: start, endDate: end3, adults: 4, children: 0, charterStyle: 'DAY' }]
      }
    });
    expect(rawCard.statusCode).toBe(400);
    expect(rawCard.json().error.message).toContain('Sensitive payment card credentials');

    // Browser-supplied price manipulation field (`totalCents: 100`) -> rejected by .strict() schema (400)
    const tamperedPrice = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/preview',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        totalCents: 100,
        items: [{ yacht: 'azimut-fly-53', destination: 'Miami, FL', startDate: start, endDate: end3, adults: 4, children: 0, charterStyle: 'DAY' }]
      }
    });
    expect(tamperedPrice.statusCode).toBe(400);

    // Below 3-day minimum duration -> rejected (400)
    const twoDays = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/preview',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        items: [{ yacht: 'azimut-fly-53', destination: 'Miami, FL', startDate: start, endDate: end2, adults: 4, children: 0, charterStyle: 'DAY' }]
      }
    });
    expect(twoDays.statusCode).toBe(400);
    expect(twoDays.json().error.message).toContain('Minimum charter duration');

    // Invalid promo code -> rejected (400)
    const badPromo = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/preview',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        discountCode: 'FAKE99',
        items: [{ yacht: 'azimut-fly-53', destination: 'Miami, FL', startDate: start, endDate: end3, adults: 4, children: 0, charterStyle: 'DAY' }]
      }
    });
    expect(badPromo.statusCode).toBe(400);
    expect(badPromo.json().error.message).toContain('FAKE99');
  });

  it('2. Successful card payment end-to-end: authoritative pricing, duplicate-submission idempotency, signed webhook, email retry & confirmation', async () => {
    const start = futureDateStr(20);
    const end = futureDateStr(23); // 3 days on Azimut Fly 53 ($4,600/day * 3 = $13,800) + Chef ($950/day * 3 = $2,850) - VIP10 (10% of base = $1,380) = $15,270.00 (1,527,000 cents)

    const previewRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/preview',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        items: [
          {
            cartItemId: 'trip_fly53_1',
            yacht: 'azimut-fly-53',
            destination: 'Miami, FL',
            startDate: start,
            endDate: end,
            departureTime: '09:00',
            returnTime: '17:00',
            adults: 4,
            children: 1,
            charterStyle: 'DAY'
          }
        ],
        serviceIds: [chefServiceId],
        discountCode: 'VIP10'
      }
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json().data;
    expect(preview.checkoutEligible).toBe(true);
    expect(preview.totals.baseRateCents).toBe(1_380_000);
    expect(preview.totals.extrasCents).toBe(285_000);
    expect(preview.totals.discountCents).toBe(138_000);
    expect(preview.totals.totalCents).toBe(1_527_000);

    const sessionPayload = {
      firstName: 'Sophia',
      lastName: 'Laurent',
      email: 'sophia.guest@example.com',
      phone: '+1 (305) 555-0144',
      billingDetails: {
        firstName: 'Sophia',
        lastName: 'Laurent',
        country: 'US',
        postalCode: '33139',
        city: 'Miami Beach',
        state: 'FL'
      },
      items: [
        {
          cartItemId: 'trip_fly53_1',
          yacht: 'azimut-fly-53',
          destination: 'Miami, FL',
          startDate: start,
          endDate: end,
          departureTime: '09:00',
          returnTime: '17:00',
          adults: 4,
          children: 1,
          charterStyle: 'DAY'
        }
      ],
      serviceIds: [chefServiceId],
      discountCode: 'VIP10',
      occasion: 'Celebration / Birthday',
      specialRequests: 'Champagne welcome on flybridge',
      termsAccepted: true
    };

    const sess1 = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: sessionPayload
    });
    expect(sess1.statusCode).toBe(201);
    const checkout1 = sess1.json().data;
    expect(checkout1.amountCents).toBe(1_527_000);
    expect(checkout1.bookings).toHaveLength(1);
    expect(checkout1.bookings[0].status).toBe('PENDING');

    // Duplicate submission (e.g. double-click or browser refresh) MUST reuse the exact same checkout & PaymentIntent!
    const sess2 = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: sessionPayload
    });
    expect(sess2.statusCode).toBe(201);
    const checkout2 = sess2.json().data;
    expect(checkout2.checkoutId).toBe(checkout1.checkoutId);
    expect(checkout2.clientSecret).toBe(checkout1.clientSecret);
    expect(checkout2.bookings[0].id).toBe(checkout1.bookings[0].id);

    // While Client A holds Azimut Fly 53, Client B attempting overlapping dates gets 409 CONFLICT!
    const conflictB = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientBCookie },
      headers: { 'x-csrf-token': clientBCsrf },
      payload: {
        firstName: 'Marcus',
        lastName: 'Vance',
        email: 'marcus.guest@example.com',
        phone: '+1 (954) 555-0188',
        billingDetails: { firstName: 'Marcus', lastName: 'Vance', country: 'US', postalCode: '33312' },
        items: [
          {
            cartItemId: 'trip_b_conflict',
            yacht: 'azimut-fly-53',
            destination: 'Miami, FL',
            startDate: start,
            endDate: end,
            adults: 2,
            children: 0,
            charterStyle: 'DAY'
          }
        ],
        termsAccepted: true
      }
    });
    expect(conflictB.statusCode).toBe(409);

    // Simulate transient email gateway error once -> NotificationService retries automatically and succeeds!
    resendMode = 'TRANSIENT_ONCE';
    transientTriggered = false;

    const piId = checkout1.clientSecret.split('_secret_')[0];
    const piObj = stripeGateway.intents.get(piId)!;
    piObj.status = 'succeeded';
    piObj.amountReceived = 1_527_000;
    piObj.latestChargeId = 'ch_test_fly53_1';
    piObj.paymentMethodBrand = 'visa';
    piObj.paymentMethodLast4 = '4242';

    const { rawPayload, signature } = signWebhookPayload({
      id: 'evt_test_fly53_succeeded_1',
      object: 'event',
      type: 'payment_intent.succeeded',
      livemode: false,
      data: {
        object: {
          id: piId,
          object: 'payment_intent',
          status: 'succeeded',
          amount: 1_527_000,
          amount_received: 1_527_000,
          currency: 'usd',
          latest_charge: {
            id: 'ch_test_fly53_1',
            payment_method_details: { card: { brand: 'visa', last4: '4242' } }
          },
          metadata: piObj.metadata
        }
      }
    });

    const whRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/stripe',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signature
      },
      payload: rawPayload
    });
    expect(whRes.statusCode).toBe(200);
    expect(whRes.json().data.status).toBe('PROCESSED');
    resendMode = 'OK';

    const emailCountAfterFirstWebhook = capturedEmails.length;
    expect(emailCountAfterFirstWebhook).toBe(3); // BOOKING_CONFIRMED + PAYMENT_RECEIPT + ADMIN_ALERT

    // Duplicate webhook delivery of exact same event ID -> idempotent no-op, ZERO duplicate emails!
    const dupWhRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/stripe',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signature
      },
      payload: rawPayload
    });
    expect(dupWhRes.statusCode).toBe(200);
    expect(dupWhRes.json().data.duplicate).toBe(true);
    expect(capturedEmails.length).toBe(emailCountAfterFirstWebhook);

    // Out-of-order stale `payment_intent.processing` event arriving AFTER `succeeded` -> MUST NOT downgrade!
    const outOfOrder = signWebhookPayload({
      id: 'evt_test_fly53_stale_processing',
      object: 'event',
      type: 'payment_intent.processing',
      livemode: false,
      data: {
        object: {
          id: piId,
          object: 'payment_intent',
          status: 'processing',
          amount: 1_527_000,
          amount_received: 0,
          currency: 'usd'
        }
      }
    });
    const oooRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/stripe',
      headers: { 'content-type': 'application/json', 'stripe-signature': outOfOrder.signature },
      payload: outOfOrder.rawPayload
    });
    expect(oooRes.statusCode).toBe(200);

    // Confirmation endpoint returns verified CONFIRMED + SUCCEEDED + clearCartItemIds=['trip_fly53_1']
    const confRes = await app.inject({
      method: 'GET',
      url: `/api/v1/checkout/confirmation/${checkout1.checkoutReference}`,
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie }
    });
    expect(confRes.statusCode).toBe(200);
    const confData = confRes.json().data;
    expect(confData.payment.status).toBe('SUCCEEDED');
    expect(confData.payment.amountReceivedCents).toBe(1_527_000);
    expect(confData.bookings[0].status).toBe('CONFIRMED');
    expect(confData.clearCartItemIds).toEqual(['trip_fly53_1']);

    // Unauthorized access check: Client B trying to read Client A's confirmation -> 403 Forbidden!
    const unauthConf = await app.inject({
      method: 'GET',
      url: `/api/v1/checkout/confirmation/${checkout1.checkoutReference}`,
      cookies: { [CLIENT_COOKIE_NAME]: clientBCookie }
    });
    expect(unauthConf.statusCode).toBe(403);
  });

  it('3. Rejects invalid or missing Stripe webhook signatures and tampered webhook payloads', async () => {
    const missingSig = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/stripe',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ id: 'evt_forged_1', type: 'payment_intent.succeeded' })
    });
    expect(missingSig.statusCode).toBe(400);

    const wrongSecretHelper = new Stripe('sk_test_wrong');
    const badHeader = wrongSecretHelper.webhooks.generateTestHeaderString({
      payload: '{"id":"evt_forged_2","type":"payment_intent.succeeded"}',
      secret: 'whsec_completely_wrong_secret'
    });

    const forgedSig = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/stripe',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': badHeader
      },
      payload: '{"id":"evt_forged_2","type":"payment_intent.succeeded"}'
    });
    expect(forgedSig.statusCode).toBe(400);
    expect(forgedSig.json().error.message).toContain('Invalid Stripe webhook signature');
  });

  it('4. Handles declined card, 3D Secure (requires_action), and successful retry on the SAME booking without duplicate charges', async () => {
    const start = futureDateStr(30);
    const end = futureDateStr(33); // Azimut S7 3-day overnight published base = $24,000 (2,400,000 cents)

    const payload = {
      firstName: 'Marcus',
      lastName: 'Vance',
      email: 'marcus.guest@example.com',
      phone: '+1 (954) 555-0188',
      billingDetails: { firstName: 'Marcus', lastName: 'Vance', country: 'US', postalCode: '33316' },
      items: [
        {
          cartItemId: 'trip_s7_retry',
          yacht: 'azimut-s7',
          destination: 'Fort Lauderdale, FL',
          startDate: start,
          endDate: end,
          adults: 6,
          children: 0,
          charterStyle: 'OVERNIGHT'
        }
      ],
      termsAccepted: true
    };

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientBCookie },
      headers: { 'x-csrf-token': clientBCsrf },
      payload
    });
    expect(sessRes.statusCode).toBe(201);
    const sess = sessRes.json().data;
    expect(sess.amountCents).toBe(2_400_000);
    const piId = sess.clientSecret.split('_secret_')[0];
    const bookingId = sess.bookings[0].id;

    // 1. Card declined (`insufficient_funds`) via webhook
    const pi = stripeGateway.intents.get(piId)!;
    pi.status = 'requires_payment_method';
    pi.lastErrorCode = 'insufficient_funds';
    pi.lastErrorMessage = 'Your card has insufficient funds.';

    const failWh = signWebhookPayload({
      id: 'evt_test_s7_declined_1',
      object: 'event',
      type: 'payment_intent.payment_failed',
      livemode: false,
      data: {
        object: {
          id: piId,
          object: 'payment_intent',
          status: 'requires_payment_method',
          amount: 2_400_000,
          amount_received: 0,
          currency: 'usd',
          last_payment_error: {
            code: 'insufficient_funds',
            message: 'Your card has insufficient funds.'
          }
        }
      }
    });
    const failRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/stripe',
      headers: { 'content-type': 'application/json', 'stripe-signature': failWh.signature },
      payload: failWh.rawPayload
    });
    expect(failRes.statusCode).toBe(200);

    // Confirmation endpoint reports FAILED and does NOT clear cart!
    const checkFailed = await app.inject({
      method: 'GET',
      url: `/api/v1/checkout/confirmation/${sess.checkoutReference}`,
      cookies: { [CLIENT_COOKIE_NAME]: clientBCookie }
    });
    expect(checkFailed.json().data.payment.status).toBe('FAILED');
    expect(checkFailed.json().data.bookings[0].status).toBe('PENDING');
    expect(checkFailed.json().data.clearCartItemIds).toEqual([]);

    // 2. Customer retries with a 3D Secure card -> reuses SAME booking & PaymentIntent!
    const retrySess = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientBCookie },
      headers: { 'x-csrf-token': clientBCsrf },
      payload
    });
    expect(retrySess.statusCode).toBe(201);
    expect(retrySess.json().data.checkoutId).toBe(sess.checkoutId);
    expect(retrySess.json().data.bookings[0].id).toBe(bookingId);

    // 3DS challenge (`requires_action`) -> never prematurely marks CONFIRMED!
    pi.status = 'requires_action';
    pi.lastErrorCode = null;
    pi.lastErrorMessage = null;

    const verify3ds = await app.inject({
      method: 'POST',
      url: `/api/v1/checkout/session/${sess.checkoutId}/verify`,
      cookies: { [CLIENT_COOKIE_NAME]: clientBCookie },
      headers: { 'x-csrf-token': clientBCsrf },
      payload: { cartFingerprint: sess.cartFingerprint }
    });
    expect(verify3ds.statusCode).toBe(200);
    expect(verify3ds.json().data.paymentStatus).toBe('REQUIRES_ACTION');
    expect(verify3ds.json().data.confirmed).toBe(false);

    // 3DS authentication completes -> `succeeded` -> verified & confirmed!
    pi.status = 'succeeded';
    pi.amountReceived = 2_400_000;
    pi.paymentMethodBrand = 'mastercard';
    pi.paymentMethodLast4 = '4444';

    const verifyDone = await app.inject({
      method: 'POST',
      url: `/api/v1/checkout/session/${sess.checkoutId}/verify`,
      cookies: { [CLIENT_COOKIE_NAME]: clientBCookie },
      headers: { 'x-csrf-token': clientBCsrf },
      payload: { cartFingerprint: sess.cartFingerprint }
    });
    expect(verifyDone.statusCode).toBe(200);
    expect(verifyDone.json().data.confirmed).toBe(true);
    expect(verifyDone.json().data.paymentStatus).toBe('SUCCEEDED');
    expect(verifyDone.json().data.clearCartItemIds).toEqual(['trip_s7_retry']);
  });

  it('5. Invalidates outdated checkout when cart is modified before payment and handles explicit cancellation', async () => {
    const start = futureDateStr(40);
    const end3 = futureDateStr(43);
    const end4 = futureDateStr(44); // Modified to 4 days!

    const baseCheckout = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        firstName: 'Sophia',
        lastName: 'Laurent',
        email: 'sophia.guest@example.com',
        phone: '+1 (305) 555-0144',
        billingDetails: { firstName: 'Sophia', lastName: 'Laurent', country: 'US', postalCode: '33139' },
        items: [
          {
            cartItemId: 'trip_lagoon_mod',
            yacht: 'lagoon-60',
            destination: 'Miami, FL',
            startDate: start,
            endDate: end3,
            adults: 4,
            children: 0,
            charterStyle: 'DAY'
          }
        ],
        termsAccepted: true
      }
    });
    expect(baseCheckout.statusCode).toBe(201);
    const oldSession = baseCheckout.json().data;
    const oldPiId = oldSession.clientSecret.split('_secret_')[0];
    expect(oldSession.amountCents).toBe(1_560_000); // $5,200 * 3

    // Customer modifies cart duration to 4 days + adds Seabob package -> supersedes old hold & PaymentIntent!
    const modifiedCheckout = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        firstName: 'Sophia',
        lastName: 'Laurent',
        email: 'sophia.guest@example.com',
        phone: '+1 (305) 555-0144',
        billingDetails: { firstName: 'Sophia', lastName: 'Laurent', country: 'US', postalCode: '33139' },
        items: [
          {
            cartItemId: 'trip_lagoon_mod',
            yacht: 'lagoon-60',
            destination: 'Miami, FL',
            startDate: start,
            endDate: end4,
            adults: 4,
            children: 0,
            charterStyle: 'DAY'
          }
        ],
        serviceIds: [jetSkiServiceId],
        termsAccepted: true
      }
    });
    expect(modifiedCheckout.statusCode).toBe(201);
    const newSession = modifiedCheckout.json().data;
    expect(newSession.checkoutId).not.toBe(oldSession.checkoutId);
    expect(newSession.amountCents).toBe(2_200_000); // ($5,200 * 4) + $1,200 = $22,000
    expect(stripeGateway.intents.get(oldPiId)?.status).toBe('canceled');

    // Attempting to verify with stale cartFingerprint -> 409 Conflict!
    const staleVerify = await app.inject({
      method: 'POST',
      url: `/api/v1/checkout/session/${newSession.checkoutId}/verify`,
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: { cartFingerprint: oldSession.cartFingerprint }
    });
    expect(staleVerify.statusCode).toBe(409);

    // Explicit cancellation releases yacht hold immediately so Client B can book those exact dates!
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/v1/checkout/session/${newSession.checkoutId}/cancel`,
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {}
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().data.cancelled).toBe(true);

    const availAfterCancel = await app.inject({
      method: 'GET',
      url: `/api/v1/availability?yacht=lagoon-60&startDate=${start}&endDate=${end4}`
    });
    expect(availAfterCancel.json().data.available).toBe(true);
  });

  it('6. Blocks incorrect payment amount/currency, handles DB transaction rollback cleanly, and auto-refunds post-expiry conflict', async () => {
    const start = futureDateStr(50);
    const end = futureDateStr(53);

    // 1. Simulated DB transaction failure -> ZERO orphaned bookings/payments & Stripe PI cancelled!
    const countBeforeTxFail = harness.getRawState().bookings.length;
    const paymentsBeforeTxFail = harness.getRawState().payments.length;
    harness.triggerNextBookingTxFailure();

    const failedTxRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        firstName: 'Sophia',
        lastName: 'Laurent',
        email: 'sophia.guest@example.com',
        phone: '+1 (305) 555-0144',
        billingDetails: { firstName: 'Sophia', lastName: 'Laurent', country: 'US', postalCode: '33139' },
        items: [
          {
            cartItemId: 'trip_tx_fail',
            yacht: 'lagoon-60',
            destination: 'Miami, FL',
            startDate: start,
            endDate: end,
            adults: 4,
            children: 0,
            charterStyle: 'DAY'
          }
        ],
        termsAccepted: true
      }
    });
    expect(failedTxRes.statusCode).toBe(500);
    expect(harness.getRawState().bookings.length).toBe(countBeforeTxFail);
    expect(harness.getRawState().payments.length).toBe(paymentsBeforeTxFail);

    // 2. Incorrect payment amount -> blocked & flagged for reconciliation, booking NOT confirmed!
    const amtSessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        firstName: 'Sophia',
        lastName: 'Laurent',
        email: 'sophia.guest@example.com',
        phone: '+1 (305) 555-0144',
        billingDetails: { firstName: 'Sophia', lastName: 'Laurent', country: 'US', postalCode: '33139' },
        items: [
          {
            cartItemId: 'trip_amt_mismatch',
            yacht: 'lagoon-60',
            destination: 'Miami, FL',
            startDate: start,
            endDate: end,
            adults: 4,
            children: 0,
            charterStyle: 'DAY'
          }
        ],
        termsAccepted: true
      }
    });
    expect(amtSessRes.statusCode).toBe(201);
    const amtSess = amtSessRes.json().data;
    const amtPiId = amtSess.clientSecret.split('_secret_')[0];
    const amtPi = stripeGateway.intents.get(amtPiId)!;
    amtPi.status = 'succeeded';
    amtPi.amountReceived = 50_000; // Tampered / partial capture ($500 instead of $15,600!)

    const mismatchVerify = await app.inject({
      method: 'POST',
      url: `/api/v1/checkout/session/${amtSess.checkoutId}/verify`,
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {}
    });
    expect(mismatchVerify.statusCode).toBe(400);
    const mismatchPayRow = harness.getRawState().payments.find((p) => p.id === amtSess.checkoutId)!;
    expect(mismatchPayRow.reconciliationRequired).toBe(true);
    const mismatchBkRow = harness.getRawState().bookings.find((b) => b.paymentId === amtSess.checkoutId)!;
    expect(mismatchBkRow.status).toBe('PENDING'); // Never confirmed!
    // Clean up mismatched hold
    mismatchBkRow.status = 'CANCELLED';
    mismatchPayRow.status = 'CANCELLED';

    // 3. Post-expiry late payment when yacht was booked by another customer -> Automatic Full Refund!
    const startLate = futureDateStr(60);
    const endLate = futureDateStr(63);

    const holdARes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        firstName: 'Sophia',
        lastName: 'Laurent',
        email: 'sophia.guest@example.com',
        phone: '+1 (305) 555-0144',
        billingDetails: { firstName: 'Sophia', lastName: 'Laurent', country: 'US', postalCode: '33139' },
        items: [
          {
            cartItemId: 'trip_late_a',
            yacht: 'lagoon-60',
            destination: 'Miami, FL',
            startDate: startLate,
            endDate: endLate,
            adults: 4,
            children: 0,
            charterStyle: 'DAY'
          }
        ],
        termsAccepted: true
      }
    });
    const holdA = holdARes.json().data;
    const holdAPiId = holdA.clientSecret.split('_secret_')[0];

    // Fast-forward Client A's hold past expiration so sweeper expires it
    const rawHoldABk = harness.getRawState().bookings.find((b) => b.id === holdA.bookings[0].id)!;
    rawHoldABk.holdExpiresAt = new Date(Date.now() - 60_000);

    // Client B now legitimately books & pays for Lagoon 60 on those exact dates!
    const sessBRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientBCookie },
      headers: { 'x-csrf-token': clientBCsrf },
      payload: {
        firstName: 'Marcus',
        lastName: 'Vance',
        email: 'marcus.guest@example.com',
        phone: '+1 (954) 555-0188',
        billingDetails: { firstName: 'Marcus', lastName: 'Vance', country: 'US', postalCode: '33316' },
        items: [
          {
            cartItemId: 'trip_b_winner',
            yacht: 'lagoon-60',
            destination: 'Miami, FL',
            startDate: startLate,
            endDate: endLate,
            adults: 4,
            children: 0,
            charterStyle: 'DAY'
          }
        ],
        termsAccepted: true
      }
    });
    expect(sessBRes.statusCode).toBe(201);
    const sweptHoldABk = harness.getRawState().bookings.find((b) => b.id === holdA.bookings[0].id)!;
    expect(sweptHoldABk.status).toBe('EXPIRED'); // Swept automatically!

    const sessB = sessBRes.json().data;
    const piBId = sessB.clientSecret.split('_secret_')[0];
    const piB = stripeGateway.intents.get(piBId)!;
    piB.status = 'succeeded';
    piB.amountReceived = sessB.amountCents;

    const verifyB = await app.inject({
      method: 'POST',
      url: `/api/v1/checkout/session/${sessB.checkoutId}/verify`,
      cookies: { [CLIENT_COOKIE_NAME]: clientBCookie },
      headers: { 'x-csrf-token': clientBCsrf },
      payload: {}
    });
    expect(verifyB.json().data.confirmed).toBe(true);

    // Now suppose Client A's delayed bank/3DS payment settles late on Stripe -> MUST auto-refund and NEVER double-book!
    const lateWh = signWebhookPayload({
      id: 'evt_test_late_conflict_succeeded',
      object: 'event',
      type: 'payment_intent.succeeded',
      livemode: false,
      data: {
        object: {
          id: holdAPiId,
          object: 'payment_intent',
          status: 'succeeded',
          amount: holdA.amountCents,
          amount_received: holdA.amountCents,
          currency: 'usd'
        }
      }
    });

    const lateWhRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/stripe',
      headers: { 'content-type': 'application/json', 'stripe-signature': lateWh.signature },
      payload: lateWh.rawPayload
    });
    expect(lateWhRes.statusCode).toBe(200);

    const reconciledPaymentA = harness.getRawState().payments.find((p) => p.id === holdA.checkoutId)!;
    const finalHoldABk = harness.getRawState().bookings.find((b) => b.id === holdA.bookings[0].id)!;
    expect(reconciledPaymentA.status).toBe('REFUNDED');
    expect(reconciledPaymentA.amountRefundedCents).toBe(holdA.amountCents);
    expect(finalHoldABk.status).toBe('CANCELLED');
    expect(finalHoldABk.paymentStatus).toBe('REFUNDED');
  });

  it('7. Survives email delivery outage without reversing confirmed booking, syncs dashboards, and enforces admin refund RBAC', async () => {
    const start = futureDateStr(75);
    const end = futureDateStr(78);

    // Simulate complete Resend outage (`503`)
    resendMode = 'ALWAYS_FAIL';

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        firstName: 'Sophia',
        lastName: 'Laurent',
        email: 'sophia.guest@example.com',
        phone: '+1 (305) 555-0144',
        billingDetails: { firstName: 'Sophia', lastName: 'Laurent', country: 'US', postalCode: '33139' },
        items: [
          {
            cartItemId: 'trip_email_outage',
            yacht: 'azimut-fly-53',
            destination: 'Miami, FL',
            startDate: start,
            endDate: end,
            adults: 4,
            children: 0,
            charterStyle: 'DAY'
          }
        ],
        termsAccepted: true
      }
    });
    expect(sessRes.statusCode).toBe(201);
    const sess = sessRes.json().data;
    const piId = sess.clientSecret.split('_secret_')[0];
    const bookingId = sess.bookings[0].id;

    // Delayed settlement: first `processing` -> honest PROCESSING state on confirmation page!
    stripeGateway.intents.get(piId)!.status = 'processing';
    const processingConf = await app.inject({
      method: 'GET',
      url: `/api/v1/checkout/confirmation/${sess.checkoutReference}`,
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie }
    });
    expect(processingConf.json().data.payment.status).toBe('PROCESSING');
    expect(processingConf.json().data.clearCartItemIds).toEqual([]); // Never clears cart prematurely!

    // Now settles to `succeeded` while email service is completely down -> MUST still confirm booking!
    const pi = stripeGateway.intents.get(piId)!;
    pi.status = 'succeeded';
    pi.amountReceived = sess.amountCents;

    const verifyDuringEmailOutage = await app.inject({
      method: 'POST',
      url: `/api/v1/checkout/session/${sess.checkoutId}/verify`,
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {}
    });
    expect(verifyDuringEmailOutage.statusCode).toBe(200);
    expect(verifyDuringEmailOutage.json().data.confirmed).toBe(true);
    expect(verifyDuringEmailOutage.json().data.bookingStatus).toBe('CONFIRMED');

    const failedNotifs = harness
      .getRawState()
      .notifications.filter((n) => n.bookingId === bookingId && n.status === 'FAILED');
    expect(failedNotifs.length).toBeGreaterThanOrEqual(1);

    resendMode = 'OK';

    // Verify Customer Account Dashboard synchronization (`GET /api/v1/account/bookings`)
    const clientDash = await app.inject({
      method: 'GET',
      url: '/api/v1/account/bookings',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie }
    });
    expect(clientDash.statusCode).toBe(200);
    const foundClientBk = clientDash.json().data.find((b: any) => b.id === bookingId);
    expect(foundClientBk).toBeDefined();
    expect(foundClientBk.status).toBe('CONFIRMED');
    expect(foundClientBk.paymentStatus).toBe('SUCCEEDED');
    expect(foundClientBk.amountPaidCents).toBe(1_380_000);

    // Verify Admin Dashboard & Bookings synchronization
    const adminDash = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/dashboard',
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie }
    });
    expect(adminDash.statusCode).toBe(200);
    expect(adminDash.json().data.payments.collectedCents).toBeGreaterThan(0);

    const adminList = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/bookings?paymentStatus=SUCCEEDED&search=${piId}`,
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie }
    });
    expect(adminList.statusCode).toBe(200);
    expect(adminList.json().data).toHaveLength(1);
    expect(adminList.json().data[0].payment.stripePaymentIntentId).toBe(piId);

    // RBAC Check: OPERATOR lacks `payments:refund` -> 403 Forbidden!
    const opRefund = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/bookings/${bookingId}/refund`,
      cookies: { [ADMIN_COOKIE_NAME]: operatorCookie },
      headers: { 'x-csrf-token': operatorCsrf },
      payload: { amountCents: 100_000, reason: 'Unauthorized operator attempt' }
    });
    expect(opRefund.statusCode).toBe(403);

    // SUPER_ADMIN issues partial refund ($2,000.00) -> PARTIALLY_REFUNDED + AuditLog + Email!
    const partialRef = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/bookings/${bookingId}/refund`,
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie },
      headers: { 'x-csrf-token': superAdminCsrf },
      payload: { amountCents: 200_000, reason: 'Courtesy marina weather adjustment' }
    });
    expect(partialRef.statusCode).toBe(200);
    expect(partialRef.json().data.payment.status).toBe('PARTIALLY_REFUNDED');
    expect(partialRef.json().data.payment.amountRefundedCents).toBe(200_000);

    // SUPER_ADMIN issues remaining full refund ($11,800.00) -> REFUNDED & Booking CANCELLED!
    const fullRef = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/bookings/${bookingId}/refund`,
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie },
      headers: { 'x-csrf-token': superAdminCsrf },
      payload: { reason: 'Guest requested full cancellation refund' }
    });
    expect(fullRef.statusCode).toBe(200);
    expect(fullRef.json().data.payment.status).toBe('REFUNDED');
    expect(fullRef.json().data.payment.amountRefundedCents).toBe(1_380_000);

    const updatedBk = harness.getRawState().bookings.find((b) => b.id === bookingId)!;
    expect(updatedBk.status).toBe('CANCELLED');
    expect(updatedBk.paymentStatus).toBe('REFUNDED');
  });

  it('8. Verifies built desktop & mobile checkout HTML, confirmation page, and existing website routes remain intact', async () => {
    const distRoot = '/srv/app-data/yatchbeast/frontend-preview/dist';
    const bookingHtml = await fs.readFile(path.join(distRoot, 'booking/index.html'), 'utf8');
    const confirmHtml = await fs.readFile(path.join(distRoot, 'booking/confirmation/index.html'), 'utf8');
    const cartHtml = await fs.readFile(path.join(distRoot, 'cart/index.html'), 'utf8');
    const homeHtml = await fs.readFile(path.join(distRoot, 'index.html'), 'utf8');
    const fleetHtml = await fs.readFile(path.join(distRoot, 'fleet/index.html'), 'utf8');

    // Verify 5-stage progress indicator, two-column layout, mobile expandable summary, and Stripe element container
    expect(bookingHtml).toContain('Booking Details');
    expect(bookingHtml).toContain('Customer Info');
    expect(bookingHtml).toContain('Booking Review');
    expect(bookingHtml).toContain('Secure Payment');
    expect(bookingHtml).toContain('Confirmation');
    expect(bookingHtml).toContain('mobile-summary-toggle');
    expect(bookingHtml).toContain('stripe-payment-element');
    expect(bookingHtml).not.toContain('sk_test_');
    expect(bookingHtml).not.toContain('sk_live_');

    // Verify confirmation page sections
    expect(confirmHtml).toContain('Official Booking Reference');
    expect(confirmHtml).toContain('Verified Payment Summary');
    expect(confirmHtml).toContain('Cancellation &amp; Maritime Weather Policy');
    expect(confirmHtml).toContain('Open My Booking Dashboard');

    // Verify cart links to /booking/ and preserves existing functionality
    expect(cartHtml).toContain('href="/booking/"');
    expect(homeHtml).toContain('Beast YATCH');
    expect(fleetHtml).toContain('Azimut S7');
  });

  it('9. Enforces expired sessions, unverified account blocking, Stripe service outage safety, charge.refunded webhooks, and selective cart clearing', async () => {
    const start = futureDateStr(90);
    const end = futureDateStr(93);

    // 1. Expired customer session -> 401 Unauthorized
    const s = harness.getRawState();
    const expiredRawToken = crypto.randomBytes(32).toString('hex');
    const expiredCsrf = crypto.randomBytes(24).toString('hex');
    s.customerSessions.push({
      id: crypto.randomUUID(),
      customerId: s.customers[0].id,
      tokenHash: sha256Hex(expiredRawToken),
      csrfToken: expiredCsrf,
      ipAddress: '198.51.100.11',
      userAgent: 'Vitest',
      expiresAt: new Date(Date.now() - 10_000), // already expired!
      revokedAt: null,
      createdAt: new Date(Date.now() - 3600_000)
    });

    const expRes = await app.inject({
      method: 'GET',
      url: '/api/v1/checkout/config',
      cookies: { [CLIENT_COOKIE_NAME]: expiredRawToken }
    });
    expect(expRes.statusCode).toBe(401);

    // 2. Unverified customer (`emailVerified: false`) -> 401 Unauthorized (cannot skip OTP prerequisite)
    const unverifiedCustId = crypto.randomUUID();
    const unverifiedRawToken = crypto.randomBytes(32).toString('hex');
    s.customers.push({
      id: unverifiedCustId,
      fullName: 'Unverified Guest',
      username: null,
      email: 'unverified@example.com',
      phone: '+13055550000',
      passwordHash: 'hash',
      emailVerified: false,
      emailVerifiedAt: null,
      isPrivateRelayEmail: false,
      accountStatus: 'ACTIVE',
      adminNotes: null,
      lastLoginAt: null,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    s.customerSessions.push({
      id: crypto.randomUUID(),
      customerId: unverifiedCustId,
      tokenHash: sha256Hex(unverifiedRawToken),
      csrfToken: 'csrf_unverified',
      ipAddress: '198.51.100.12',
      userAgent: 'Vitest',
      expiresAt: new Date(Date.now() + 3600_000),
      revokedAt: null,
      createdAt: new Date()
    });

    const unvRes = await app.inject({
      method: 'GET',
      url: '/api/v1/checkout/config',
      cookies: { [CLIENT_COOKIE_NAME]: unverifiedRawToken }
    });
    expect(unvRes.statusCode).toBe(401);

    // 3. Stripe service interruption -> 503 Service Unavailable with ZERO orphaned bookings!
    const bookingsBeforeOutage = harness.getRawState().bookings.length;
    stripeGateway.simulateOutage = true;
    const outageRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        firstName: 'Sophia',
        lastName: 'Laurent',
        email: 'sophia.guest@example.com',
        phone: '+1 (305) 555-0144',
        billingDetails: { firstName: 'Sophia', lastName: 'Laurent', country: 'US', postalCode: '33139' },
        items: [
          {
            cartItemId: 'trip_outage_test',
            yacht: 'lagoon-60',
            destination: 'Miami, FL',
            startDate: start,
            endDate: end,
            adults: 4,
            children: 0,
            charterStyle: 'DAY'
          }
        ],
        termsAccepted: true
      }
    });
    stripeGateway.simulateOutage = false;
    expect(outageRes.statusCode).toBe(503);
    expect(harness.getRawState().bookings.length).toBe(bookingsBeforeOutage);

    // 4. `charge.refunded` webhook synchronizes external Stripe Dashboard refund cleanly
    const whRefSessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        firstName: 'Sophia',
        lastName: 'Laurent',
        email: 'sophia.guest@example.com',
        phone: '+1 (305) 555-0144',
        billingDetails: { firstName: 'Sophia', lastName: 'Laurent', country: 'US', postalCode: '33139' },
        items: [
          {
            cartItemId: 'trip_wh_refund',
            yacht: 'lagoon-60',
            destination: 'Miami, FL',
            startDate: start,
            endDate: end,
            adults: 4,
            children: 0,
            charterStyle: 'DAY'
          }
        ],
        termsAccepted: true
      }
    });
    const whRefSess = whRefSessRes.json().data;
    const whPiId = whRefSess.clientSecret.split('_secret_')[0];
    const whPi = stripeGateway.intents.get(whPiId)!;
    whPi.status = 'succeeded';
    whPi.amountReceived = whRefSess.amountCents;

    await app.inject({
      method: 'POST',
      url: `/api/v1/checkout/session/${whRefSess.checkoutId}/verify`,
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {}
    });

    const chargeRefundWh = signWebhookPayload({
      id: 'evt_test_charge_refunded_ext',
      object: 'event',
      type: 'charge.refunded',
      livemode: false,
      data: {
        object: {
          id: 'ch_test_ext_ref_1',
          object: 'charge',
          payment_intent: whPiId,
          amount: whRefSess.amountCents,
          amount_refunded: whRefSess.amountCents,
          currency: 'usd',
          refunds: {
            data: [
              {
                id: 're_test_ext_dashboard_1',
                amount: whRefSess.amountCents,
                reason: 'requested_by_customer'
              }
            ]
          }
        }
      }
    });

    const crRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/stripe',
      headers: { 'content-type': 'application/json', 'stripe-signature': chargeRefundWh.signature },
      payload: chargeRefundWh.rawPayload
    });
    expect(crRes.statusCode).toBe(200);

    const extRefPay = harness.getRawState().payments.find((p) => p.id === whRefSess.checkoutId)!;
    expect(extRefPay.status).toBe('REFUNDED');
    expect(extRefPay.amountRefundedCents).toBe(whRefSess.amountCents);

    // 5. Selective Cart Item Clearing (`removePurchasedTripsByIds`) clears ONLY confirmed items!
    const store = new Map<string, string>();
    (globalThis as any).window = {
      dispatchEvent: () => true
    };
    (globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v)
    };
    store.set(
      'beast_yatch_cart_v1',
      JSON.stringify([
        { id: 'trip_purchased_1', vesselSlug: 'azimut-fly-53', vesselName: 'Azimut Fly 53' },
        { id: 'trip_keep_unpurchased_2', vesselSlug: 'azimut-s7', vesselName: 'Azimut S7' }
      ])
    );

    const { removePurchasedTripsByIds, getSavedTrips } = await import(
      '../../frontend-source/src/scripts/cart.ts'
    );
    const removedCount = removePurchasedTripsByIds(['trip_purchased_1']);
    expect(removedCount).toBe(1);
    const remainingTrips = getSavedTrips();
    expect(remainingTrips).toHaveLength(1);
    expect(remainingTrips[0].id).toBe('trip_keep_unpurchased_2');
    delete (globalThis as any).window;
    delete (globalThis as any).localStorage;
  });

  it('10. Pays saved ENQUIRY bookings autonomously with zero admin approval, supports optional admin price overrides without leaking admin metadata in emails, and handles 100 concurrent customers safely', async () => {
    const customer = {
      remoteAddress: '192.0.2.61',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf }
    };
    const email = 'sophia.guest@example.com';
    const phone = '+1 (305) 555-0144';
    const listBookings = async () => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/account/bookings', ...customer });
      expect(res.statusCode).toBe(200);
      return res.json().data as Array<Record<string, unknown>>;
    };

    // Part A: Customer saves a booking (`ENQUIRY`) and pays IMMEDIATELY with ZERO admin approval!
    const enqRes = await app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      ...customer,
      payload: {
        yacht: 'azimut-fly-53',
        destination: 'Miami, FL',
        startDate: futureDateStr(141),
        endDate: futureDateStr(144),
        adults: 8, // 8 day guests -> autonomous ESTIMATED within 12-guest USCG limit!
        children: 0,
        charterStyle: 'DAY',
        fullName: 'Sophia Laurent',
        email,
        phone
      }
    });
    expect(enqRes.statusCode).toBe(201);
    const { id: autoId, referenceCode: autoRef, totalCents: autoTotalCents } = enqRes.json().data;
    expect(autoTotalCents).toBe(4600 * 3 * 100);

    // Immediately payable (`canPayNow: true`) in My Bookings WITHOUT any admin action!
    expect(await listBookings()).toContainEqual(
      expect.objectContaining({
        id: autoId,
        referenceCode: autoRef,
        status: 'ENQUIRY',
        canPayNow: true,
        totalCents: autoTotalCents
      })
    );

    const autoPreview = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/preview',
      ...customer,
      payload: { bookingId: autoId }
    });
    expect(autoPreview.statusCode).toBe(200);
    expect(autoPreview.json().data).toMatchObject({
      checkoutEligible: true,
      existingBooking: { id: autoId, referenceCode: autoRef },
      totals: { totalCents: autoTotalCents }
    });

    const autoSessionRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      ...customer,
      payload: {
        bookingId: autoId,
        reviewedTotalCents: autoTotalCents,
        email,
        phone,
        firstName: 'Sophia',
        lastName: 'Laurent',
        termsAccepted: true,
        billingDetails: { firstName: 'Sophia', lastName: 'Laurent', country: 'US', postalCode: '33139' }
      }
    });
    expect(autoSessionRes.statusCode).toBe(201);
    const autoCheckout = autoSessionRes.json().data;
    const autoIntent = stripeGateway.intents.get(autoCheckout.clientSecret.split('_secret_')[0])!;

    // Bypass guard: calling verify BEFORE Stripe settles does NOT confirm the booking!
    const prematureVerify = await app.inject({
      method: 'POST',
      url: `/api/v1/checkout/session/${autoCheckout.checkoutId}/verify`,
      ...customer,
      payload: {}
    });
    expect(prematureVerify.statusCode).toBe(200);
    expect(prematureVerify.json().data.confirmed).toBe(false);

    // Stripe payment succeeds -> autonomous transition to CONFIRMED!
    autoIntent.status = 'succeeded';
    autoIntent.amountReceived = autoTotalCents;
    const autoVerified = await app.inject({
      method: 'POST',
      url: `/api/v1/checkout/session/${autoCheckout.checkoutId}/verify`,
      ...customer,
      payload: {}
    });
    expect(autoVerified.json().data.confirmed).toBe(true);
    expect(await listBookings()).toContainEqual(
      expect.objectContaining({
        id: autoId,
        referenceCode: autoRef,
        status: 'CONFIRMED',
        amountPaidCents: autoTotalCents,
        canPayNow: false
      })
    );

    // Part B: Verify customer email NEVER leaks admin information when an admin updates a booking!
    const customEnq = await app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      ...customer,
      payload: {
        yacht: 'azimut-fly-53',
        destination: 'Miami, FL',
        startDate: futureDateStr(150),
        endDate: futureDateStr(153),
        adults: 4,
        children: 0,
        charterStyle: 'DAY',
        fullName: 'Sophia Laurent',
        email,
        phone
      }
    });
    expect(customEnq.statusCode).toBe(201);
    const customId = customEnq.json().data.id;
    const emailsBeforeAdminAction = capturedEmails.length;

    const approval = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/bookings/${customId}`,
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie },
      headers: { 'x-csrf-token': superAdminCsrf },
      payload: {
        status: 'APPROVED',
        approvedTotalCents: 978_500,
        internalNotes: 'Confidential VIP margin note by admin@yatchbeast.store',
        reason: 'Updated to APPROVED via Admin Console by SUPER_ADMIN admin@yatchbeast.store'
      }
    });
    expect(approval.statusCode).toBe(200);

    const newCustomerEmails = capturedEmails
      .slice(emailsBeforeAdminAction)
      .filter((e) => e.to.includes(email));
    expect(newCustomerEmails.length).toBe(1);
    const sentMailBody = `${newCustomerEmails[0].subject}\n${newCustomerEmails[0].text}\n${newCustomerEmails[0].html ?? ''}`;
    expect(sentMailBody).not.toMatch(/Admin Console/i);
    expect(sentMailBody).not.toMatch(/SUPER_ADMIN/i);
    expect(sentMailBody).not.toMatch(/admin@yatchbeast\.store/i);
    expect(sentMailBody).not.toMatch(/Confidential VIP/i);
    expect(sentMailBody).toContain('$9,785.00 USD');

    // Part C: 100-Customer Scale Simulation — 20 distinct yachts booked concurrently + 80 competing contenders on same window!
    // First seed 18 additional distinct yachts & 100 verified customer sessions in the isolated store
    const rawState = harness.getRawState();
    const baseCatId = rawState.yachtCategories[0].id;
    const baseDestId = rawState.destinations[0].id;
    const scaleYachtSlugs: string[] = ['azimut-s7', 'lagoon-60'];
    for (let yIdx = 1; yIdx <= 18; yIdx++) {
      const yId = crypto.randomUUID();
      const slug = `scale-yacht-${yIdx}`;
      scaleYachtSlugs.push(slug);
      rawState.yachts.push({
        id: yId,
        slug,
        name: `Scale Yacht ${yIdx}`,
        categoryId: baseCatId,
        description: 'Autonomous scale test luxury yacht.',
        berthNotes: null,
        baseBerths: 6,
        maxBerths: 8,
        maxDayGuests: 12,
        dayHireEst: 3500 + yIdx * 100,
        overnightHireEst: 4200 + yIdx * 100,
        published3DayBase: null,
        minCharterDays: 3,
        lengthFt: 55,
        builder: 'Azimut',
        cabins: 3,
        crewCount: 2,
        features: [],
        isFeatured: false,
        isVisible: true,
        isArchived: false,
        sortOrder: 100 + yIdx,
        createdAt: new Date(),
        updatedAt: new Date()
      });
      rawState.yachtDestinations.push({
        yachtId: yId,
        destinationId: baseDestId,
        marinaName: 'Las Olas Marina',
        isHomePort: true
      });
    }

    const scaleStart = futureDateStr(200);
    const scaleEnd = futureDateStr(203);
    const hundredCustomers: Array<{ email: string; token: string; csrf: string; targetYacht: string; ip: string }> = [];

    for (let i = 0; i < 100; i++) {
      const cid = crypto.randomUUID();
      const cEmail = `customer${i + 1}@scale.example.com`;
      const rawTok = crypto.randomBytes(32).toString('hex');
      const csrfTok = crypto.randomBytes(24).toString('hex');
      rawState.customers.push({
        id: cid,
        fullName: `Scale Guest ${i + 1}`,
        username: null,
        email: cEmail,
        phone: '+13055550199',
        passwordHash: 'argon2_verified',
        emailVerified: true,
        emailVerifiedAt: new Date(),
        isPrivateRelayEmail: false,
        accountStatus: 'ACTIVE',
        adminNotes: null,
        lastLoginAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date()
      });
      rawState.customerIdentities.push({
        id: crypto.randomUUID(),
        customerId: cid,
        provider: 'EMAIL',
        providerSubject: cEmail,
        providerEmail: cEmail,
        emailVerified: true
      });
      rawState.customerSessions.push({
        id: crypto.randomUUID(),
        customerId: cid,
        tokenHash: sha256Hex(rawTok),
        csrfToken: csrfTok,
        ipAddress: `198.51.100.${(i % 240) + 10}`,
        userAgent: 'ScaleTest/1.0',
        expiresAt: new Date(Date.now() + 3600_000),
        revokedAt: null,
        createdAt: new Date()
      });
      hundredCustomers.push({
        email: cEmail,
        token: rawTok,
        csrf: csrfTok,
        // 100 customers mapped across 20 yachts (5 customers competing per yacht for the exact same dates!)
        targetYacht: scaleYachtSlugs[i % 20],
        ip: `203.0.113.${(i % 240) + 10}`
      });
    }

    const scaleResults = await Promise.all(
      hundredCustomers.map((c, idx) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/checkout/session',
          remoteAddress: c.ip,
          cookies: { [CLIENT_COOKIE_NAME]: c.token },
          headers: { 'x-csrf-token': c.csrf },
          payload: {
            firstName: 'Scale',
            lastName: `Guest${idx + 1}`,
            email: c.email,
            phone: '+1 305 555 0199',
            billingDetails: {
              firstName: 'Scale',
              lastName: `Guest${idx + 1}`,
              country: 'US',
              postalCode: '33312'
            },
            items: [
              {
                cartItemId: `scale_item_${idx + 1}`,
                yacht: c.targetYacht,
                destination: 'Miami, FL',
                startDate: scaleStart,
                endDate: scaleEnd,
                adults: 6,
                children: 0,
                charterStyle: 'DAY'
              }
            ],
            termsAccepted: true
          }
        })
      )
    );

    const paired = scaleResults.map((res, idx) => ({ res, customer: hundredCustomers[idx] }));
    const winners = paired.filter((p) => p.res.statusCode === 201);
    const conflicts = paired.filter((p) => p.res.statusCode === 409);
    // Exactly 1 winner per yacht (20 winners total) and 80 clean 409 Conflicts — ZERO 500s and ZERO double-bookings!
    expect(winners).toHaveLength(20);
    expect(conflicts).toHaveLength(80);

    // Every one of the 20 winners completes Stripe payment & confirms autonomously with ZERO admin intervention!
    for (const { res: winRes, customer: owner } of winners) {
      const winData = winRes.json().data;
      const winPiId = winData.clientSecret.split('_secret_')[0];
      const winPi = stripeGateway.intents.get(winPiId)!;
      winPi.status = 'succeeded';
      winPi.amountReceived = winData.amountCents;

      const vRes = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/session/${winData.checkoutId}/verify`,
        remoteAddress: owner.ip,
        cookies: { [CLIENT_COOKIE_NAME]: owner.token },
        headers: { 'x-csrf-token': owner.csrf },
        payload: { cartFingerprint: winData.cartFingerprint }
      });
      expect(vRes.statusCode).toBe(200);
      expect(vRes.json().data.confirmed).toBe(true);
    }
  });

  it('11. Supports 1-Key Direct Stripe Hosted Checkout (STRIPE_API_KEY only), eliminates AWAITING_PROVIDER, and encrypts Admin runtime Stripe settings', async () => {
    const { OfficialStripeGateway } = await import('../src/modules/payments/stripe.service.js');
    const { loadEnv } = await import('../src/config/env.js');

    // 1. Verify STRIPE_API_KEY alone activates OfficialStripeGateway in HOSTED_CHECKOUT mode with zero publishable key
    const singleKeyEnv = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://isolated:isolated@127.0.0.1:5432/db_yatchbeast_test',
      SESSION_SECRET: 'isolated_test_session_secret_at_least_32_characters_long_2026',
      STRIPE_API_KEY: 'sk_test_singlekeyonly1234'
    });
    expect(singleKeyEnv.STRIPE_SECRET_KEY).toBe('sk_test_singlekeyonly1234');
    const officialGw = new OfficialStripeGateway(singleKeyEnv);
    expect(officialGw.isConfigured()).toBe(true);
    expect(officialGw.hasPublishableKey()).toBe(false);
    expect(officialGw.getCheckoutMode()).toBe('HOSTED_CHECKOUT');

    // 2. Verify saved bookings default to PENDING (never AWAITING_PROVIDER)
    const start = futureDateStr(150);
    const end = futureDateStr(153);
    const saveRes = await app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        yacht: 'azimut-s7',
        destination: 'Miami, FL',
        startDate: start,
        endDate: end,
        adults: 4,
        children: 0,
        charterStyle: 'DAY',
        fullName: 'Alexander Charter',
        email: 'sophia.guest@example.com',
        phone: '+1 305 555 0101'
      }
    });
    expect(saveRes.statusCode).toBe(201);
    const savedId = saveRes.json().data.id;
    const savedRow = harness.getRawState().bookings.find((b) => b.id === savedId)!;
    expect(savedRow.paymentStatus).toBe('PENDING');
    expect(savedRow.paymentStatus).not.toBe('AWAITING_PROVIDER');

    // 3. Verify Hosted Checkout flow end-to-end with a single-key gateway (no publishableKey)
    const hostedSessions = new Map<string, any>();
    const hostedGateway: StripeGateway = {
      isConfigured: () => true,
      isWebhookConfigured: () => false,
      getPublishableKey: () => '',
      hasPublishableKey: () => false,
      getCheckoutMode: () => 'HOSTED_CHECKOUT',
      createPaymentIntent: async (p) => stripeGateway.createPaymentIntent(p),
      createCheckoutSession: async (p) => {
        const csId = `cs_test_${crypto.randomBytes(8).toString('hex')}`;
        const session = {
          id: csId,
          url: `https://checkout.stripe.com/c/pay/${csId}`,
          status: 'open' as const,
          paymentStatus: 'unpaid' as const,
          amountTotal: p.amountCents,
          currency: p.currency,
          paymentIntentId: null as string | null,
          paymentIntent: null as any,
          metadata: { ...p.metadata }
        };
        hostedSessions.set(csId, session);
        return session;
      },
      retrieveCheckoutSession: async (csId) => hostedSessions.get(csId),
      retrievePaymentIntent: async (id) => {
        if (id.startsWith('cs_')) {
          const cs = hostedSessions.get(id);
          if (cs?.paymentIntent) return cs.paymentIntent;
        }
        return stripeGateway.retrievePaymentIntent(id);
      },
      cancelPaymentIntent: async (id) => stripeGateway.cancelPaymentIntent(id),
      createRefund: async (p) => stripeGateway.createRefund(p),
      constructWebhookEvent: (b, s) => stripeGateway.constructWebhookEvent(b, s)
    };

    const hostedApp = await buildApp({
      env: singleKeyEnv,
      prisma: harness.prisma,
      stripeGateway: hostedGateway,
      fetchImpl: async () =>
        new Response(JSON.stringify({ id: 're_hosted_1' }), { status: 200 }) as any
    });

    const cfgRes = await hostedApp.inject({
      method: 'GET',
      url: '/api/v1/checkout/config',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie }
    });
    expect(cfgRes.statusCode).toBe(200);
    expect(cfgRes.json().data.stripeConfigured).toBe(true);
    expect(cfgRes.json().data.checkoutMode).toBe('HOSTED_CHECKOUT');
    expect(cfgRes.json().data.publishableKey).toBe('');

    const sessRes = await hostedApp.inject({
      method: 'POST',
      url: '/api/v1/checkout/session',
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie },
      headers: { 'x-csrf-token': clientACsrf },
      payload: {
        bookingId: savedId,
        firstName: 'Alexander',
        lastName: 'Charter',
        email: 'sophia.guest@example.com',
        phone: '+1 305 555 0101',
        billingDetails: {
          firstName: 'Alexander',
          lastName: 'Charter',
          country: 'US',
          postalCode: '33312'
        },
        termsAccepted: true
      }
    });
    expect(sessRes.statusCode).toBe(201);
    const sessData = sessRes.json().data;
    expect(sessData.checkoutMode).toBe('HOSTED_CHECKOUT');
    expect(sessData.checkoutUrl).toMatch(/^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);

    // Simulate customer completing payment on Stripe Hosted Checkout
    const csId = sessData.checkoutUrl.split('/').pop()!;
    const settledPiId = `pi_test_${crypto.randomBytes(8).toString('hex')}`;
    const settledPi: NormalizedStripePaymentIntent = {
      id: settledPiId,
      status: 'succeeded',
      amount: sessData.amountCents,
      amountReceived: sessData.amountCents,
      currency: 'usd',
      clientSecret: null,
      latestChargeId: 'ch_hosted_1',
      paymentMethodBrand: 'visa',
      paymentMethodLast4: '4242',
      lastErrorCode: null,
      lastErrorMessage: null,
      metadata: hostedSessions.get(csId).metadata
    };
    stripeGateway.intents.set(settledPiId, settledPi);
    hostedSessions.get(csId).status = 'complete';
    hostedSessions.get(csId).paymentStatus = 'paid';
    hostedSessions.get(csId).paymentIntentId = settledPiId;
    hostedSessions.get(csId).paymentIntent = settledPi;

    // Customer lands on /booking/confirmation/?checkout=CHK-...&session_id=cs_test_...
    const confRes = await hostedApp.inject({
      method: 'GET',
      url: `/api/v1/checkout/confirmation/${sessData.checkoutReference}?session_id=${csId}`,
      cookies: { [CLIENT_COOKIE_NAME]: clientACookie }
    });
    expect(confRes.statusCode).toBe(200);
    expect(confRes.json().data.payment.status).toBe('SUCCEEDED');
    expect(confRes.json().data.payment.stripePaymentIntentId).toBe(settledPiId);
    expect(confRes.json().data.bookings[0].status).toBe('CONFIRMED');
    expect(confRes.json().data.bookings[0].paymentStatus).toBe('SUCCEEDED');
    await hostedApp.close();

    // 4. Verify Admin Runtime Stripe Settings encryption at rest & hot-reload
    const runtimeApp = await buildApp({
      env: loadEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://isolated:isolated@127.0.0.1:5432/db_yatchbeast_test',
        SESSION_SECRET: 'isolated_test_session_secret_at_least_32_characters_long_2026'
      }),
      prisma: harness.prisma,
      fetchImpl: async () => new Response('{}', { status: 200 }) as any
    });

    const putSettings = await runtimeApp.inject({
      method: 'PUT',
      url: '/api/v1/admin/payments/settings',
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie },
      headers: { 'x-csrf-token': superAdminCsrf },
      payload: {
        stripeSecretKey: 'sk_test_runtimeKeyAbcd9876'
      }
    });
    expect(putSettings.statusCode).toBe(200);
    expect(putSettings.json().data.configured).toBe(true);
    expect(putSettings.json().data.checkoutMode).toBe('HOSTED_CHECKOUT');
    expect(putSettings.json().data.secretKeyMasked).toBe('sk_test_••••••••9876');

    const storedSetting = (harness.getRawState() as any).appSettings.find(
      (r: any) => r.key === 'stripe_runtime_config'
    );
    expect(storedSetting.value.secretKeyEnc).toMatch(/^v1:/);
    expect(JSON.stringify(storedSetting.value)).not.toContain('sk_test_runtimeKeyAbcd9876');
    await runtimeApp.close();
  });
});
