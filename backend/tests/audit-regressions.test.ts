import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Stripe from 'stripe';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { PrismaClient, PricingRule } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { ADMIN_COOKIE_NAME, CLIENT_COOKIE_NAME } from '../src/plugins/auth.js';
import { registerAuthRoutes } from '../src/modules/auth/auth.routes.js';
import { OidcService } from '../src/modules/auth/oidc.service.js';
import type { NotificationsService } from '../src/modules/notifications/notifications.service.js';
import { sanitizeCustomerFacingNote } from '../src/modules/notifications/notifications.service.js';
import { calculateAuthoritativeQuote } from '../src/modules/pricing/pricing.service.js';
import { checkYachtAvailability } from '../src/modules/availability/availability.service.js';
import { parseCalendarDate } from '../src/utils/dates.js';
import { hashPassword, sha256Hex } from '../src/utils/crypto.js';
import type {
  CreatePaymentIntentParams,
  CreateRefundParams,
  NormalizedStripePaymentIntent,
  NormalizedStripeRefund,
  StripeGateway
} from '../src/modules/payments/stripe.service.js';
import { escapeHtml } from '../../frontend-source/src/scripts/display.ts';
import {
  calculateCalendarDays as feCalcDays,
  validateTripPlan,
  saveTrip
} from '../../frontend-source/src/scripts/cart.ts';

const baseEnv = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:5432/db_yatchbeast_test',
  SESSION_SECRET: 'audit_regression_session_secret_at_least_32_chars_long_2026'
});

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function registerWithDelivery(status: 'SENT' | 'SKIPPED' | 'FAILED') {
  const customer = {
    id: crypto.randomUUID(),
    email: 'guest@example.test',
    accountStatus: 'ACTIVE',
    emailVerified: false,
    identities: [],
    fullName: 'Existing Guest',
    passwordHash: 'existing_hash'
  };
  const createOtp = vi.fn();
  const updateCustomer = vi.fn();
  const lookup = vi.fn().mockResolvedValue(customer);
  const tx = {
    $queryRaw: vi.fn(),
    customer: { findUniqueOrThrow: lookup, update: updateCustomer },
    emailOtpChallenge: { updateMany: vi.fn(), create: createOtp }
  };

  app = Fastify();
  app.decorate('requireClient', async () => {
    throw new Error('Unexpected session operation');
  });
  app.decorate('prisma', {
    customer: { findUnique: lookup, update: updateCustomer },
    adminUser: { findFirst: async () => null },
    $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx)
  } as unknown as PrismaClient);

  const notifications = {
    sendRegistrationOtpEmail: async () => ({ status })
  } as unknown as NotificationsService;

  await registerAuthRoutes(app, baseEnv, notifications, new OidcService(baseEnv));
  const password = 'AuditStrongPassword!2026';
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      email: ' GUEST@EXAMPLE.TEST ',
      fullName: 'Replacement Name',
      username: 'Guest_User',
      password,
      confirmPassword: password,
      termsAccepted: true
    }
  });
  return { response, lookup, createOtp, updateCustomer };
}

describe('1. Registration delivery reporting, deferred credentials & OTP resend lockout (YB-AUD-002)', () => {
  it.each(['SKIPPED', 'FAILED'] as const)(
    'returns 502 Bad Gateway and sets no session cookie when email provider status is %s',
    async (status) => {
      const { response } = await registerWithDelivery(status);
      expect(response.statusCode).toBe(502);
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(response.json().data).toBeUndefined();
    }
  );

  it('normalizes email and defers profile/password replacement into pendingData until OTP verification', async () => {
    const { response, lookup, createOtp, updateCustomer } = await registerWithDelivery('SENT');
    expect(response.statusCode).toBe(201);
    expect(response.json().data.status).toBe('OTP_REQUIRED');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(updateCustomer).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: 'guest@example.test' } })
    );
    const pending = createOtp.mock.calls[0][0].data.pendingData;
    expect(pending.passwordHash).toMatch(/^\$argon2id\$/);
    expect(pending.username).toBe('guest_user');
    expect(pending.fullName).toBe('Replacement Name');
  });

  it('rejects explicit termsAccepted=false and blocks resending an invalidated/locked OTP challenge', async () => {
    const lockedChallengeId = crypto.randomUUID();
    app = Fastify();
    app.decorate('requireClient', async () => {});
    app.decorate('prisma', {
      emailOtpChallenge: {
        findUnique: async () => ({
          id: lockedChallengeId,
          consumedAt: null,
          invalidatedAt: new Date(),
          resendAvailableAt: new Date(Date.now() - 5000),
          customer: { id: crypto.randomUUID(), accountStatus: 'ACTIVE' }
        })
      }
    } as unknown as PrismaClient);

    await registerAuthRoutes(
      app,
      baseEnv,
      {} as unknown as NotificationsService,
      new OidcService(baseEnv)
    );

    const badTerms = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        fullName: 'Test User',
        email: 'test@example.com',
        password: 'ValidPassword123!',
        confirmPassword: 'ValidPassword123!',
        termsAccepted: false
      }
    });
    expect(badTerms.statusCode).toBe(400);

    const lockedResend = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/resend',
      payload: { challengeId: lockedChallengeId }
    });
    expect(lockedResend.statusCode).toBe(400);
  });
});

