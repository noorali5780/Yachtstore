import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import { buildApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { seedDatabase } from '../prisma/seed.js';
import { hashPassword } from '../src/utils/crypto.js';
import { ADMIN_COOKIE_NAME, CLIENT_COOKIE_NAME } from '../src/plugins/auth.js';
import { GOOGLE_STATE_COOKIE } from '../src/modules/auth/auth.routes.js';
import type { FetchLike } from '../src/modules/notifications/notifications.service.js';
import type { FastifyInstance } from 'fastify';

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

describe('YatchBeast Production Backend — Comprehensive Integration Suite', () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let tempUploadDir: string;

  let superAdminCookie = '';
  let superAdminCsrf = '';
  let operatorCookie = '';
  let operatorCsrf = '';

  // Ephemeral RSA-2048 signing keys for real cryptographic Google OIDC JWT verification
  const googleKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const wrongKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

  const googlePublicJwk = {
    ...(googleKeys.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    kid: 'google-test-kid-1',
    alg: 'RS256',
    use: 'sig'
  };

  interface CapturedResendEmail {
    from: string;
    to: string[];
    subject: string;
    text: string;
    html?: string;
    authHeader: string;
  }

  const capturedEmails: CapturedResendEmail[] = [];
  const queuedGoogleTokens = new Map<string, string>();

  function signTestJwt(
    privateKey: crypto.KeyObject,
    kid: string,
    claims: Record<string, unknown>
  ): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })).toString(
      'base64url'
    );
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = crypto
      .sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey)
      .toString('base64url');
    return `${header}.${payload}.${sig}`;
  }

  function extractLastOtpFor(email: string): string {
    for (let i = capturedEmails.length - 1; i >= 0; i--) {
      const msg = capturedEmails[i];
      if (msg.to.includes(email.toLowerCase())) {
        const m = msg.text.match(/Verification Code:\s*(\d{6})/);
        if (m) return m[1];
      }
    }
    throw new Error(`No captured OTP email found for ${email}`);
  }

  function extractLastResetTokenFor(email: string): string {
    for (let i = capturedEmails.length - 1; i >= 0; i--) {
      const msg = capturedEmails[i];
      if (msg.to.includes(email.toLowerCase())) {
        const m = msg.text.match(/[?&]token=([A-Za-z0-9_-]+)/);
        if (m) return decodeURIComponent(m[1]);
      }
    }
    throw new Error(`No captured password reset email found for ${email}`);
  }

  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input);

    if (url === 'https://api.resend.com/emails') {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const parsedBody = JSON.parse(String(init?.body ?? '{}'));
      capturedEmails.push({
        from: parsedBody.from,
        to: parsedBody.to,
        subject: parsedBody.subject,
        text: parsedBody.text,
        html: parsedBody.html,
        authHeader: headers.Authorization || headers.authorization || ''
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: `resend_msg_${capturedEmails.length}` }),
        text: async () => JSON.stringify({ id: `resend_msg_${capturedEmails.length}` })
      };
    }

    if (url === 'https://www.googleapis.com/oauth2/v3/certs') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ keys: [googlePublicJwk] }),
        text: async () => JSON.stringify({ keys: [googlePublicJwk] })
      };
    }

    if (url === 'https://oauth2.googleapis.com/token') {
      const params = new URLSearchParams(String(init?.body ?? ''));
      const code = params.get('code') || '';
      const idToken = queuedGoogleTokens.get(code);
      if (!idToken) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ error: 'invalid_grant' }),
          text: async () => '{"error":"invalid_grant"}'
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: 'google_access_token_test',
          token_type: 'Bearer',
          expires_in: 3600,
          id_token: idToken
        }),
        text: async () => JSON.stringify({ id_token: idToken })
      };
    }

    throw new Error(`Unexpected external fetch in test suite: ${url}`);
  };

  const testDbUrl = process.env.TEST_DATABASE_URL;

  beforeAll(async () => {
    if (!testDbUrl || !testDbUrl.includes('test')) {
      throw new Error(
        'Refusing to run integration tests without an isolated TEST_DATABASE_URL containing "test".'
      );
    }

    tempUploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yb-uploads-test-'));
    prisma = new PrismaClient({ datasources: { db: { url: testDbUrl } } });
    await prisma.$connect();

    // Clean isolated test database tables before seeding
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        stripe_webhook_events,
        payment_refunds,
        notifications,
        booking_services,
        booking_status_history,
        bookings,
        payments,
        availability_blocks,
        maintenance_periods,
        pricing_rules,
        additional_services,
        yacht_images,
        yacht_amenities,
        yacht_destinations,
        yachts,
        yacht_categories,
        amenities,
        destinations,
        oauth_state_challenges,
        password_reset_tokens,
        email_otp_challenges,
        customer_identities,
        customer_sessions,
        customers,
        audit_logs,
        admin_sessions,
        admin_users,
        role_permissions,
        permissions,
        roles,
        app_settings
      RESTART IDENTITY CASCADE;
    `);

    await seedDatabase(prisma);

    // Create test SUPER_ADMIN and OPERATOR accounts
    const superRole = await prisma.role.findUniqueOrThrow({ where: { name: 'SUPER_ADMIN' } });
    const operatorRole = await prisma.role.findUniqueOrThrow({ where: { name: 'OPERATOR' } });

    await prisma.adminUser.create({
      data: {
        email: 'superadmin@test.yatchbeast.store',
        username: 'superadmin_test',
        fullName: 'Test Super Admin',
        passwordHash: await hashPassword('StrongAdminPass!2026'),
        roleId: superRole.id,
        isActive: true
      }
    });

    await prisma.adminUser.create({
      data: {
        email: 'operator@test.yatchbeast.store',
        username: 'operator_test',
        fullName: 'Test Charter Operator',
        passwordHash: await hashPassword('OperatorPass!2026'),
        roleId: operatorRole.id,
        isActive: true
      }
    });

    const env = loadEnv({
      NODE_ENV: 'test',
      PORT: '3000',
      HOST: '127.0.0.1',
      APP_ORIGIN: 'https://yatchbeast.store',
      CORS_ORIGINS: 'https://yatchbeast.store',
      DATABASE_URL: testDbUrl,
      SESSION_SECRET: 'test_session_secret_at_least_32_characters_long_0123456789',
      COOKIE_SECURE: 'false',
      UPLOAD_DIR: tempUploadDir,
      MAX_UPLOAD_SIZE_MB: '5',
      EMAIL_PROVIDER: 'resend',
      RESEND_API_KEY: 're_test_mock_key_not_real',
      AUTH_EMAIL_DOMAIN: 'auth.yatchbeast.store',
      AUTH_EMAIL_FROM: 'Beast YATCH <no-reply@auth.yatchbeast.store>',
      GOOGLE_CLIENT_ID: 'test-google-client-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
      GOOGLE_REDIRECT_URI: 'https://yatchbeast.store/api/v1/auth/google/callback',
      ENABLE_SWAGGER: 'true'
    });

    app = await buildApp({ env, prisma, fetchImpl: mockFetch });
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (prisma) await prisma.$disconnect();
    if (tempUploadDir) await fs.rm(tempUploadDir, { recursive: true, force: true });
  });

  it('1. Health check reports database connectivity', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.status).toBe('ok');
    expect(body.data.database).toBe('connected');
  });

  it('2. Public yacht listings & filtering return seeded 50-vessel catalog', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/yachts?pageSize=60' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.meta.total).toBe(50);
    expect(body.data).toHaveLength(50);
    expect(body.data[0].images.length).toBeGreaterThanOrEqual(3);

    const catRes = await app.inject({
      method: 'GET',
      url: '/api/v1/yachts?category=Superyachts'
    });
    expect(catRes.statusCode).toBe(200);
    expect(catRes.json().data).toHaveLength(1);
    expect(catRes.json().data[0].slug).toBe('azimut-magellano-25m');
  });

  it('3. Yacht detail retrieval works by slug and UUID and returns 404 for unknown', async () => {
    const bySlug = await app.inject({ method: 'GET', url: '/api/v1/yachts/azimut-s7' });
    expect(bySlug.statusCode).toBe(200);
    const s7 = bySlug.json().data;
    expect(s7.name).toBe('Azimut S7');
    expect(s7.published3DayBase).toBe(24000);

    const byUuid = await app.inject({ method: 'GET', url: `/api/v1/yachts/${s7.id}` });
    expect(byUuid.statusCode).toBe(200);
    expect(byUuid.json().data.slug).toBe('azimut-s7');

    const missing = await app.inject({ method: 'GET', url: '/api/v1/yachts/non-existent-vessel' });
    expect(missing.statusCode).toBe(404);
  });

  it('4. Authentication & CSRF protection enforce HTTP-only session and token checks', async () => {
    // Reject bad password
    const badLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'superadmin_test', password: 'WrongPassword!' }
    });
    expect(badLogin.statusCode).toBe(401);

    // Login superadmin
    const goodLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'superadmin_test', password: 'StrongAdminPass!2026' }
    });
    expect(goodLogin.statusCode).toBe(200);
    const setCookie = goodLogin.headers['set-cookie'];
    expect(String(setCookie)).toContain('HttpOnly');
    superAdminCookie = extractCookieValue(setCookie, ADMIN_COOKIE_NAME);
    superAdminCsrf = goodLogin.json().data.csrfToken;
    expect(superAdminCookie.length).toBeGreaterThan(32);
    expect(superAdminCsrf.length).toBeGreaterThan(16);

    // Login operator
    const opLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'operator@test.yatchbeast.store', password: 'OperatorPass!2026' }
    });
    expect(opLogin.statusCode).toBe(200);
    operatorCookie = extractCookieValue(opLogin.headers['set-cookie'], ADMIN_COOKIE_NAME);
    operatorCsrf = opLogin.json().data.csrfToken;

    // Verify /me
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie }
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().data.admin.role).toBe('SUPER_ADMIN');
  });

  it('5. Authorization & RBAC block unauthenticated and under-privileged requests', async () => {
    // Unauthenticated admin access -> 401
    const unauth = await app.inject({ method: 'GET', url: '/api/v1/admin/dashboard' });
    expect(unauth.statusCode).toBe(401);

    // Missing CSRF header on mutating request -> 403
    const missingCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/pricing',
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie },
      payload: { name: 'Test Rule', ruleType: 'WEEKEND', daysOfWeek: [5, 6], percentageDelta: 10 }
    });
    expect(missingCsrf.statusCode).toBe(403);

    // Operator lacks yachts:write and users:manage -> 403
    const opCreateYacht = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/yachts',
      cookies: { [ADMIN_COOKIE_NAME]: operatorCookie },
      headers: { 'x-csrf-token': operatorCsrf },
      payload: {
        slug: 'unauthorized-yacht',
        name: 'Unauthorized Yacht',
        categorySlugOrId: 'motorboats',
        description: 'Should not be permitted for operator role.',
        baseBerths: 2,
        maxBerths: 2
      }
    });
    expect(opCreateYacht.statusCode).toBe(403);

    const opListUsers = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/users',
      cookies: { [ADMIN_COOKIE_NAME]: operatorCookie }
    });
    expect(opListUsers.statusCode).toBe(403);
  });

  it('6. Pricing engine enforces whole-vessel rates, Azimut S7 3-day base, guest fit, and rules', async () => {
    const start = futureDateStr(14);
    const end3 = futureDateStr(17); // 3 days

    // 4 vs 6 guests whole-vessel day rate match
    const q4 = await app.inject({
      method: 'GET',
      url: `/api/v1/pricing/quote?yacht=azimut-fly-53&startDate=${start}&endDate=${end3}&adults=4&children=0&charterStyle=DAY`
    });
    const q6 = await app.inject({
      method: 'GET',
      url: `/api/v1/pricing/quote?yacht=azimut-fly-53&startDate=${start}&endDate=${end3}&adults=4&children=2&charterStyle=DAY`
    });
    expect(q4.statusCode).toBe(200);
    expect(q6.statusCode).toBe(200);
    expect(q4.json().data.totalCents).toBe(4600 * 3 * 100);
    expect(q6.json().data.totalCents).toBe(q4.json().data.totalCents);
    expect(q6.json().data.pricingStatus).toBe('ESTIMATED');

    // Day party of 8 within 12-guest USCG limit -> autonomous ESTIMATED; >12 -> 400 capacity block
    const q8Day = await app.inject({
      method: 'GET',
      url: `/api/v1/pricing/quote?yacht=azimut-fly-53&startDate=${start}&endDate=${end3}&adults=8&children=0&charterStyle=DAY`
    });
    expect(q8Day.statusCode).toBe(200);
    expect(q8Day.json().data.pricingStatus).toBe('ESTIMATED');
    expect(q8Day.json().data.totalCents).toBe(4600 * 3 * 100);

    const q14Day = await app.inject({
      method: 'GET',
      url: `/api/v1/pricing/quote?yacht=azimut-fly-53&startDate=${start}&endDate=${end3}&adults=14&children=0&charterStyle=DAY`
    });
    expect(q14Day.statusCode).toBe(400);

    // Azimut S7 3-day overnight published base ($24,000)
    const s7Quote = await app.inject({
      method: 'GET',
      url: `/api/v1/pricing/quote?yacht=azimut-s7&startDate=${start}&endDate=${end3}&adults=4&children=0&charterStyle=OVERNIGHT`
    });
    expect(s7Quote.statusCode).toBe(200);
    expect(s7Quote.json().data.baseRateCents).toBe(24000 * 100);

    // Convertible layout berths (Sunseeker Predator 55: base 4, max 6) -> 6 overnight guests = autonomous ESTIMATED, 8 = 400
    const pred6 = await app.inject({
      method: 'GET',
      url: `/api/v1/pricing/quote?yacht=sunseeker-predator-55&startDate=${start}&endDate=${end3}&adults=6&charterStyle=OVERNIGHT`
    });
    expect(pred6.statusCode).toBe(200);
    expect(pred6.json().data.pricingStatus).toBe('ESTIMATED');

    const pred8 = await app.inject({
      method: 'GET',
      url: `/api/v1/pricing/quote?yacht=sunseeker-predator-55&startDate=${start}&endDate=${end3}&adults=8&charterStyle=OVERNIGHT`
    });
    expect(pred8.statusCode).toBe(400);

    // Day-only boat (Axopar 29 Sun Top) rejects overnight
    const axoOver = await app.inject({
      method: 'GET',
      url: `/api/v1/pricing/quote?yacht=axopar-29-sun-top&startDate=${start}&endDate=${end3}&adults=2&charterStyle=OVERNIGHT`
    });
    expect(axoOver.statusCode).toBe(400);

    // Additional services + seasonal pricing rule
    const servicesRes = await app.inject({ method: 'GET', url: '/api/v1/services' });
    const chefSvc = servicesRes.json().data.find((s: any) => s.slug === 'private-chef-provisioning');
    expect(chefSvc).toBeDefined();

    const createRuleRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/pricing',
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie },
      headers: { 'x-csrf-token': superAdminCsrf },
      payload: {
        name: 'Peak Season Window',
        ruleType: 'SEASONAL',
        startDate: start,
        endDate: end3,
        percentageDelta: 10,
        isActive: true
      }
    });
    expect(createRuleRes.statusCode).toBe(201);
    const ruleId = createRuleRes.json().data.id;

    const withRuleAndSvc = await app.inject({
      method: 'POST',
      url: '/api/v1/pricing/quote',
      payload: {
        yacht: 'azimut-fly-53',
        startDate: start,
        endDate: end3,
        adults: 4,
        children: 0,
        charterStyle: 'DAY',
        serviceIds: [chefSvc.id]
      }
    });
    expect(withRuleAndSvc.statusCode).toBe(200);
    const qData = withRuleAndSvc.json().data;
    expect(qData.baseRateCents).toBe(1380000); // $13,800
    expect(qData.seasonalAdjustmentCents).toBe(138000); // +10% = $1,380
    expect(qData.extrasCents).toBe(95000 * 3); // $950/day * 3 days = $2,850
    expect(qData.totalCents).toBe(1380000 + 138000 + 285000);

    // Deactivate test rule so later tests see standard base prices
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/pricing/${ruleId}`,
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie },
      headers: { 'x-csrf-token': superAdminCsrf },
      payload: { isActive: false }
    });
  });

  it('7. Booking validation rejects <3 days, past dates, and raw card numbers', async () => {
    const start = futureDateStr(20);
    const end2 = futureDateStr(22); // only 2 days -> must fail!

    const res2Day = await app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      payload: {
        yacht: 'azimut-fly-53',
        destination: 'Miami, FL',
        startDate: start,
        endDate: end2,
        adults: 4,
        children: 0,
        charterStyle: 'DAY',
        fullName: 'Jordan Taylor',
        email: 'jordan@example.com',
        phone: '+1 305 555 0100'
      }
    });
    expect(res2Day.statusCode).toBe(400);

    const resPast = await app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      payload: {
        yacht: 'azimut-fly-53',
        destination: 'Miami, FL',
        startDate: '2024-01-10',
        endDate: '2024-01-15',
        adults: 4,
        children: 0,
        charterStyle: 'DAY',
        fullName: 'Jordan Taylor',
        email: 'jordan@example.com',
        phone: '+1 305 555 0100'
      }
    });
    expect(resPast.statusCode).toBe(400);

    const resCardRejected = await app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      payload: {
        yacht: 'azimut-fly-53',
        destination: 'Miami, FL',
        startDate: start,
        endDate: futureDateStr(23),
        adults: 4,
        children: 0,
        charterStyle: 'DAY',
        fullName: 'Jordan Taylor',
        email: 'jordan@example.com',
        phone: '+1 305 555 0100',
        cardNumber: '4242424242424242'
      }
    });
    expect(resCardRejected.statusCode).toBe(400);
  });

  it('8. Booking submission, availability blocking, and concurrent conflict prevention work end-to-end', async () => {
    const startA = futureDateStr(30);
    const endA = futureDateStr(34); // 4 days: [30, 34)
    const startOverlap = futureDateStr(32);
    const endOverlap = futureDateStr(36); // 4 days: [32, 36) overlaps [30, 34)!

    // Submit two enquiries for overlapping dates on Princess Y72
    const enq1 = await app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      payload: {
        yacht: 'princess-y72',
        destination: 'Fort Lauderdale, FL',
        startDate: startA,
        endDate: endA,
        departureTime: '10:00',
        returnTime: '18:00',
        adults: 6,
        children: 0,
        charterStyle: 'OVERNIGHT',
        fullName: 'Evelyn Sterling',
        email: 'evelyn@example.com',
        phone: '+1 954 555 0144',
        occasion: 'Anniversary Cruise',
        specialRequests: 'Mediterranean menu preference'
      }
    });
    expect(enq1.statusCode).toBe(201);
    const b1 = enq1.json().data;
    expect(b1.status).toBe('ENQUIRY'); // Never auto-confirmed!
    expect(b1.referenceCode).toMatch(/^BY-FL-/);

    const enq2 = await app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      payload: {
        yacht: 'princess-y72',
        destination: 'Miami, FL',
        startDate: startOverlap,
        endDate: endOverlap,
        adults: 4,
        children: 0,
        charterStyle: 'OVERNIGHT',
        fullName: 'Marcus Vance',
        email: 'marcus@example.com',
        phone: '+1 305 555 0188'
      }
    });
    expect(enq2.statusCode).toBe(201);
    const b2 = enq2.json().data;

    // Concurrent confirmation attempt: one must succeed (200) and the overlapping one MUST fail (409)!
    const [confirm1, confirm2] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/bookings/${b1.id}`,
        cookies: { [ADMIN_COOKIE_NAME]: operatorCookie },
        headers: { 'x-csrf-token': operatorCsrf },
        payload: { status: 'CONFIRMED', reason: 'Contract signed and deposit wired' }
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/bookings/${b2.id}`,
        cookies: { [ADMIN_COOKIE_NAME]: operatorCookie },
        headers: { 'x-csrf-token': operatorCsrf },
        payload: { status: 'CONFIRMED', reason: 'Concurrent confirmation attempt' }
      })
    ]);

    const codes = [confirm1.statusCode, confirm2.statusCode].sort();
    expect(codes).toEqual([200, 409]);

    // Availability check on confirmed range now returns available: false
    const availAfter = await app.inject({
      method: 'GET',
      url: `/api/v1/availability?yacht=princess-y72&startDate=${startA}&endDate=${endA}`
    });
    expect(availAfter.statusCode).toBe(200);
    expect(availAfter.json().data.available).toBe(false);

    // Public calendar endpoint must NEVER leak customer names or emails
    const calRes = await app.inject({
      method: 'GET',
      url: `/api/v1/availability/calendar?yacht=princess-y72&from=${futureDateStr(25)}&to=${futureDateStr(40)}`
    });
    expect(calRes.statusCode).toBe(200);
    const rawCalText = calRes.body;
    expect(rawCalText).not.toContain('Evelyn');
    expect(rawCalText).not.toContain('evelyn@example.com');
    expect(rawCalText).not.toContain('Marcus');
  });

  it('9. Maintenance periods block new booking enquiries on affected dates', async () => {
    const yachtRes = await app.inject({ method: 'GET', url: '/api/v1/yachts/lagoon-60' });
    const lagoonId = yachtRes.json().data.id;
    const mStart = futureDateStr(45);
    const mEnd = futureDateStr(50);

    const blockRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/availability',
      cookies: { [ADMIN_COOKIE_NAME]: operatorCookie },
      headers: { 'x-csrf-token': operatorCsrf },
      payload: {
        entryType: 'MAINTENANCE',
        yachtId: lagoonId,
        startDate: mStart,
        endDate: mEnd,
        title: 'Annual Haul-Out & Hull Service'
      }
    });
    expect(blockRes.statusCode).toBe(201);

    const blockedBooking = await app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      payload: {
        yacht: 'lagoon-60',
        destination: 'West Palm Beach, FL',
        startDate: futureDateStr(46),
        endDate: futureDateStr(49),
        adults: 4,
        children: 2,
        charterStyle: 'DAY',
        fullName: 'Claire Bennett',
        email: 'claire@example.com',
        phone: '+1 561 555 0192'
      }
    });
    expect(blockedBooking.statusCode).toBe(409);
  });

  it('10. Customer data is strictly protected from public access and accessible to authorized admins', async () => {
    const publicAttempt = await app.inject({ method: 'GET', url: '/api/v1/customers' });
    expect(publicAttempt.statusCode).toBe(404);

    const unauthAdmin = await app.inject({ method: 'GET', url: '/api/v1/admin/customers' });
    expect(unauthAdmin.statusCode).toBe(401);

    const adminCustomers = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/customers',
      cookies: { [ADMIN_COOKIE_NAME]: operatorCookie }
    });
    expect(adminCustomers.statusCode).toBe(200);
    expect(adminCustomers.json().data.length).toBeGreaterThanOrEqual(2);
  });

  it('11. Image upload rejects executables/spoofed files and optimizes valid images persistently', async () => {
    // Spoofed executable/script pretending to be image/jpeg
    const boundary = '----YBTestBoundary12345';
    const fakePayload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="exploit.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`
      ),
      Buffer.from('#!/bin/sh\necho pwned\n<svg onload="alert(1)"></svg>'),
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);

    const badUpload = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/uploads',
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie },
      headers: {
        'x-csrf-token': superAdminCsrf,
        'content-type': `multipart/form-data; boundary=${boundary}`
      },
      payload: fakePayload
    });
    expect(badUpload.statusCode).toBe(400);

    // Valid PNG image -> converted to WebP and persisted
    const validPng = await sharp({
      create: {
        width: 800,
        height: 600,
        channels: 3,
        background: { r: 16, g: 36, b: 59 }
      }
    })
      .png()
      .toBuffer();

    const s7 = (await app.inject({ method: 'GET', url: '/api/v1/yachts/azimut-s7' })).json().data;
    const goodPayload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="yachtId"\r\n\r\n${s7.id}\r\n`
      ),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\nSunset Aft Deck\r\n`
      ),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="photo.png"\r\nContent-Type: image/png\r\n\r\n`
      ),
      validPng,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);

    const goodUpload = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/uploads',
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie },
      headers: {
        'x-csrf-token': superAdminCsrf,
        'content-type': `multipart/form-data; boundary=${boundary}`
      },
      payload: goodPayload
    });
    expect(goodUpload.statusCode).toBe(201);
    const uploaded = goodUpload.json().data;
    expect(uploaded.mimeType).toBe('image/webp');
    expect(uploaded.url).toMatch(/^\/uploads\/[0-9a-f-]+\.webp$/);

    // Verify served image has nosniff header
    const getImg = await app.inject({ method: 'GET', url: uploaded.url });
    expect(getImg.statusCode).toBe(200);
    expect(getImg.headers['x-content-type-options']).toBe('nosniff');
  });

  it('12. Yacht inventory CRUD and archiving work without breaking public catalog', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/yachts',
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie },
      headers: { 'x-csrf-token': superAdminCsrf },
      payload: {
        slug: 'azimut-verve-48-test',
        name: 'Azimut Verve 48 Test',
        categorySlugOrId: 'motorboats',
        description: 'High-performance outboard weekender built for South Florida coastal cruising.',
        baseBerths: 4,
        maxBerths: 4,
        dayHireEst: 3900,
        overnightHireEst: 4600,
        isFeatured: false,
        isVisible: true
      }
    });
    expect(createRes.statusCode).toBe(201);
    const createdId = createRes.json().data.id;

    // Visible publicly
    const pubGet = await app.inject({ method: 'GET', url: '/api/v1/yachts/azimut-verve-48-test' });
    expect(pubGet.statusCode).toBe(200);

    // Archive it
    const archiveRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/yachts/${createdId}`,
      cookies: { [ADMIN_COOKIE_NAME]: superAdminCookie },
      headers: { 'x-csrf-token': superAdminCsrf }
    });
    expect(archiveRes.statusCode).toBe(200);
    expect(archiveRes.json().data.isArchived).toBe(true);

    // Hidden from public after archive
    const pubAfter = await app.inject({ method: 'GET', url: '/api/v1/yachts/azimut-verve-48-test' });
    expect(pubAfter.statusCode).toBe(404);
  });

  it('13. Email notification failures are logged gracefully and never duplicate bookings', async () => {
    const brokenEmailEnv = loadEnv({
      NODE_ENV: 'test',
      PORT: '3000',
      HOST: '127.0.0.1',
      APP_ORIGIN: 'https://yatchbeast.store',
      CORS_ORIGINS: 'https://yatchbeast.store',
      DATABASE_URL: testDbUrl!,
      SESSION_SECRET: 'test_session_secret_at_least_32_characters_long_0123456789',
      COOKIE_SECURE: 'false',
      UPLOAD_DIR: tempUploadDir,
      EMAIL_ENABLED: 'true',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '59999',
      SMTP_SECURE: 'false',
      ENABLE_SWAGGER: 'false'
    });

    const appWithBrokenSmtp = await buildApp({ env: brokenEmailEnv, prisma });
    await appWithBrokenSmtp.ready();

    try {
      const idemKey = 'idem-broken-smtp-test-001';
      const payload = {
        yacht: 'beneteau-grand-trawler-63',
        destination: 'Miami, FL',
        startDate: futureDateStr(60),
        endDate: futureDateStr(63),
        adults: 4,
        children: 0,
        charterStyle: 'OVERNIGHT',
        fullName: 'lucas Bennett',
        email: 'lucas@example.com',
        phone: '+1 305 555 0177',
        idempotencyKey: idemKey
      };

      const first = await appWithBrokenSmtp.inject({
        method: 'POST',
        url: '/api/v1/bookings',
        payload
      });
      expect(first.statusCode).toBe(201);
      const firstId = first.json().data.id;

      // Retry with same idempotencyKey -> returns exact same booking without creating a duplicate!
      const retry = await appWithBrokenSmtp.inject({
        method: 'POST',
        url: '/api/v1/bookings',
        payload
      });
      expect([200, 201]).toContain(retry.statusCode);
      expect(retry.json().data.id).toBe(firstId);

      const countInDb = await prisma.booking.count({ where: { idempotencyKey: idemKey } });
      expect(countInDb).toBe(1);

      const failedNotifs = await prisma.notification.findMany({
        where: { bookingId: firstId, status: 'FAILED' }
      });
      expect(failedNotifs.length).toBeGreaterThanOrEqual(1);
    } finally {
      await appWithBrokenSmtp.close();
    }
  });

  it('14. Unified login portal distinguishes ADMIN, STAFF, and CLIENT and blocks clients from admin APIs', async () => {
    // 1. Register a Client account -> starts UNVERIFIED and requires 6-digit OTP before session creation
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        fullName: 'Sophia Client',
        username: 'sophia_miami',
        email: 'sophia.client@example.com',
        phone: '+1 305 555 0166',
        password: 'ClientStrongPass!2026',
        confirmPassword: 'ClientStrongPass!2026'
      }
    });
    expect(regRes.statusCode).toBe(201);
    expect(regRes.json().data.status).toBe('OTP_REQUIRED');
    expect(extractCookieValue(regRes.headers['set-cookie'], CLIENT_COOKIE_NAME)).toBe('');

    const regOtp = extractLastOtpFor('sophia.client@example.com');
    const verifyReg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      payload: {
        challengeId: regRes.json().data.challengeId,
        otp: regOtp
      }
    });
    expect(verifyReg.statusCode).toBe(200);
    expect(verifyReg.json().data.accountType).toBe('CLIENT');

    // 2. Unified /api/v1/auth/login recognizes ADMIN, STAFF, and CLIENT (with mandatory OTP for CLIENT)
    const adminLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'superadmin_test', password: 'StrongAdminPass!2026' }
    });
    expect(adminLogin.statusCode).toBe(200);
    expect(adminLogin.json().data.accountType).toBe('ADMIN');
    expect(adminLogin.json().data.redirectTo).toBe('/admin/');

    const staffLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'operator_test', password: 'OperatorPass!2026' }
    });
    expect(staffLogin.statusCode).toBe(200);
    expect(staffLogin.json().data.accountType).toBe('STAFF');
    expect(staffLogin.json().data.redirectTo).toBe('/admin/');

    const clientPwStep = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'sophia.client@example.com', password: 'ClientStrongPass!2026' }
    });
    expect(clientPwStep.statusCode).toBe(200);
    expect(clientPwStep.json().data.status).toBe('OTP_REQUIRED');
    expect(extractCookieValue(clientPwStep.headers['set-cookie'], CLIENT_COOKIE_NAME)).toBe('');

    const loginOtp = extractLastOtpFor('sophia.client@example.com');
    const clientVerify = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      payload: {
        challengeId: clientPwStep.json().data.challengeId,
        otp: loginOtp
      }
    });
    expect(clientVerify.statusCode).toBe(200);
    const clientCookie = extractCookieValue(clientVerify.headers['set-cookie'], CLIENT_COOKIE_NAME);
    expect(clientCookie.length).toBeGreaterThan(32);

    // 3. Client /api/v1/auth/me returns CLIENT and /api/v1/account/bookings returns only client's bookings
    const clientMe = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      cookies: { [CLIENT_COOKIE_NAME]: clientCookie }
    });
    expect(clientMe.statusCode).toBe(200);
    expect(clientMe.json().data.accountType).toBe('CLIENT');

    const myBookings = await app.inject({
      method: 'GET',
      url: '/api/v1/account/bookings',
      cookies: { [CLIENT_COOKIE_NAME]: clientCookie }
    });
    expect(myBookings.statusCode).toBe(200);
    expect(myBookings.json().data).toEqual([]);

    // 4. Client cookie is strictly blocked from all administrative endpoints
    const clientAdminAttempt = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/dashboard',
      cookies: { [CLIENT_COOKIE_NAME]: clientCookie }
    });
    expect(clientAdminAttempt.statusCode).toBe(401);
  });

  it('15. Method 1 (Email Registration & OTP): enforces Argon2id, unverified state, Resend sender, hashed OTP, and single-use', async () => {
    const email = 'elena.marina@example.com';

    // Reject mismatched confirmPassword
    const mismatchRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        fullName: 'Elena Marina',
        email,
        password: 'ElenaCharterPass!99',
        confirmPassword: 'DifferentPassword!99'
      }
    });
    expect(mismatchRes.statusCode).toBe(400);

    // Valid registration
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        fullName: 'Elena Marina',
        email,
        password: 'ElenaCharterPass!99',
        confirmPassword: 'ElenaCharterPass!99'
      }
    });
    expect(regRes.statusCode).toBe(201);
    const regData = regRes.json().data;
    expect(regData.status).toBe('OTP_REQUIRED');
    expect(regData.purpose).toBe('REGISTER_VERIFY');
    expect(extractCookieValue(regRes.headers['set-cookie'], CLIENT_COOKIE_NAME)).toBe('');

    // Verify PostgreSQL state BEFORE OTP verification: unverified, Argon2id hash, ZERO active sessions, hashed OTP
    const dbCustomerBefore = await prisma.customer.findUniqueOrThrow({
      where: { email },
      include: { sessions: true, identities: true, otpChallenges: true }
    });
    expect(dbCustomerBefore.emailVerified).toBe(false);
    expect(dbCustomerBefore.emailVerifiedAt).toBeNull();
    expect(dbCustomerBefore.passwordHash).toContain('$argon2id$');
    expect(dbCustomerBefore.sessions).toHaveLength(0);
    expect(dbCustomerBefore.identities).toHaveLength(1);
    expect(dbCustomerBefore.identities[0].provider).toBe('EMAIL');
    expect(dbCustomerBefore.identities[0].emailVerified).toBe(false);

    const rawOtp = extractLastOtpFor(email);
    expect(rawOtp).toMatch(/^\d{6}$/);
    expect(dbCustomerBefore.otpChallenges[0].codeHash).not.toBe(rawOtp);
    expect(dbCustomerBefore.otpChallenges[0].codeHash).toHaveLength(64);

    // Verify Resend transport used no-reply@auth.yatchbeast.store and DB preview redacted the OTP
    const lastSent = capturedEmails[capturedEmails.length - 1];
    expect(lastSent.from).toBe('Beast YATCH <no-reply@auth.yatchbeast.store>');
    expect(lastSent.authHeader).toBe('Bearer re_test_mock_key_not_real');
    const dbNotif = await prisma.notification.findFirstOrThrow({
      where: { recipientEmail: email, notificationType: 'OTP_REGISTRATION' },
      orderBy: { createdAt: 'desc' }
    });
    expect(dbNotif.bodyPreview ?? '').not.toContain(rawOtp);

    // Incorrect OTP -> 401 and still NO session
    const wrongCode = rawOtp === '123456' ? '654321' : '123456';
    const wrongVerify = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      payload: { challengeId: regData.challengeId, otp: wrongCode }
    });
    expect(wrongVerify.statusCode).toBe(401);
    expect(extractCookieValue(wrongVerify.headers['set-cookie'], CLIENT_COOKIE_NAME)).toBe('');

    // Correct OTP -> marks emailVerified=true and establishes session
    const goodVerify = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      payload: { challengeId: regData.challengeId, otp: rawOtp }
    });
    expect(goodVerify.statusCode).toBe(200);
    expect(goodVerify.json().data.status).toBe('AUTHENTICATED');
    const sessionCookie = extractCookieValue(goodVerify.headers['set-cookie'], CLIENT_COOKIE_NAME);
    expect(sessionCookie.length).toBeGreaterThan(32);

    const dbCustomerAfter = await prisma.customer.findUniqueOrThrow({
      where: { email },
      include: { sessions: true, identities: true }
    });
    expect(dbCustomerAfter.emailVerified).toBe(true);
    expect(dbCustomerAfter.emailVerifiedAt).not.toBeNull();
    expect(dbCustomerAfter.identities[0].emailVerified).toBe(true);
    expect(dbCustomerAfter.sessions).toHaveLength(1);

    // Reusing the same single-use OTP -> rejected with 400!
    const reusedVerify = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      payload: { challengeId: regData.challengeId, otp: rawOtp }
    });
    expect(reusedVerify.statusCode).toBe(400);
  });

  it('16. Method 1 (Email Login Security): enforces expired OTP rejection, resend cooldown, prior-code invalidation, and brute-force lockout', async () => {
    const email = 'elena.marina@example.com';

    // 1. Login with password NEVER creates session prior to OTP
    const loginStep = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: 'ElenaCharterPass!99' }
    });
    expect(loginStep.statusCode).toBe(200);
    expect(loginStep.json().data.status).toBe('OTP_REQUIRED');
    expect(extractCookieValue(loginStep.headers['set-cookie'], CLIENT_COOKIE_NAME)).toBe('');

    const firstChallengeId = loginStep.json().data.challengeId;
    const firstOtp = extractLastOtpFor(email);

    // 2. Resend immediately during 60s cooldown -> 429
    const earlyResend = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/resend',
      payload: { challengeId: firstChallengeId }
    });
    expect(earlyResend.statusCode).toBe(429);

    // 3. Simulate cooldown elapsed -> Resend issues fresh code and invalidates firstOtp
    await prisma.emailOtpChallenge.update({
      where: { id: firstChallengeId },
      data: { resendAvailableAt: new Date(Date.now() - 1000) }
    });

    const resendOk = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/resend',
      payload: { challengeId: firstChallengeId }
    });
    expect(resendOk.statusCode).toBe(200);
    const secondChallengeId = resendOk.json().data.challengeId;
    expect(secondChallengeId).not.toBe(firstChallengeId);

    // Old OTP is now invalidated!
    const tryOldOtp = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      payload: { challengeId: firstChallengeId, otp: firstOtp }
    });
    expect(tryOldOtp.statusCode).toBe(400);

    // 4. Expired OTP (> 5 minutes) -> rejected with 400!
    const secondOtp = extractLastOtpFor(email);
    await prisma.emailOtpChallenge.update({
      where: { id: secondChallengeId },
      data: { expiresAt: new Date(Date.now() - 5000) }
    });

    const expiredAttempt = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      payload: { challengeId: secondChallengeId, otp: secondOtp }
    });
    expect(expiredAttempt.statusCode).toBe(400);
    expect(expiredAttempt.json().error.message).toMatch(/expired/i);

    // 5. Brute-force protection: 5 wrong OTP attempts lock & invalidate the code
    const loginForLockout = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: 'ElenaCharterPass!99' }
    });
    const lockChallengeId = loginForLockout.json().data.challengeId;
    const realLockOtp = extractLastOtpFor(email);
    const badOtp = realLockOtp === '000000' ? '999999' : '000000';

    for (let attempt = 1; attempt <= 4; attempt++) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/otp/verify',
        payload: { challengeId: lockChallengeId, otp: badOtp }
      });
      expect(r.statusCode).toBe(401);
    }

    // 5th failed attempt locks & invalidates code (429)
    const fifthAttempt = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      payload: { challengeId: lockChallengeId, otp: badOtp }
    });
    expect(fifthAttempt.statusCode).toBe(429);

    // Even supplying the real code after lockout is rejected!
    const afterLock = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      payload: { challengeId: lockChallengeId, otp: realLockOtp }
    });
    expect(afterLock.statusCode).toBe(400);
  });

  it('17. Method 1D (Forgot Password): resets Argon2id password, revokes active sessions, and sends security notice', async () => {
    const email = 'elena.marina@example.com';
    const ip17 = '198.51.100.17';

    // Establish an active session first
    const loginStep = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      remoteAddress: ip17,
      payload: { email, password: 'ElenaCharterPass!99' }
    });
    const otp = extractLastOtpFor(email);
    const verified = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      remoteAddress: ip17,
      payload: { challengeId: loginStep.json().data.challengeId, otp }
    });
    const activeSessionCookie = extractCookieValue(verified.headers['set-cookie'], CLIENT_COOKIE_NAME);
    expect(activeSessionCookie.length).toBeGreaterThan(32);

    // Request password reset
    const forgotRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/forgot',
      payload: { email }
    });
    expect(forgotRes.statusCode).toBe(200);

    const resetToken = extractLastResetTokenFor(email);
    const resetNotif = await prisma.notification.findFirstOrThrow({
      where: { recipientEmail: email, notificationType: 'PASSWORD_RESET' },
      orderBy: { createdAt: 'desc' }
    });
    expect(resetNotif.bodyPreview ?? '').not.toContain(resetToken);

    // Complete password reset
    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/reset',
      payload: {
        token: resetToken,
        password: 'NewMarinaPassword!2027',
        confirmPassword: 'NewMarinaPassword!2027'
      }
    });
    expect(resetRes.statusCode).toBe(200);

    // Previous session MUST now be invalidated!
    const oldSessionCheck = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      cookies: { [CLIENT_COOKIE_NAME]: activeSessionCookie }
    });
    expect(oldSessionCheck.statusCode).toBe(401);

    // Reusing reset token MUST fail!
    const reuseReset = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/reset',
      payload: {
        token: resetToken,
        password: 'AnotherPassword!2027',
        confirmPassword: 'AnotherPassword!2027'
      }
    });
    expect(reuseReset.statusCode).toBe(400);

    // Old password fails; new password succeeds; PASSWORD_CHANGED email sent
    const oldPwLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: 'ElenaCharterPass!99' }
    });
    expect(oldPwLogin.statusCode).toBe(401);

    const newPwLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: 'NewMarinaPassword!2027' }
    });
    expect(newPwLogin.statusCode).toBe(200);
    expect(newPwLogin.json().data.status).toBe('OTP_REQUIRED');

    const pwChangedNotif = await prisma.notification.findFirst({
      where: { recipientEmail: email, notificationType: 'PASSWORD_CHANGED' }
    });
    expect(pwChangedNotif).not.toBeNull();
  });

  it('18. Method 2 (Continue with Google): handles new registration, returning login, invalid OAuth responses, and NEVER triggers OTP', async () => {
    const emailCountBefore = capturedEmails.length;

    // 1. Initiate Google OAuth
    const startRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/google/start?redirect=/cart/'
    });
    expect(startRes.statusCode).toBe(302);
    const authUrl = new URL(String(startRes.headers.location));
    expect(authUrl.origin).toBe('https://accounts.google.com');
    const state = authUrl.searchParams.get('state')!;
    const nonce = authUrl.searchParams.get('nonce')!;
    const stateCookie = extractCookieValue(startRes.headers['set-cookie'], GOOGLE_STATE_COOKIE);
    expect(stateCookie).toBe(state);

    // Queue valid Google OIDC ID token signed with RSA-2048
    const nowSec = Math.floor(Date.now() / 1000);
    const googleCode1 = 'google_auth_code_new_user';
    queuedGoogleTokens.set(
      googleCode1,
      signTestJwt(googleKeys.privateKey, 'google-test-kid-1', {
        iss: 'https://accounts.google.com',
        aud: 'test-google-client-id.apps.googleusercontent.com',
        sub: 'google-sub-990011',
        email: 'liam.google@example.com',
        email_verified: true,
        name: 'Liam Kensington',
        nonce,
        iat: nowSec,
        exp: nowSec + 3600
      })
    );

    // 2. Callback creates new customer & establishes session immediately with ZERO OTP!
    const cbRes = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/google/callback?code=${googleCode1}&state=${encodeURIComponent(state)}`,
      cookies: { [GOOGLE_STATE_COOKIE]: stateCookie }
    });
    expect(cbRes.statusCode).toBe(302);
    expect(cbRes.headers.location).toBe('/cart/');
    const googleSessionCookie = extractCookieValue(cbRes.headers['set-cookie'], CLIENT_COOKIE_NAME);
    expect(googleSessionCookie.length).toBeGreaterThan(32);

    // Confirm ZERO OTP emails or OTP challenges were generated!
    expect(capturedEmails.length).toBe(emailCountBefore);
    const liamDb = await prisma.customer.findUniqueOrThrow({
      where: { email: 'liam.google@example.com' },
      include: { identities: true, otpChallenges: true }
    });
    expect(liamDb.passwordHash).toBeNull();
    expect(liamDb.emailVerified).toBe(true);
    expect(liamDb.otpChallenges).toHaveLength(0);
    expect(liamDb.identities).toHaveLength(1);
    expect(liamDb.identities[0].provider).toBe('GOOGLE');

    // 3. Returning Google login -> authenticates existing customer immediately, ZERO OTP!
    const startRes2 = await app.inject({ method: 'GET', url: '/api/v1/auth/google/start' });
    const authUrl2 = new URL(String(startRes2.headers.location));
    const state2 = authUrl2.searchParams.get('state')!;
    const nonce2 = authUrl2.searchParams.get('nonce')!;
    const googleCode2 = 'google_auth_code_returning';
    queuedGoogleTokens.set(
      googleCode2,
      signTestJwt(googleKeys.privateKey, 'google-test-kid-1', {
        iss: 'https://accounts.google.com',
        aud: 'test-google-client-id.apps.googleusercontent.com',
        sub: 'google-sub-990011',
        email: 'liam.google@example.com',
        email_verified: true,
        name: 'Liam Kensington',
        nonce: nonce2,
        iat: nowSec,
        exp: nowSec + 3600
      })
    );

    const cbRes2 = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/google/callback?code=${googleCode2}&state=${encodeURIComponent(state2)}`,
      cookies: { [GOOGLE_STATE_COOKIE]: state2 }
    });
    expect(cbRes2.statusCode).toBe(302);
    expect(cbRes2.headers.location).toBe('/login/');
    expect(extractCookieValue(cbRes2.headers['set-cookie'], CLIENT_COOKIE_NAME).length).toBeGreaterThan(32);
    expect(capturedEmails.length).toBe(emailCountBefore);

    // 4. Invalid OAuth responses (mismatched state, wrong signature/nonce) -> rejected with NO session!
    const badStateRes = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/google/callback?code=${googleCode2}&state=forged_state`,
      cookies: { [GOOGLE_STATE_COOKIE]: state2 }
    });
    expect(badStateRes.statusCode).toBe(302);
    expect(badStateRes.headers.location).toContain('error=oauth_invalid_state');
    expect(extractCookieValue(badStateRes.headers['set-cookie'], CLIENT_COOKIE_NAME)).toBe('');

    const startRes3 = await app.inject({ method: 'GET', url: '/api/v1/auth/google/start' });
    const authUrl3 = new URL(String(startRes3.headers.location));
    const state3 = authUrl3.searchParams.get('state')!;
    const nonce3 = authUrl3.searchParams.get('nonce')!;
    const badSigCode = 'google_code_bad_sig';
    queuedGoogleTokens.set(
      badSigCode,
      signTestJwt(wrongKeys.privateKey, 'google-test-kid-1', {
        iss: 'https://accounts.google.com',
        aud: 'test-google-client-id.apps.googleusercontent.com',
        sub: 'attacker-sub',
        email: 'attacker@example.com',
        email_verified: true,
        nonce: nonce3,
        iat: nowSec,
        exp: nowSec + 3600
      })
    );

    const badSigRes = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/google/callback?code=${badSigCode}&state=${encodeURIComponent(state3)}`,
      cookies: { [GOOGLE_STATE_COOKIE]: state3 }
    });
    expect(badSigRes.statusCode).toBe(302);
    expect(badSigRes.headers.location).toContain('error=google_auth_failed');
    expect(extractCookieValue(badSigRes.headers['set-cookie'], CLIENT_COOKIE_NAME)).toBe('');
  });

  it('19. Apple Sign-In endpoints are completely removed (404 Not Found)', async () => {
    const startApple = await app.inject({ method: 'GET', url: '/api/v1/auth/apple/start' });
    expect(startApple.statusCode).toBe(404);

    const cbApplePost = await app.inject({ method: 'POST', url: '/api/v1/auth/apple/callback' });
    expect(cbApplePost.statusCode).toBe(404);

    const cbAppleGet = await app.inject({ method: 'GET', url: '/api/v1/auth/apple/callback' });
    expect(cbAppleGet.statusCode).toBe(404);
  });

  it('20. Account Linking Safety: never auto-merges matching email without verification and preserves booking ownership', async () => {
    // Evelyn ('evelyn@example.com') already submitted a charter booking in Test #8!
    const existingEvelyn = await prisma.customer.findUniqueOrThrow({
      where: { email: 'evelyn@example.com' },
      include: { bookings: true, identities: true }
    });
    expect(existingEvelyn.bookings.length).toBe(1);
    const originalBookingRef = existingEvelyn.bookings[0].referenceCode;

    // Google login arrives with matching email `evelyn@example.com` -> MUST NOT auto-merge or create session!
    const startLink = await app.inject({ method: 'GET', url: '/api/v1/auth/google/start' });
    const linkUrl = new URL(String(startLink.headers.location));
    const linkState = linkUrl.searchParams.get('state')!;
    const linkNonce = linkUrl.searchParams.get('nonce')!;
    const nowSec = Math.floor(Date.now() / 1000);
    const linkCode = 'google_code_collision_evelyn';

    queuedGoogleTokens.set(
      linkCode,
      signTestJwt(googleKeys.privateKey, 'google-test-kid-1', {
        iss: 'https://accounts.google.com',
        aud: 'test-google-client-id.apps.googleusercontent.com',
        sub: 'google-sub-evelyn-link',
        email: 'evelyn@example.com',
        email_verified: true,
        name: 'Evelyn Sterling',
        nonce: linkNonce,
        iat: nowSec,
        exp: nowSec + 3600
      })
    );

    const collisionCb = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/google/callback?code=${linkCode}&state=${encodeURIComponent(linkState)}`,
      cookies: { [GOOGLE_STATE_COOKIE]: linkState }
    });
    expect(collisionCb.statusCode).toBe(302);
    expect(collisionCb.headers.location).toContain('/verify-otp/');
    expect(collisionCb.headers.location).toContain('purpose=LINK_IDENTITY');
    // Confirm NO session cookie was issued before verification!
    expect(extractCookieValue(collisionCb.headers['set-cookie'], CLIENT_COOKIE_NAME)).toBe('');

    // Confirm Google identity was NOT attached before OTP verification!
    const evelynUnlinked = await prisma.customer.findUniqueOrThrow({
      where: { id: existingEvelyn.id },
      include: { identities: true }
    });
    expect(evelynUnlinked.identities).toHaveLength(0);

    // Complete ownership OTP verification -> links Google identity AND preserves original booking ownership!
    const redirectLoc = new URL(`https://yatchbeast.store${collisionCb.headers.location}`);
    const linkChallengeId = redirectLoc.searchParams.get('challengeId')!;
    const linkOtp = extractLastOtpFor('evelyn@example.com');

    const verifyLink = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      remoteAddress: '198.51.100.20',
      payload: { challengeId: linkChallengeId, otp: linkOtp }
    });
    expect(verifyLink.statusCode).toBe(200);
    const evelynCookie = extractCookieValue(verifyLink.headers['set-cookie'], CLIENT_COOKIE_NAME);
    expect(evelynCookie.length).toBeGreaterThan(32);

    // Verify Evelyn still owns her original charter booking!
    const evelynBookings = await app.inject({
      method: 'GET',
      url: '/api/v1/account/bookings',
      cookies: { [CLIENT_COOKIE_NAME]: evelynCookie }
    });
    expect(evelynBookings.statusCode).toBe(200);
    expect(evelynBookings.json().data).toHaveLength(1);
    expect(evelynBookings.json().data[0].referenceCode).toBe(originalBookingRef);
  });
});