describe('2. Login enumeration defense, OIDC nonce/azp validation & redirect hardening (YB-AUD-003)', () => {
  it('verifies password before disclosing suspended status so attackers cannot enumerate suspended accounts', async () => {
    const realHash = await hashPassword('RealCustomerPass!2026');
    app = Fastify();
    app.decorate('requireClient', async () => {});
    app.decorate('prisma', {
      adminUser: { findFirst: async () => null },
      customer: {
        findFirst: async () => ({
          id: crypto.randomUUID(),
          email: 'suspended@example.test',
          username: null,
          fullName: 'Suspended User',
          passwordHash: realHash,
          emailVerified: true,
          accountStatus: 'SUSPENDED',
          identities: []
        })
      }
    } as unknown as PrismaClient);

    await registerAuthRoutes(
      app,
      baseEnv,
      {} as unknown as NotificationsService,
      new OidcService(baseEnv)
    );

    const wrongPw = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'suspended@example.test', password: 'WrongPasswordGuess!' }
    });
    expect(wrongPw.statusCode).toBe(401);

    const rightPw = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'suspended@example.test', password: 'RealCustomerPass!2026' }
    });
    expect(rightPw.statusCode).toBe(403);
    expect(rightPw.headers['set-cookie']).toBeUndefined();
  });

  it('rejects raw nonceHash replay and mismatched azp in Google OIDC tokens while accepting valid tokens', async () => {
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = {
      ...(rsa.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
      kid: 'kid-audit-1',
      alg: 'RS256',
      use: 'sig'
    };
    const oidcEnv = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:5432/db_yatchbeast_test',
      SESSION_SECRET: baseEnv.SESSION_SECRET,
      GOOGLE_CLIENT_ID: 'client-audit.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'secret-audit'
    });

    let activeToken = '';
    const oidc = new OidcService(oidcEnv, {
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes('certs')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ keys: [jwk] }),
            text: async () => ''
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ id_token: activeToken }),
          text: async () => ''
        };
      }
    });

    const sign = (claims: Record<string, unknown>) => {
      const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'kid-audit-1' })).toString('base64url');
      const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
      const s = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), rsa.privateKey).toString('base64url');
      return `${h}.${p}.${s}`;
    };

    const rawNonce = 'secure-random-nonce-123';
    const expectedNonceHash = sha256Hex(rawNonce);
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Replay using expectedNonceHash directly as payload.nonce -> MUST fail!
    activeToken = sign({
      iss: 'https://accounts.google.com',
      aud: 'client-audit.apps.googleusercontent.com',
      sub: 'sub-1',
      email: 'member@example.test',
      email_verified: true,
      nonce: expectedNonceHash,
      iat: nowSec,
      exp: nowSec + 600
    });
    await expect(
      oidc.completeGoogleAuthentication({
        code: 'c1',
        codeVerifier: 'v1',
        expectedNonceHash
      })
    ).rejects.toMatchObject({ statusCode: 401 });

    // 2. Mismatched azp claim -> MUST fail!
    activeToken = sign({
      iss: 'https://accounts.google.com',
      aud: 'client-audit.apps.googleusercontent.com',
      azp: 'other-client.apps.googleusercontent.com',
      sub: 'sub-1',
      email: 'member@example.test',
      email_verified: true,
      nonce: rawNonce,
      iat: nowSec,
      exp: nowSec + 600
    });
    await expect(
      oidc.completeGoogleAuthentication({
        code: 'c2',
        codeVerifier: 'v1',
        expectedNonceHash
      })
    ).rejects.toMatchObject({ statusCode: 401 });

    // 3. Valid nonce & audience -> succeeds!
    activeToken = sign({
      iss: 'https://accounts.google.com',
      aud: 'client-audit.apps.googleusercontent.com',
      azp: 'client-audit.apps.googleusercontent.com',
      sub: 'sub-1',
      email: 'Member@Example.Test',
      email_verified: true,
      name: 'Audit Member',
      nonce: rawNonce,
      iat: nowSec,
      exp: nowSec + 600
    });
    const verified = await oidc.completeGoogleAuthentication({
      code: 'c3',
      codeVerifier: 'v1',
      expectedNonceHash
    });
    expect(verified.email).toBe('member@example.test');
  });
});

describe('3. Calendar validation, 3-day minimum, DST & Decimal pricing rules (YB-AUD-006 & YB-AUD-007)', () => {
  const dates = { startDate: '2027-03-12', endDate: '2027-03-15' };
  const options = { now: new Date('2026-12-01T16:00:00Z') };

  function quoteWithRules(rules: Partial<PricingRule>[], range = dates) {
    const prisma = {
      yacht: {
        findFirst: async () => ({
          id: 'boat-id',
          slug: 'boat',
          name: 'Boat',
          minCharterDays: 1,
          dayHireEst: 100,
          maxDayGuests: 6
        })
      },
      pricingRule: {
        findMany: async () =>
          rules.map((rule) => ({
            id: 'test-rule',
            name: 'Rule',
            minDays: null,
            maxDays: null,
            minGuests: null,
            percentageDelta: null,
            flatDeltaCents: null,
            startDate: null,
            endDate: null,
            daysOfWeek: [],
            ...rule
          }))
      }
    } as unknown as PrismaClient;

    return calculateAuthoritativeQuote(
      prisma,
      {
        yachtIdOrSlug: 'boat',
        adults: 4,
        children: 0,
        charterStyle: 'DAY',
        ...range
      },
      options
    );
  }

  it('classifies an impossible calendar date (2027-02-29) as a 400 BadRequestError', () => {
    expect(() => parseCalendarDate('2027-02-29')).toThrow(
      expect.objectContaining({ statusCode: 400 })
    );
  });

  it('enforces the 3-day minimum even when a vessel record stores a smaller minCharterDays', async () => {
    await expect(quoteWithRules([], { ...dates, endDate: '2027-03-14' })).rejects.toMatchObject({
      statusCode: 400
    });
  });

  it('counts weekend days accurately across Florida DST and preserves exact fractional-cent fees', async () => {
    const result = await quoteWithRules([
      { ruleType: 'WEEKEND', daysOfWeek: [0, 6], flatDeltaCents: 125 },
      { ruleType: 'TAX_FEE', flatDeltaCents: 37 }
    ]);
    expect([result.durationDays, result.weekendAdjustmentCents, result.taxCents, result.totalCents]).toEqual([
      3, 250, 37, 30287
    ]);
  });

  it('excludes TAX_FEE rules outside configured date windows and guest thresholds', async () => {
    const result = await quoteWithRules([
      { ruleType: 'TAX_FEE', minGuests: 5, flatDeltaCents: 200 },
      { ruleType: 'TAX_FEE', startDate: new Date('2027-03-15'), flatDeltaCents: 100 }
    ]);
    expect(result.taxCents).toBe(0);
  });

  it('sanitizes public availability conflict reasons so internal operator notes are not leaked', async () => {
    const prisma = {
      yacht: {
        findFirst: async () => ({
          id: 'boat-id',
          slug: 'boat',
          name: 'Boat',
          minCharterDays: 3
        })
      },
      booking: { findMany: async () => [] },
      availabilityBlock: {
        findMany: async () => [
          {
            startDate: new Date('2027-03-12T00:00:00Z'),
            endDate: new Date('2027-03-15T00:00:00Z'),
            blockType: 'BLACKOUT',
            reason: 'VIP private owner charter - confidential'
          }
        ]
      },
      maintenancePeriod: {
        findMany: async () => [
          {
            startDate: new Date('2027-03-12T00:00:00Z'),
            endDate: new Date('2027-03-15T00:00:00Z'),
            title: 'Internal engine warranty claim #9921'
          }
        ]
      }
    } as unknown as PrismaClient;

    const avail = await checkYachtAvailability(
      prisma,
      'boat',
      '2027-03-12',
      '2027-03-15',
      options
    );
    expect(avail.available).toBe(false);
    const serialized = JSON.stringify(avail.conflicts);
    expect(serialized).not.toContain('confidential');
    expect(serialized).not.toContain('#9921');
  });
});

describe('4. Multi-yacht refund accounting, enquiry ownership, booking state machine & admin guards (YB-AUD-001, 004, 005, 007)', () => {
  it('allocates partial and single-vessel refunds accurately on multi-yacht checkouts, enforces enquiry ownership, and guards admin actions', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yb-audit-multi-'));
    const webhookSecret = 'whsec_audit_multi_yacht_secret_2026';
    const stripeHelper = new Stripe('sk_test_dummy_webhook_signer');

    // Minimal relational store supporting multi-yacht checkout, refunds, enquiries, and admin routes
    const db: Record<string, any[]> = {
      roles: [],
      permissions: [],
      rolePermissions: [],
      adminUsers: [],
      adminSessions: [],
      customers: [],
      customerIdentities: [],
      customerSessions: [],
      emailOtpChallenges: [],
      passwordResetTokens: [],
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

    const now = new Date();
    const superRoleId = crypto.randomUUID();
    const refundPermId = crypto.randomUUID();
    const manageBookingsPermId = crypto.randomUUID();
    const writeCustomersPermId = crypto.randomUUID();
    const writeYachtsPermId = crypto.randomUUID();
    const manageUsersPermId = crypto.randomUUID();

    db.roles.push({ id: superRoleId, name: 'SUPER_ADMIN', description: 'Super Admin' });
    for (const [id, code] of [
      [refundPermId, 'payments:refund'],
      [manageBookingsPermId, 'bookings:manage'],
      [writeCustomersPermId, 'customers:write'],
      [writeYachtsPermId, 'yachts:write'],
      [manageUsersPermId, 'users:manage']
    ]) {
      db.permissions.push({ id, code, description: code });
      db.rolePermissions.push({ roleId: superRoleId, permissionId: id });
    }

    const adminId = crypto.randomUUID();
    const adminRawToken = crypto.randomBytes(32).toString('hex');
    const adminCsrf = crypto.randomBytes(24).toString('hex');
    db.adminUsers.push({
      id: adminId,
      email: 'admin@test.yatchbeast.store',
      username: 'admin_audit',
      fullName: 'Audit Super Admin',
      passwordHash: await hashPassword('AdminAuditPass!2026'),
      roleId: superRoleId,
      isActive: true
    });
    db.adminSessions.push({
      id: crypto.randomUUID(),
      adminUserId: adminId,
      tokenHash: sha256Hex(adminRawToken),
      csrfToken: adminCsrf,
      expiresAt: new Date(now.getTime() + 3600_000),
      revokedAt: null,
      createdAt: now
    });

    const clientId = crypto.randomUUID();
    const clientRawToken = crypto.randomBytes(32).toString('hex');
    const clientCsrf = crypto.randomBytes(24).toString('hex');
    db.customers.push({
      id: clientId,
      fullName: 'Original Verified Member',
      username: 'verified_member',
      email: 'verified@example.test',
      phone: '+13055550101',
      passwordHash: await hashPassword('MemberPass!2026'),
      emailVerified: true,
      emailVerifiedAt: now,
      isPrivateRelayEmail: false,
      accountStatus: 'ACTIVE',
      adminNotes: null,
      createdAt: now,
      updatedAt: now
    });
    db.customerIdentities.push({
      id: crypto.randomUUID(),
      customerId: clientId,
      provider: 'EMAIL',
      providerSubject: 'verified@example.test',
      providerEmail: 'verified@example.test',
      emailVerified: true
    });
    db.customerSessions.push({
      id: crypto.randomUUID(),
      customerId: clientId,
      tokenHash: sha256Hex(clientRawToken),
      csrfToken: clientCsrf,
      expiresAt: new Date(now.getTime() + 3600_000),
      revokedAt: null,
      createdAt: now
    });

    const catId = crypto.randomUUID();
    db.yachtCategories.push({ id: catId, slug: 'motor-yachts', name: 'Motor Yachts', sortOrder: 1 });
    const destId = crypto.randomUUID();
    db.destinations.push({
      id: destId,
      slug: 'miami',
      name: 'Miami, FL',
      displayName: 'Miami • Biscayne Bay',
      isActive: true,
      sortOrder: 1
    });

    const yachtAId = crypto.randomUUID();
    const yachtBId = crypto.randomUUID();
    db.yachts.push(
      {
        id: yachtAId,
        slug: 'azimut-fly-53',
        name: 'Azimut Fly 53',
        categoryId: catId,
        description: 'Luxury flybridge motor yacht.',
        baseBerths: 6,
        maxBerths: 6,
        maxDayGuests: null,
        dayHireEst: 4600,
        overnightHireEst: 5400,
        published3DayBase: null,
        minCharterDays: 3,
        lengthFt: 53,
        builder: 'Azimut',
        cabins: 3,
        crewCount: 2,
        isFeatured: true,
        isVisible: true,
        isArchived: false
      },
      {
        id: yachtBId,
        slug: 'lagoon-60',
        name: 'Lagoon 60',
        categoryId: catId,
        description: 'Luxury sailing catamaran.',
        baseBerths: 8,
        maxBerths: 8,
        maxDayGuests: null,
        dayHireEst: 5200,
        overnightHireEst: 6000,
        published3DayBase: null,
        minCharterDays: 3,
        lengthFt: 60,
        builder: 'Lagoon',
        cabins: 4,
        crewCount: 3,
        isFeatured: true,
        isVisible: true,
        isArchived: false
      }
    );

    const matches = (actual: any, cond: any): boolean => {
      if (cond === undefined) return true;
      if (cond === null || typeof cond !== 'object' || cond instanceof Date) {
        if (actual instanceof Date && cond instanceof Date) return actual.getTime() === cond.getTime();
        return actual === cond;
      }
      if ('equals' in cond) {
        return cond.mode === 'insensitive'
          ? String(actual ?? '').toLowerCase() === String(cond.equals ?? '').toLowerCase()
          : actual === cond.equals;
      }
      if ('in' in cond) return cond.in.includes(actual);
      if ('notIn' in cond) return !cond.notIn.includes(actual);
      if ('not' in cond) return actual !== cond.not;
      if ('gt' in cond) return actual != null && (actual instanceof Date ? actual.getTime() : actual) > (cond.gt instanceof Date ? cond.gt.getTime() : cond.gt);
      if ('lt' in cond) return actual != null && (actual instanceof Date ? actual.getTime() : actual) < (cond.lt instanceof Date ? cond.lt.getTime() : cond.lt);
      if ('lte' in cond) return actual != null && (actual instanceof Date ? actual.getTime() : actual) <= (cond.lte instanceof Date ? cond.lte.getTime() : cond.lte);
      return true;
    };

    const matchWhere = (table: string, row: any, where: any): boolean => {
      if (!where) return true;
      for (const [k, v] of Object.entries(where)) {
        if (v === undefined) continue;
        if (k === 'OR' && Array.isArray(v)) {
          if (!v.some((b) => matchWhere(table, row, b))) return false;
          continue;
        }
        if (table === 'payments' && k === 'bookings' && v && typeof v === 'object' && 'some' in v) {
          const bks = db.bookings.filter((b) => b.paymentId === row.id);
          if (!bks.some((b) => matchWhere('bookings', b, (v as any).some))) return false;
          continue;
        }
        if (!matches(row[k], v)) return false;
      }
      return true;
    };

    const hydrateBooking = (b: any): any => {
      const y = db.yachts.find((x) => x.id === b.yachtId);
      const d = db.destinations.find((x) => x.id === b.destinationId);
      const c = db.customers.find((x) => x.id === b.customerId);
      const p = b.paymentId ? db.payments.find((x) => x.id === b.paymentId) : null;
      return {
        ...structuredClone(b),
        yacht: y ? { ...structuredClone(y), category: db.yachtCategories[0], images: [] } : null,
        destination: d ? structuredClone(d) : null,
        customer: c
          ? {
              ...structuredClone(c),
              identities: db.customerIdentities.filter((i) => i.customerId === c.id)
            }
          : null,
        services: [],
        payment: p
          ? {
              ...structuredClone(p),
              bookings: db.bookings.filter((x) => x.paymentId === p.id).map((x) => structuredClone(x))
            }
          : null
      };
    };

    const hydratePayment = (p: any): any => ({
      ...structuredClone(p),
      customer: structuredClone(db.customers.find((c) => c.id === p.customerId)),
      refunds: structuredClone(db.paymentRefunds.filter((r) => r.paymentId === p.id)),
      bookings: db.bookings.filter((b) => b.paymentId === p.id).map(hydrateBooking)
    });

    const mockPrisma: any = {
      $connect: async () => {},
      $disconnect: async () => {},
      $queryRaw: async () => [{ ok: 1 }],
      $transaction: async (arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(mockPrisma)),
      adminSession: {
        findUnique: async ({ where }: any) => {
          const s = db.adminSessions.find((x) => matchWhere('adminSessions', x, where));
          if (!s) return null;
          const u = db.adminUsers.find((a) => a.id === s.adminUserId)!;
          const r = db.roles.find((rl) => rl.id === u.roleId)!;
          const perms = db.rolePermissions
            .filter((rp) => rp.roleId === r.id)
            .map((rp) => ({ permission: db.permissions.find((pm) => pm.id === rp.permissionId)! }));
          return { ...structuredClone(s), adminUser: { ...structuredClone(u), role: { ...r, permissions: perms } } };
        }
      },
      adminUser: {
        findUnique: async ({ where }: any) => {
          const u = db.adminUsers.find((x) => matchWhere('adminUsers', x, where));
          if (!u) return null;
          return { ...structuredClone(u), role: db.roles.find((r) => r.id === u.roleId) };
        }
      },
      customerSession: {
        findUnique: async ({ where }: any) => {
          const s = db.customerSessions.find((x) => matchWhere('customerSessions', x, where));
          if (!s) return null;
          return { ...structuredClone(s), customer: structuredClone(db.customers.find((c) => c.id === s.customerId)) };
        },
        updateMany: async ({ where, data }: any) => {
          const list = db.customerSessions.filter((x) => matchWhere('customerSessions', x, where));
          list.forEach((x) => Object.assign(x, data));
          return { count: list.length };
        }
      },
      emailOtpChallenge: {
        updateMany: async ({ where, data }: any) => {
          const list = db.emailOtpChallenges.filter((x) => matchWhere('emailOtpChallenges', x, where));
          list.forEach((x) => Object.assign(x, data));
          return { count: list.length };
        }
      },
      passwordResetToken: {
        updateMany: async ({ where, data }: any) => {
          const list = db.passwordResetTokens.filter((x) => matchWhere('passwordResetTokens', x, where));
          list.forEach((x) => Object.assign(x, data));
          return { count: list.length };
        }
      },
      customer: {
        findUnique: async ({ where }: any) => {
          const c = db.customers.find((x) => matchWhere('customers', x, where));
          return c ? { ...structuredClone(c), identities: db.customerIdentities.filter((i) => i.customerId === c.id) } : null;
        },
        findFirst: async ({ where }: any) => {
          const c = db.customers.find((x) => matchWhere('customers', x, where));
          return c ? structuredClone(c) : null;
        },
        update: async ({ where, data }: any) => {
          const c = db.customers.find((x) => matchWhere('customers', x, where))!;
          Object.assign(c, data);
          return structuredClone(c);
        },
        upsert: async ({ where, update, create }: any) => {
          let c = db.customers.find((x) => matchWhere('customers', x, where));
          if (c) {
            Object.assign(c, update);
          } else {
            c = {
              id: crypto.randomUUID(),
              username: null,
              passwordHash: null,
              emailVerified: false,
              accountStatus: 'ACTIVE',
              ...create
            };
            db.customers.push(c);
          }
          return { ...structuredClone(c), identities: db.customerIdentities.filter((i) => i.customerId === c.id) };
        }
      },
      yacht: {
        findFirst: async ({ where }: any) => {
          const y = db.yachts.find((x) => matchWhere('yachts', x, where));
          return y ? { ...structuredClone(y), category: db.yachtCategories[0], images: [], destinations: [] } : null;
        },
        findUnique: async ({ where }: any) => mockPrisma.yacht.findFirst({ where })
      },
      destination: {
        findFirst: async ({ where }: any) =>
          structuredClone(db.destinations.find((d) => matchWhere('destinations', d, where)) ?? null)
      },
      pricingRule: { findMany: async () => [] },
      additionalService: { findMany: async () => [] },
      availabilityBlock: { findMany: async () => [], findFirst: async () => null },
      maintenancePeriod: { findMany: async () => [], findFirst: async () => null },
      payment: {
        create: async ({ data }: any) => {
          const row = {
            amountReceivedCents: 0,
            amountRefundedCents: 0,
            reconciliationRequired: false,
            reconciliationReason: null,
            receiptSentAt: null,
            paidAt: null,
            cancelledAt: null,
            createdAt: new Date(),
            ...data
          };
          db.payments.push(row);
          return hydratePayment(row);
        },
        findUnique: async ({ where }: any) => {
          const p = db.payments.find((x) => matchWhere('payments', x, where));
          return p ? hydratePayment(p) : null;
        },
        findUniqueOrThrow: async ({ where }: any) => (await mockPrisma.payment.findUnique({ where }))!,
        findFirst: async ({ where }: any) => {
          const p = db.payments.find((x) => matchWhere('payments', x, where));
          return p ? hydratePayment(p) : null;
        },
        findMany: async ({ where }: any) =>
          db.payments.filter((x) => matchWhere('payments', x, where)).map(hydratePayment),
        update: async ({ where, data }: any) => {
          const p = db.payments.find((x) => matchWhere('payments', x, where))!;
          Object.assign(p, data);
          return hydratePayment(p);
        },
        updateMany: async ({ where, data }: any) => {
          const list = db.payments.filter((x) => matchWhere('payments', x, where));
          list.forEach((p) => Object.assign(p, data));
          return { count: list.length };
        }
      },
      paymentRefund: {
        findUnique: async ({ where }: any) =>
          structuredClone(db.paymentRefunds.find((r) => matchWhere('paymentRefunds', r, where)) ?? null),
        create: async ({ data }: any) => {
          const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
          db.paymentRefunds.push(row);
          return structuredClone(row);
        },
        upsert: async ({ where, update, create }: any) => {
          const ex = db.paymentRefunds.find((r) => matchWhere('paymentRefunds', r, where));
          if (ex) {
            Object.assign(ex, update);
            return structuredClone(ex);
          }
          return mockPrisma.paymentRefund.create({ data: create });
        }
      },
      stripeWebhookEvent: {
        findUnique: async ({ where }: any) =>
          structuredClone(db.stripeWebhookEvents.find((e) => matchWhere('stripeWebhookEvents', e, where)) ?? null),
        create: async ({ data }: any) => {
          const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
          db.stripeWebhookEvents.push(row);
          return structuredClone(row);
        },
        update: async ({ where, data }: any) => {
          const e = db.stripeWebhookEvents.find((x) => matchWhere('stripeWebhookEvents', x, where))!;
          Object.assign(e, data);
          return structuredClone(e);
        }
      },
      booking: {
        findUnique: async ({ where }: any) => {
          const b = db.bookings.find((x) => matchWhere('bookings', x, where));
          return b ? hydrateBooking(b) : null;
        },
        findUniqueOrThrow: async ({ where }: any) => (await mockPrisma.booking.findUnique({ where }))!,
        findFirst: async ({ where }: any) => {
          const b = db.bookings.find((x) => matchWhere('bookings', x, where));
          return b ? hydrateBooking(b) : null;
        },
        findMany: async ({ where }: any) =>
          db.bookings.filter((x) => matchWhere('bookings', x, where)).map(hydrateBooking),
        create: async ({ data }: any) => {
          const { services, statusHistory, ...scalar } = data;
          const row = {
            id: scalar.id ?? crypto.randomUUID(),
            amountPaidCents: 0,
            amountRefundedCents: 0,
            paymentId: null,
            holdExpiresAt: null,
            createdAt: new Date(Date.now() + db.bookings.length),
            ...scalar
          };
          db.bookings.push(row);
          return hydrateBooking(row);
        },
        update: async ({ where, data }: any) => {
          const b = db.bookings.find((x) => matchWhere('bookings', x, where))!;
          Object.assign(b, data);
          return hydrateBooking(b);
        },
        updateMany: async ({ where, data }: any) => {
          const list = db.bookings.filter((x) => matchWhere('bookings', x, where));
          list.forEach((b) => Object.assign(b, data));
          return { count: list.length };
        }
      },
      bookingStatusHistory: {
        create: async ({ data }: any) => {
          db.bookingStatusHistory.push({ id: crypto.randomUUID(), createdAt: new Date(), ...data });
          return {};
        }
      },
      notification: {
        create: async ({ data }: any) => {
          const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
          db.notifications.push(row);
          return row;
        },
        update: async ({ where, data }: any) => {
          const n = db.notifications.find((x) => x.id === where.id)!;
          Object.assign(n, data);
          return n;
        }
      },
      auditLog: {
        create: async ({ data }: any) => {
          db.auditLogs.push({ id: crypto.randomUUID(), createdAt: new Date(), ...data });
          return {};
        }
      }
    };

    const intents = new Map<string, NormalizedStripePaymentIntent>();
    const stripeGateway: StripeGateway = {
      isConfigured: () => true,
      isWebhookConfigured: () => true,
      getPublishableKey: () => 'pk_test_audit',
      createPaymentIntent: async (params: CreatePaymentIntentParams) => {
        const id = `pi_audit_${crypto.randomBytes(6).toString('hex')}`;
        const pi: NormalizedStripePaymentIntent = {
          id,
          status: 'requires_payment_method',
          amount: params.amountCents,
          amountReceived: 0,
          currency: 'usd',
          clientSecret: `${id}_secret_test`,
          latestChargeId: 'ch_audit_1',
          paymentMethodBrand: 'visa',
          paymentMethodLast4: '4242',
          lastErrorCode: null,
          lastErrorMessage: null,
          metadata: params.metadata
        };
        intents.set(id, pi);
        return structuredClone(pi);
      },
      retrievePaymentIntent: async (id: string) => structuredClone(intents.get(id)!),
      cancelPaymentIntent: async (id: string) => {
        const pi = intents.get(id);
        if (!pi) return null;
        if (pi.status !== 'succeeded') pi.status = 'canceled';
        return structuredClone(pi);
      },
      createRefund: async (params: CreateRefundParams): Promise<NormalizedStripeRefund> => {
        const pi = intents.get(params.paymentIntentId)!;
        return {
          id: `re_audit_${crypto.randomBytes(6).toString('hex')}`,
          paymentIntentId: pi.id,
          amount: params.amountCents ?? pi.amountReceived,
          currency: 'usd',
          status: 'succeeded',
          reason: params.reason ?? null
        };
      },
      constructWebhookEvent: (rawBody: Buffer, sig: string) =>
        Stripe.webhooks.constructEvent(rawBody, sig, webhookSecret)
    };

    const testEnv = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:5432/db_yatchbeast_test',
      SESSION_SECRET: baseEnv.SESSION_SECRET,
      COOKIE_SECURE: 'false',
      UPLOAD_DIR: tempDir,
      STRIPE_PUBLISHABLE_KEY: 'pk_test_audit',
      STRIPE_SECRET_KEY: 'sk_test_audit',
      STRIPE_WEBHOOK_SECRET: webhookSecret,
      ENABLE_SWAGGER: 'false'
    });

    app = await buildApp({
      env: testEnv,
      prisma: mockPrisma as unknown as PrismaClient,
      stripeGateway
    });
    await app.ready();

    try {
      const dStart = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
      const dEnd = new Date(Date.now() + 23 * 86_400_000).toISOString().slice(0, 10);

      // A. Unauthenticated enquiry attempting to spoof verified customer email -> 403 & profile preserved!
      const spoofEnquiry = await app.inject({
        method: 'POST',
        url: '/api/v1/bookings',
        payload: {
          yacht: 'azimut-fly-53',
          destination: 'Miami, FL',
          startDate: dStart,
          endDate: dEnd,
          adults: 4,
          children: 0,
          charterStyle: 'DAY',
          fullName: 'Attacker Overwrite Name',
          email: 'verified@example.test',
          phone: '+19999999999'
        }
      });
      expect(spoofEnquiry.statusCode).toBe(403);
      expect(db.customers.find((c) => c.id === clientId)!.fullName).toBe('Original Verified Member');

      // B. Price-change guard (`reviewedTotalCents` mismatch -> 409 Conflict)
      const items = [
        {
          cartItemId: 'item_a',
          yacht: 'azimut-fly-53',
          destination: 'Miami, FL',
          startDate: dStart,
          endDate: dEnd,
          departureTime: '09:00',
          returnTime: '17:00',
          adults: 4,
          children: 0,
          charterStyle: 'DAY'
        },
        {
          cartItemId: 'item_b',
          yacht: 'lagoon-60',
          destination: 'Miami, FL',
          startDate: dStart,
          endDate: dEnd,
          departureTime: '09:00',
          returnTime: '17:00',
          adults: 4,
          children: 0,
          charterStyle: 'DAY'
        }
      ];

      const staleTotalAttempt = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/session',
        cookies: { [CLIENT_COOKIE_NAME]: clientRawToken },
        headers: { 'x-csrf-token': clientCsrf },
        payload: {
          firstName: 'Original',
          lastName: 'Member',
          email: 'verified@example.test',
          phone: '+13055550101',
          billingDetails: { firstName: 'Original', lastName: 'Member', country: 'US', postalCode: '33139' },
          items,
          reviewedTotalCents: 1_000_000, // Stale total (actual is $13,800 + $15,600 = $29,400 = 2,940,000)
          termsAccepted: true
        }
      });
      expect(staleTotalAttempt.statusCode).toBe(409);

      // C. Create valid 2-yacht checkout ($29,400 total) and confirm payment
      const chkRes = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/session',
        cookies: { [CLIENT_COOKIE_NAME]: clientRawToken },
        headers: { 'x-csrf-token': clientCsrf },
        payload: {
          firstName: 'Original',
          lastName: 'Member',
          email: 'verified@example.test',
          phone: '+13055550101',
          billingDetails: { firstName: 'Original', lastName: 'Member', country: 'US', postalCode: '33139' },
          items,
          reviewedTotalCents: 2_940_000,
          termsAccepted: true
        }
      });
      expect(chkRes.statusCode).toBe(201);
      const chk = chkRes.json().data;
      expect(chk.amountCents).toBe(2_940_000);
      const piId = chk.clientSecret.split('_secret_')[0];
      intents.get(piId)!.status = 'succeeded';
      intents.get(piId)!.amountReceived = 2_940_000;

      const verifyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/session/${chk.checkoutId}/verify`,
        cookies: { [CLIENT_COOKIE_NAME]: clientRawToken },
        headers: { 'x-csrf-token': clientCsrf },
        payload: {}
      });
      expect(verifyRes.statusCode).toBe(200);
      expect(verifyRes.json().data.confirmed).toBe(true);

      const bookingAId = chk.bookings[0].id; // Azimut Fly 53 ($13,800 = 1,380,000)
      const bookingBId = chk.bookings[1].id; // Lagoon 60 ($15,600 = 1,560,000)

      // Trying to cancel a paid booking via generic status PATCH -> blocked with 409!
      const bypassCancel = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/bookings/${bookingBId}`,
        cookies: { [ADMIN_COOKIE_NAME]: adminRawToken },
        headers: { 'x-csrf-token': adminCsrf },
        payload: { status: 'CANCELLED', reason: 'Attempt to skip Stripe refund' }
      });
      expect(bypassCancel.statusCode).toBe(409);

      // D. Partial refund ($2,000) on Booking B ONLY -> Booking A stays 0 refunded & SUCCEEDED!
      const partRef = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/bookings/${bookingBId}/refund`,
        cookies: { [ADMIN_COOKIE_NAME]: adminRawToken },
        headers: { 'x-csrf-token': adminCsrf },
        payload: { amountCents: 200_000, reason: 'Marina dockage adjustment on Lagoon 60' }
      });
      expect(partRef.statusCode).toBe(200);
      const partRefId = partRef.json().data.refund.stripeRefundId;

      expect(db.bookings.find((b) => b.id === bookingAId)!.amountRefundedCents).toBe(0);
      expect(db.bookings.find((b) => b.id === bookingAId)!.paymentStatus).toBe('SUCCEEDED');
      expect(db.bookings.find((b) => b.id === bookingBId)!.amountRefundedCents).toBe(200_000);
      expect(db.bookings.find((b) => b.id === bookingBId)!.paymentStatus).toBe('PARTIALLY_REFUNDED');
      expect(db.bookings.find((b) => b.id === bookingBId)!.status).toBe('CONFIRMED');

      // Duplicate `charge.refunded` webhook for that exact $2,000 refund -> MUST NOT clobber Booking A!
      const whPayload1 = JSON.stringify({
        id: 'evt_audit_dup_refund_1',
        object: 'event',
        type: 'charge.refunded',
        livemode: false,
        data: {
          object: {
            id: 'ch_audit_1',
            object: 'charge',
            payment_intent: piId,
            amount: 2_940_000,
            amount_refunded: 200_000,
            currency: 'usd',
            refunds: { data: [{ id: partRefId, amount: 200_000, metadata: { bookingId: bookingBId } }] }
          }
        }
      });
      const whSig1 = stripeHelper.webhooks.generateTestHeaderString({
        payload: whPayload1,
        secret: webhookSecret
      });
      const whRes1 = await app.inject({
        method: 'POST',
        url: '/api/v1/webhooks/stripe',
        headers: { 'content-type': 'application/json', 'stripe-signature': whSig1 },
        payload: whPayload1
      });
      expect(whRes1.statusCode).toBe(200);
      expect(db.bookings.find((b) => b.id === bookingAId)!.amountRefundedCents).toBe(0);
      expect(db.bookings.find((b) => b.id === bookingBId)!.amountRefundedCents).toBe(200_000);

      // E. Omitting `amountCents` on Booking B refunds ONLY Booking B's remaining $13,600 (1,360,000) & cancels ONLY Booking B!
      const fullBookingBRef = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/bookings/${bookingBId}/refund`,
        cookies: { [ADMIN_COOKIE_NAME]: adminRawToken },
        headers: { 'x-csrf-token': adminCsrf },
        payload: { reason: 'Cancel Lagoon 60 while keeping Azimut Fly 53 active' }
      });
      expect(fullBookingBRef.statusCode).toBe(200);
      expect(fullBookingBRef.json().data.payment.status).toBe('PARTIALLY_REFUNDED');
      expect(fullBookingBRef.json().data.payment.amountRefundedCents).toBe(1_560_000);

      const bkAAfter = db.bookings.find((b) => b.id === bookingAId)!;
      const bkBAfter = db.bookings.find((b) => b.id === bookingBId)!;
      expect(bkAAfter.status).toBe('CONFIRMED');
      expect(bkAAfter.paymentStatus).toBe('SUCCEEDED');
      expect(bkAAfter.amountRefundedCents).toBe(0);

      expect(bkBAfter.status).toBe('CANCELLED');
      expect(bkBAfter.paymentStatus).toBe('REFUNDED');
      expect(bkBAfter.amountRefundedCents).toBe(1_560_000);
      expect(bkAAfter.amountRefundedCents + bkBAfter.amountRefundedCents).toBe(1_560_000);

      // F. Admin self-disable guard, unsafe yacht URL guard, and customer suspension session revocation
      const selfDisable = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${adminId}`,
        cookies: { [ADMIN_COOKIE_NAME]: adminRawToken },
        headers: { 'x-csrf-token': adminCsrf },
        payload: { isActive: false }
      });
      expect(selfDisable.statusCode).toBe(400);

      const unsafeYachtUrl = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/yachts',
        cookies: { [ADMIN_COOKIE_NAME]: adminRawToken },
        headers: { 'x-csrf-token': adminCsrf },
        payload: {
          slug: 'xss-yacht-test',
          name: 'XSS Yacht Test',
          categorySlugOrId: 'motor-yachts',
          description: 'Testing strict URL protocol validation.',
          baseBerths: 4,
          maxBerths: 4,
          specUrl: 'javascript:alert(1)'
        }
      });
      expect(unsafeYachtUrl.statusCode).toBe(400);

      const suspendCustomer = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/customers/${clientId}`,
        cookies: { [ADMIN_COOKIE_NAME]: adminRawToken },
        headers: { 'x-csrf-token': adminCsrf },
        payload: { accountStatus: 'SUSPENDED' }
      });
      expect(suspendCustomer.statusCode).toBe(200);
      expect(db.customerSessions.find((s) => s.customerId === clientId)!.revokedAt).not.toBeNull();
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('5. Frontend display escaping & cart validation helpers (YB-AUD-005 & YB-AUD-006)', () => {
  it('escapes HTML special characters and validates dates, guest bounds, and duplicate cart saves', () => {
    expect(escapeHtml(`<img src=x onerror="alert('xss')">`)).toBe(
      '&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;'
    );
    expect(sanitizeCustomerFacingNote('Updated to APPROVED via Admin Console')).toBeNull();
    expect(sanitizeCustomerFacingNote('Approved by admin@yatchbeast.store')).toBeNull();
    expect(sanitizeCustomerFacingNote('SUPER_ADMIN override note')).toBeNull();
    expect(sanitizeCustomerFacingNote('Dockage confirmed at Pier 4 South.')).toBe(
      'Dockage confirmed at Pier 4 South.'
    );
    expect(feCalcDays('2027-02-29', '2027-03-03')).toBe(0);
    expect(feCalcDays('2027-03-10', '2027-03-13')).toBe(3);

    const badGuests = validateTripPlan(
      {
        slug: 'azimut-s7',
        name: 'Azimut S7',
        category: 'Motor Yachts',
        baseBerths: 6,
        maxBerths: 8,
        dayHireEst: 7200,
        overnightHireEst: 8000,
        published3DayBase: 24000
      },
      'Miami, FL',
      '2028-05-10',
      '2028-05-13',
      0,
      2,
      'day'
    );
    expect(badGuests.valid).toBe(false);

    const store = new Map<string, string>();
    (globalThis as any).window = { dispatchEvent: () => true };
    (globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v)
    };
    const tripInput = {
      vesselSlug: 'azimut-s7',
      vesselName: 'Azimut S7',
      category: 'Motor Yachts',
      destination: 'Miami, FL',
      startDate: '2028-05-10',
      endDate: '2028-05-13',
      durationDays: 3,
      adults: 4,
      children: 0,
      totalGuests: 4,
      charterStyle: 'overnight' as const,
      estimatedTotal: 24000,
      status: 'estimated' as const
    };
    const first = saveTrip(tripInput);
    const second = saveTrip(tripInput);
    expect(second.id).toBe(first.id);
    expect(JSON.parse(store.get('beast_yatch_cart_v1')!)).toHaveLength(1);
    delete (globalThis as any).window;
    delete (globalThis as any).localStorage;
  });
});
