import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Customer, OtpChallengePurpose } from '@prisma/client';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import { OidcService, type VerifiedOidcIdentity } from './oidc.service.js';
import {
  ADMIN_COOKIE_NAME,
  CLIENT_COOKIE_NAME,
  tryResolveAdminSession,
  tryResolveClientSession,
  writeAuditLog
} from '../../plugins/auth.js';
import {
  generateBase64UrlToken,
  generateOpaqueToken,
  generateSixDigitOtp,
  hashOtpCode,
  hashPassword,
  maskEmailAddress,
  pkceChallengeS256,
  sha256Hex,
  timingSafeEqualStr,
  verifyPassword
} from '../../utils/crypto.js';
import {
  BadGatewayError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  TooManyRequestsError,
  UnauthorizedError
} from '../../utils/errors.js';
import { formatCalendarDate } from '../../utils/dates.js';

export const GOOGLE_STATE_COOKIE = 'yb_oauth_google_state';

// Precomputed dummy Argon2id hash to equalize timing when looking up non-existent emails
let dummyPasswordHashPromise: Promise<string> | null = null;
function getDummyPasswordHash(): Promise<string> {
  if (!dummyPasswordHashPromise) {
    dummyPasswordHashPromise = hashPassword('DummyTimingEqualizerPassword!2026');
  }
  return dummyPasswordHashPromise;
}

function sanitizeRedirectPath(raw: unknown, fallback = '/login/'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.length > 250) {
    return fallback;
  }
  try {
    const base = 'https://yatchbeast.store';
    const url = new URL(trimmed, base);
    if (
      url.origin !== base ||
      url.pathname.startsWith('/admin') ||
      url.pathname.startsWith('//')
    ) {
      return fallback;
    }
    return url.pathname + url.search + url.hash;
  } catch {
    return fallback;
  }
}

const loginSchema = z
  .object({
    email: z.string().trim().min(1).max(180).optional(),
    identifier: z.string().trim().min(1).max(180).optional(),
    password: z.string().min(1).max(256),
    redirectTo: z.string().trim().max(250).optional()
  })
  .refine((d) => Boolean(d.email || d.identifier), {
    message: 'Email address is required.'
  });

const registerClientSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(160),
    email: z.string().trim().email('Please enter a valid email address.').max(180),
    password: z.string().min(8, 'Password must be at least 8 characters.').max(200),
    confirmPassword: z.string().min(1, 'Please confirm your password.').max(200),
    username: z
      .string()
      .trim()
      .min(3)
      .max(60)
      .regex(/^[a-z0-9_.-]+$/i, 'Username may only contain letters, numbers, dots, underscores, or hyphens')
      .optional(),
    phone: z.string().trim().max(40).optional().default(''),
    termsAccepted: z
      .literal(true, {
        message: 'Please accept the Charter Terms & Policy to create an account.'
      })
      .optional(),
    redirectTo: z.string().trim().max(250).optional()
  })
  .strict()
  .refine((d) => d.password === d.confirmPassword, {
    path: ['confirmPassword'],
    message: 'Passwords do not match.'
  });

const verifyOtpSchema = z
  .object({
    challengeId: z.string().uuid('Invalid verification session.'),
    otp: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'Verification code must be exactly 6 digits.')
  })
  .strict();

const resendOtpSchema = z
  .object({
    challengeId: z.string().uuid('Invalid verification session.')
  })
  .strict();

const forgotPasswordSchema = z
  .object({
    email: z.string().trim().email('Please enter a valid email address.').max(180)
  })
  .strict();

const resetPasswordSchema = z
  .object({
    token: z.string().trim().min(20, 'Invalid or expired password recovery token.').max(256),
    password: z.string().min(8, 'New password must be at least 8 characters.').max(200),
    confirmPassword: z.string().min(1, 'Please confirm your new password.').max(200)
  })
  .strict()
  .refine((d) => d.password === d.confirmPassword, {
    path: ['confirmPassword'],
    message: 'Passwords do not match.'
  });

interface PendingIdentityLinkData {
  provider: 'EMAIL' | 'GOOGLE';
  providerSubject?: string;
  providerEmail?: string | null;
  fullName?: string | null;
  passwordHash?: string;
  username?: string;
  phone?: string;
}

export async function registerAuthRoutes(
  fastify: FastifyInstance,
  env: AppEnv,
  notifications: NotificationsService,
  oidc: OidcService,
  cardCheckoutConfigured: boolean | (() => boolean) = false
): Promise<void> {
  const isCardCheckoutReady = () =>
    typeof cardCheckoutConfigured === 'function'
      ? cardCheckoutConfigured()
      : Boolean(cardCheckoutConfigured);
  const cookieOpts = (expiresAt: Date) => ({
    path: '/',
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: 'lax' as const,
    expires: expiresAt,
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {})
  });

  const clearCookieOpts = () => ({
    path: '/',
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: 'lax' as const,
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {})
  });

  const googleStateCookieOpts = (maxAgeSeconds = 600) => ({
    path: '/api/v1/auth/google',
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: 'lax' as const,
    maxAge: maxAgeSeconds,
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {})
  });

  async function issueClientSession(
    request: FastifyRequest,
    reply: FastifyReply,
    customer: Customer
  ) {
    const rawClientToken = generateOpaqueToken(32);
    const clientTokenHash = sha256Hex(rawClientToken);
    const csrfToken = generateOpaqueToken(24);
    const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 60 * 60 * 1000);

    await fastify.prisma.$transaction([
      fastify.prisma.customerSession.create({
        data: {
          customerId: customer.id,
          tokenHash: clientTokenHash,
          csrfToken,
          ipAddress: request.ip ?? null,
          userAgent: (request.headers['user-agent'] ?? '').slice(0, 500) || null,
          expiresAt
        }
      }),
      fastify.prisma.customer.update({
        where: { id: customer.id },
        data: { lastLoginAt: new Date() }
      })
    ]);

    reply.clearCookie(ADMIN_COOKIE_NAME, clearCookieOpts());
    reply.setCookie(CLIENT_COOKIE_NAME, rawClientToken, cookieOpts(expiresAt));

    return {
      csrfToken,
      expiresAt,
      user: {
        id: customer.id,
        email: customer.email,
        username: customer.username,
        fullName: customer.fullName,
        phone: customer.phone,
        emailVerified: customer.emailVerified,
        isPrivateRelayEmail: customer.isPrivateRelayEmail,
        accountType: 'CLIENT' as const,
        role: 'CLIENT' as const
      }
    };
  }

  async function createAndSendEmailOtpChallenge(params: {
    customer: Customer;
    purpose: OtpChallengePurpose;
    ipAddress?: string | null;
    redirectPath?: string;
    pendingData?: PendingIdentityLinkData;
    providerDisplayName?: string;
    previousChallengeId?: string;
  }) {
    const now = new Date();
    const challengeId = crypto.randomUUID();
    const otpCode = generateSixDigitOtp();
    const codeHash = hashOtpCode(env.SESSION_SECRET, challengeId, otpCode);
    const expiresAt = new Date(now.getTime() + env.OTP_TTL_SECONDS * 1000);
    const resendAvailableAt = new Date(now.getTime() + env.OTP_RESEND_COOLDOWN_SECONDS * 1000);

    // Invalidate prior active OTP challenges of the same customer atomically under row lock
    await fastify.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM customers WHERE id = ${params.customer.id}::uuid FOR UPDATE`;
      if (params.purpose === 'REGISTER_VERIFY') {
        const account = await tx.customer.findUniqueOrThrow({ where: { id: params.customer.id } });
        if (account.emailVerified) {
          throw new ConflictError('Please sign in to your verified account.');
        }
      }
      if (params.previousChallengeId) {
        const active = await tx.emailOtpChallenge.findFirst({
          where: {
            id: params.previousChallengeId,
            customerId: params.customer.id,
            consumedAt: null,
            invalidatedAt: null
          }
        });
        if (!active) {
          throw new BadRequestError('Please use the latest verification request.');
        }
      }
      await tx.emailOtpChallenge.updateMany({
        where: {
          customerId: params.customer.id,
          consumedAt: null,
          invalidatedAt: null
        },
        data: { invalidatedAt: now }
      });
      await tx.emailOtpChallenge.create({
        data: {
          id: challengeId,
          customerId: params.customer.id,
          purpose: params.purpose,
          codeHash,
          pendingData: params.pendingData ? (params.pendingData as object) : undefined,
          redirectPath: params.redirectPath ?? '/login/',
          attempts: 0,
          maxAttempts: env.OTP_MAX_ATTEMPTS,
          expiresAt,
          resendAvailableAt,
          ipAddress: params.ipAddress ?? null
        }
      });
    });

    const expiresMinutes = Math.max(1, Math.round(env.OTP_TTL_SECONDS / 60));
    let dispatchResult: { status: 'SENT' | 'SKIPPED' | 'FAILED' };
    if (params.purpose === 'REGISTER_VERIFY') {
      dispatchResult = await notifications.sendRegistrationOtpEmail({
        recipientEmail: params.customer.email,
        fullName: params.pendingData?.fullName || params.customer.fullName,
        otpCode,
        expiresMinutes
      });
    } else if (params.purpose === 'LINK_IDENTITY') {
      dispatchResult = await notifications.sendIdentityLinkOtpEmail({
        recipientEmail: params.customer.email,
        fullName: params.customer.fullName,
        providerName: params.providerDisplayName ?? 'OAuth',
        otpCode,
        expiresMinutes
      });
    } else {
      dispatchResult = await notifications.sendLoginOtpEmail({
        recipientEmail: params.customer.email,
        fullName: params.customer.fullName,
        otpCode,
        expiresMinutes
      });
    }

    if (dispatchResult.status !== 'SENT') {
      throw new BadGatewayError(
        'Unable to send verification email right now. Please try again in a moment.'
      );
    }

    return {
      status: 'OTP_REQUIRED' as const,
      otpRequired: true as const,
      accountType: 'CLIENT' as const,
      challengeId,
      purpose: params.purpose,
      emailMasked: maskEmailAddress(params.customer.email),
      expiresInSeconds: env.OTP_TTL_SECONDS,
      resendCooldownSeconds: env.OTP_RESEND_COOLDOWN_SECONDS,
      redirectTo: `/verify-otp/?challengeId=${encodeURIComponent(challengeId)}&purpose=${encodeURIComponent(params.purpose)}`
    };
  }

  // ===========================================================================
  // METHOD 1A: EMAIL & PASSWORD REGISTRATION -> UNVERIFIED ACCOUNT + 6-DIGIT OTP
  // ===========================================================================
  fastify.post(
    '/api/v1/auth/register',
    {
      config: {
        rateLimit: {
          max: 8,
          timeWindow: '15 minutes'
        }
      }
    },
    async (request, reply) => {
      const parsed = registerClientSchema.safeParse(request.body);
      if (!parsed.success) {
        const firstMsg = parsed.error.issues[0]?.message || 'Invalid registration details.';
        throw new BadRequestError(firstMsg, parsed.error.issues);
      }

      const d = parsed.data;
      const email = d.email.toLowerCase();
      const username = d.username ? d.username.toLowerCase() : null;
      const redirectPath = sanitizeRedirectPath(d.redirectTo, '/login/');

      const [conflictAdmin, conflictUsername, existingCustomer] = await Promise.all([
        fastify.prisma.adminUser.findFirst({
          where: {
            OR: [{ email }, ...(username ? [{ username }] : [])]
          },
          select: { id: true }
        }),
        username
          ? fastify.prisma.customer.findUnique({
            where: { username },
            select: { id: true, email: true }
          })
          : Promise.resolve(null),
        fastify.prisma.customer.findUnique({
          where: { email },
          include: { identities: true }
        })
      ]);

      if (conflictAdmin) {
        throw new ConflictError('An account with that email address already exists.');
      }

      if (conflictUsername && conflictUsername.email !== email) {
        throw new ConflictError('That username is already taken. Please choose another.');
      }

      if (existingCustomer?.accountStatus === 'SUSPENDED') {
        throw new ForbiddenError('This account has been suspended.');
      }

      const emailIdentity = existingCustomer?.identities.find((i) => i.provider === 'EMAIL');
      if (existingCustomer && emailIdentity?.emailVerified && existingCustomer.passwordHash) {
        throw new ConflictError(
          'An account with that email address already exists. Please sign in or reset your password.'
        );
      }

      const passwordHash = await hashPassword(d.password);

      // Account Linking Rule: If an OAuth-authenticated customer already owns this email,
      // NEVER auto-merge or overwrite; require explicit OTP verification before linking EMAIL identity.
      const hasVerifiedOauthIdentity = Boolean(
        existingCustomer && existingCustomer.identities.some((i) => i.provider !== 'EMAIL')
      );
      if (existingCustomer && hasVerifiedOauthIdentity) {
        const challenge = await createAndSendEmailOtpChallenge({
          customer: existingCustomer,
          purpose: 'LINK_IDENTITY',
          ipAddress: request.ip ?? null,
          redirectPath,
          providerDisplayName: 'Email & Password',
          pendingData: {
            provider: 'EMAIL',
            providerSubject: email,
            providerEmail: email,
            fullName: d.fullName,
            passwordHash
          }
        });
        reply.code(202);
        return { data: challenge };
      }

      // Guest booking placeholder or previously unverified registration on this email:
      // Preserve existing customer record & booking ownership without activating session before OTP!
      let targetCustomer: Customer;
      let pendingData: PendingIdentityLinkData | undefined;

      if (existingCustomer) {
        // Defer replacement profile/credentials until OTP ownership verification succeeds
        targetCustomer = existingCustomer;
        pendingData = {
          provider: 'EMAIL',
          providerSubject: email,
          providerEmail: email,
          fullName: d.fullName,
          passwordHash,
          ...(username ? { username } : {}),
          ...(d.phone ? { phone: d.phone } : {})
        };
      } else {
        targetCustomer = await fastify.prisma.$transaction(async (tx) => {
          const created = await tx.customer.create({
            data: {
              fullName: d.fullName,
              username,
              email,
              phone: d.phone || '',
              passwordHash,
              emailVerified: false,
              emailVerifiedAt: null,
              accountStatus: 'ACTIVE'
            }
          });

          await tx.customerIdentity.create({
            data: {
              customerId: created.id,
              provider: 'EMAIL',
              providerSubject: email,
              providerEmail: email,
              emailVerified: false
            }
          });

          return created;
        });
      }

      const challenge = await createAndSendEmailOtpChallenge({
        customer: targetCustomer,
        purpose: 'REGISTER_VERIFY',
        ipAddress: request.ip ?? null,
        redirectPath,
        pendingData
      });

      reply.code(201);
      return { data: challenge };
    }
  );

  // ===========================================================================
  // METHOD 1B: LOGIN (UNIFIED ADMIN/STAFF + CUSTOMER EMAIL/PASSWORD -> MANDATORY OTP)
  // ===========================================================================
  fastify.post(
    '/api/v1/auth/login',
    {
      config: {
        rateLimit: {
          max: 15,
          timeWindow: '15 minutes'
        }
      }
    },
    async (request, reply) => {
      const parsed = loginSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Please enter your email address and password.');
      }

      const rawIdentifier = (parsed.data.email ?? parsed.data.identifier ?? '').trim().toLowerCase();
      const password = parsed.data.password;
      const redirectPath = sanitizeRedirectPath(parsed.data.redirectTo, '/login/');

      // 1. Check Admin / Staff table first (unified portal so admin login is never separately exposed)
      const admin = await fastify.prisma.adminUser.findFirst({
        where: {
          OR: [{ email: rawIdentifier }, { username: rawIdentifier }]
        },
        include: {
          role: {
            include: {
              permissions: {
                include: { permission: true }
              }
            }
          }
        }
      });

      if (admin) {
        if (!admin.isActive) {
          await writeAuditLog(fastify.prisma, request, {
            adminUserId: admin.id,
            action: 'ADMIN_LOGIN_FAILED',
            entityType: 'AdminUser',
            entityId: admin.id,
            metadata: { reason: 'inactive' }
          });
          throw new UnauthorizedError('Invalid email or password.');
        }

        const passwordOk = await verifyPassword(admin.passwordHash, password);
        if (!passwordOk) {
          await writeAuditLog(fastify.prisma, request, {
            adminUserId: admin.id,
            action: 'ADMIN_LOGIN_FAILED',
            entityType: 'AdminUser',
            entityId: admin.id,
            metadata: { reason: 'bad_password' }
          });
          throw new UnauthorizedError('Invalid email or password.');
        }

        const rawSessionToken = generateOpaqueToken(32);
        const tokenHash = sha256Hex(rawSessionToken);
        const csrfToken = generateOpaqueToken(24);
        const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 60 * 60 * 1000);
        const accountType =
          admin.role.name === 'SUPER_ADMIN' ? ('ADMIN' as const) : ('STAFF' as const);
        const permissions = admin.role.permissions.map((rp) => rp.permission.code);

        await fastify.prisma.$transaction([
          fastify.prisma.adminSession.create({
            data: {
              adminUserId: admin.id,
              tokenHash,
              csrfToken,
              ipAddress: request.ip ?? null,
              userAgent: (request.headers['user-agent'] ?? '').slice(0, 500) || null,
              expiresAt
            }
          }),
          fastify.prisma.adminUser.update({
            where: { id: admin.id },
            data: { lastLoginAt: new Date() }
          })
        ]);

        await writeAuditLog(fastify.prisma, request, {
          adminUserId: admin.id,
          action: 'ADMIN_LOGIN_SUCCESS',
          entityType: 'AdminUser',
          entityId: admin.id,
          metadata: { accountType, role: admin.role.name }
        });

        reply.clearCookie(CLIENT_COOKIE_NAME, clearCookieOpts());
        reply.setCookie(ADMIN_COOKIE_NAME, rawSessionToken, cookieOpts(expiresAt));

        const adminProfile = {
          id: admin.id,
          email: admin.email,
          username: admin.username,
          fullName: admin.fullName,
          accountType,
          role: admin.role.name,
          permissions
        };

        return {
          data: {
            status: 'AUTHENTICATED' as const,
            otpRequired: false as const,
            accountType,
            redirectTo: '/admin/',
            user: adminProfile,
            admin: adminProfile,
            csrfToken,
            expiresAt: expiresAt.toISOString()
          }
        };
      }

      // 2. Customer Email & Password Login — NEVER creates a session prior to 6-digit OTP verification
      const customer = await fastify.prisma.customer.findFirst({
        where: {
          OR: [{ email: rawIdentifier }, { username: rawIdentifier }]
        },
        include: { identities: true }
      });

      if (!customer || !customer.passwordHash) {
        const dummyHash = await getDummyPasswordHash();
        await verifyPassword(dummyHash, password);
        throw new UnauthorizedError('Invalid email address or password.');
      }

      const clientPwOk = await verifyPassword(customer.passwordHash, password);
      if (!clientPwOk) {
        throw new UnauthorizedError('Invalid email address or password.');
      }

      if (customer.accountStatus === 'SUSPENDED') {
        throw new ForbiddenError('This account has been suspended.');
      }

      // Ensure no stale client session cookie remains active while awaiting OTP verification
      reply.clearCookie(CLIENT_COOKIE_NAME, clearCookieOpts());

      const purpose: OtpChallengePurpose = customer.emailVerified
        ? 'LOGIN_VERIFY'
        : 'REGISTER_VERIFY';

      const challenge = await createAndSendEmailOtpChallenge({
        customer,
        purpose,
        ipAddress: request.ip ?? null,
        redirectPath
      });

      return { data: challenge };
    }
  );

  // ===========================================================================
  // METHOD 1C: VERIFY 6-DIGIT EMAIL OTP & ESTABLISH SESSION
  // ===========================================================================
  fastify.post(
    '/api/v1/auth/otp/verify',
    {
      config: {
        rateLimit: {
          max: 20,
          timeWindow: '15 minutes'
        }
      }
    },
    async (request, reply) => {
      const parsed = verifyOtpSchema.safeParse(request.body);
      if (!parsed.success) {
        const firstMsg = parsed.error.issues[0]?.message || 'Invalid verification code.';
        throw new BadRequestError(firstMsg);
      }

      const { challengeId, otp } = parsed.data;
      const now = new Date();

      const challenge = await fastify.prisma.emailOtpChallenge.findUnique({
        where: { id: challengeId },
        include: { customer: true }
      });

      if (!challenge) {
        throw new BadRequestError('Verification session was not found. Please sign in again.');
      }

      if (challenge.consumedAt) {
        throw new BadRequestError(
          'This verification code has already been used. Please request a new code.'
        );
      }

      if (challenge.invalidatedAt) {
        throw new BadRequestError(
          'This verification code is no longer active. Please request a new code.'
        );
      }

      if (challenge.expiresAt <= now) {
        throw new BadRequestError(
          'This verification code has expired. Codes remain valid for 5 minutes—please request a new code.'
        );
      }

      if (challenge.attempts >= challenge.maxAttempts) {
        throw new TooManyRequestsError(
          'Maximum verification attempts exceeded. Please request a new verification code.'
        );
      }

      if (challenge.customer.accountStatus === 'SUSPENDED') {
        throw new ForbiddenError('This account has been suspended.');
      }

      const expectedHash = hashOtpCode(env.SESSION_SECRET, challenge.id, otp);
      const isMatch = timingSafeEqualStr(expectedHash, challenge.codeHash);

      if (!isMatch) {
        const nextAttempts = challenge.attempts + 1;
        const shouldInvalidate = nextAttempts >= challenge.maxAttempts;

        await fastify.prisma.emailOtpChallenge.update({
          where: { id: challenge.id },
          data: {
            attempts: { increment: 1 },
            ...(shouldInvalidate ? { invalidatedAt: now } : {})
          }
        });

        if (shouldInvalidate) {
          await notifications.sendSecurityNotificationEmail({
            recipientEmail: challenge.customer.email,
            fullName: challenge.customer.fullName,
            eventSummary:
              'Multiple incorrect verification codes were entered on your Beast YATCH account, and the active code was locked for your protection.'
          });
          throw new TooManyRequestsError(
            'Too many incorrect attempts. This code has been invalidated; please request a new code.'
          );
        }

        const remaining = challenge.maxAttempts - nextAttempts;
        throw new UnauthorizedError(
          `Incorrect verification code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`
        );
      }

      // Valid OTP: atomically consume single-use code, verify/activate customer, link identity if applicable
      const pending = (challenge.pendingData ?? null) as PendingIdentityLinkData | null;

      const activatedCustomer = await fastify.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM customers WHERE id = ${challenge.customerId}::uuid FOR UPDATE`;
        const account = await tx.customer.findUniqueOrThrow({ where: { id: challenge.customerId } });
        if (account.accountStatus === 'SUSPENDED') {
          throw new ForbiddenError('This account has been suspended.');
        }
        if (challenge.purpose === 'REGISTER_VERIFY' && account.emailVerified) {
          throw new ConflictError('Please sign in to your verified account.');
        }
        if (pending?.username) {
          const usernameTaken = await tx.customer.findUnique({
            where: { username: pending.username },
            select: { id: true }
          });
          if (usernameTaken && usernameTaken.id !== challenge.customerId) {
            throw new ConflictError('That username is already taken. Please choose another.');
          }
        }

        const consumed = await tx.emailOtpChallenge.updateMany({
          where: {
            id: challenge.id,
            consumedAt: null,
            invalidatedAt: null,
            expiresAt: { gt: now },
            attempts: { lt: challenge.maxAttempts }
          },
          data: {
            consumedAt: now
          }
        });

        if (consumed.count !== 1) {
          throw new BadRequestError(
            'This verification code has already been used. Please request a new code.'
          );
        }

        const updatedCustomer = await tx.customer.update({
          where: { id: challenge.customerId },
          data: {
            emailVerified: true,
            emailVerifiedAt: challenge.customer.emailVerifiedAt ?? now,
            ...(pending?.fullName ? { fullName: pending.fullName } : {}),
            ...(pending?.username ? { username: pending.username } : {}),
            ...(pending?.phone ? { phone: pending.phone } : {}),
            ...(pending?.passwordHash ? { passwordHash: pending.passwordHash } : {})
          }
        });

        if (pending && pending.provider === 'GOOGLE' && pending.providerSubject) {
          await tx.customerIdentity.upsert({
            where: {
              customerId_provider: {
                customerId: updatedCustomer.id,
                provider: pending.provider
              }
            },
            update: {
              providerSubject: pending.providerSubject,
              providerEmail: pending.providerEmail ?? updatedCustomer.email,
              emailVerified: true
            },
            create: {
              customerId: updatedCustomer.id,
              provider: pending.provider,
              providerSubject: pending.providerSubject,
              providerEmail: pending.providerEmail ?? updatedCustomer.email,
              emailVerified: true
            }
          });
        } else {
          await tx.customerIdentity.upsert({
            where: {
              customerId_provider: {
                customerId: updatedCustomer.id,
                provider: 'EMAIL'
              }
            },
            update: {
              providerSubject: updatedCustomer.email.toLowerCase(),
              providerEmail: updatedCustomer.email.toLowerCase(),
              emailVerified: true
            },
            create: {
              customerId: updatedCustomer.id,
              provider: 'EMAIL',
              providerSubject: updatedCustomer.email.toLowerCase(),
              providerEmail: updatedCustomer.email.toLowerCase(),
              emailVerified: true
            }
          });
        }

        return updatedCustomer;
      });

      const session = await issueClientSession(request, reply, activatedCustomer);
      const redirectTo = sanitizeRedirectPath(challenge.redirectPath, '/login/');

      return {
        data: {
          status: 'AUTHENTICATED' as const,
          otpRequired: false as const,
          accountType: 'CLIENT' as const,
          redirectTo,
          user: session.user,
          csrfToken: session.csrfToken,
          expiresAt: session.expiresAt.toISOString()
        }
      };
    }
  );

  // ===========================================================================
  // METHOD 1C: RESEND EMAIL OTP WITH COOLDOWN & PRIOR-CODE INVALIDATION
  // ===========================================================================
  fastify.post(
    '/api/v1/auth/otp/resend',
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: '15 minutes'
        }
      }
    },
    async (request) => {
      const parsed = resendOtpSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Invalid verification session.');
      }

      const existing = await fastify.prisma.emailOtpChallenge.findUnique({
        where: { id: parsed.data.challengeId },
        include: { customer: true }
      });

      if (!existing || existing.consumedAt || existing.invalidatedAt) {
        throw new BadRequestError('Verification session is no longer active. Please sign in again.');
      }

      if (existing.customer.accountStatus === 'SUSPENDED') {
        throw new ForbiddenError('This account has been suspended.');
      }

      const now = new Date();
      if (existing.resendAvailableAt > now) {
        const waitSec = Math.max(
          1,
          Math.ceil((existing.resendAvailableAt.getTime() - now.getTime()) / 1000)
        );
        throw new TooManyRequestsError(
          `Please wait ${waitSec} second${waitSec === 1 ? '' : 's'} before requesting another code.`
        );
      }

      const pending = (existing.pendingData ?? undefined) as PendingIdentityLinkData | undefined;
      const refreshed = await createAndSendEmailOtpChallenge({
        customer: existing.customer,
        purpose: existing.purpose,
        previousChallengeId: existing.id,
        ipAddress: request.ip ?? null,
        redirectPath: existing.redirectPath ?? '/login/',
        pendingData: pending,
        providerDisplayName: pending?.provider
      });

      return { data: refreshed };
    }
  );

  // ===========================================================================
  // METHOD 1D: FORGOT PASSWORD & PASSWORD RESET (SESSION INVALIDATION + NOTICE)
  // ===========================================================================
  fastify.post(
    '/api/v1/auth/password/forgot',
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: '15 minutes'
        }
      }
    },
    async (request) => {
      const parsed = forgotPasswordSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Please enter a valid email address.');
      }

      const email = parsed.data.email.toLowerCase();
      const genericMessage =
        'If a Beast YATCH account is registered with that email address, recovery instructions have been sent. Accounts registered with Google can also continue directly with Google.';

      const customer = await fastify.prisma.customer.findUnique({
        where: { email },
        include: { identities: true }
      });

      if (!customer || customer.accountStatus === 'SUSPENDED') {
        return { data: { sent: true, accepted: true, message: genericMessage } };
      }

      const now = new Date();
      const rawToken = generateBase64UrlToken(32);
      const tokenHash = sha256Hex(rawToken);
      const expiresAt = new Date(now.getTime() + env.PASSWORD_RESET_TTL_MINUTES * 60 * 1000);

      await fastify.prisma.$transaction([
        fastify.prisma.passwordResetToken.updateMany({
          where: {
            customerId: customer.id,
            consumedAt: null,
            invalidatedAt: null
          },
          data: { invalidatedAt: now }
        }),
        fastify.prisma.passwordResetToken.create({
          data: {
            customerId: customer.id,
            tokenHash,
            expiresAt,
            ipAddress: request.ip ?? null
          }
        })
      ]);

      const usesGoogleSignIn = customer.identities.some((i) => i.provider === 'GOOGLE');
      const resetUrl = `${env.APP_ORIGIN.replace(/\/$/, '')}/forgot-password/?token=${encodeURIComponent(rawToken)}`;
      const delivery = await notifications.sendPasswordResetEmail({
        recipientEmail: customer.email,
        fullName: customer.fullName,
        resetUrl,
        expiresMinutes: env.PASSWORD_RESET_TTL_MINUTES,
        usesGoogleSignIn
      });

      if (delivery.status !== 'SENT') {
        await fastify.prisma.passwordResetToken.updateMany({
          where: { tokenHash, consumedAt: null, invalidatedAt: null },
          data: { invalidatedAt: new Date() }
        });
      }

      return { data: { sent: true, accepted: true, message: genericMessage } };
    }
  );

  fastify.post(
    '/api/v1/auth/password/reset',
    {
      config: {
        rateLimit: {
          max: 8,
          timeWindow: '15 minutes'
        }
      }
    },
    async (request, reply) => {
      const parsed = resetPasswordSchema.safeParse(request.body);
      if (!parsed.success) {
        const firstMsg = parsed.error.issues[0]?.message || 'Invalid password reset request.';
        throw new BadRequestError(firstMsg, parsed.error.issues);
      }

      const now = new Date();
      const tokenHash = sha256Hex(parsed.data.token);

      const resetRecord = await fastify.prisma.passwordResetToken.findUnique({
        where: { tokenHash },
        include: { customer: true }
      });

      if (
        !resetRecord ||
        resetRecord.consumedAt ||
        resetRecord.invalidatedAt ||
        resetRecord.expiresAt <= now
      ) {
        throw new BadRequestError(
          'This password recovery link is invalid or has expired. Please request a new recovery link.'
        );
      }

      if (resetRecord.customer.accountStatus === 'SUSPENDED') {
        throw new ForbiddenError('This account has been suspended.');
      }

      const newPasswordHash = await hashPassword(parsed.data.password);

      await fastify.prisma.$transaction(async (tx) => {
        const consumed = await tx.passwordResetToken.updateMany({
          where: {
            id: resetRecord.id,
            consumedAt: null,
            invalidatedAt: null,
            expiresAt: { gt: now }
          },
          data: { consumedAt: now }
        });

        if (consumed.count !== 1) {
          throw new BadRequestError('This password recovery link has already been used.');
        }

        await tx.customer.update({
          where: { id: resetRecord.customerId },
          data: {
            passwordHash: newPasswordHash,
            emailVerified: true,
            emailVerifiedAt: resetRecord.customer.emailVerifiedAt ?? now
          }
        });

        await tx.customerIdentity.upsert({
          where: {
            customerId_provider: {
              customerId: resetRecord.customerId,
              provider: 'EMAIL'
            }
          },
          update: {
            providerSubject: resetRecord.customer.email.toLowerCase(),
            providerEmail: resetRecord.customer.email.toLowerCase(),
            emailVerified: true
          },
          create: {
            customerId: resetRecord.customerId,
            provider: 'EMAIL',
            providerSubject: resetRecord.customer.email.toLowerCase(),
            providerEmail: resetRecord.customer.email.toLowerCase(),
            emailVerified: true
          }
        });

        // Invalidate ALL active customer sessions across devices upon password change
        await tx.customerSession.updateMany({
          where: {
            customerId: resetRecord.customerId,
            revokedAt: null
          },
          data: { revokedAt: now }
        });

        await tx.emailOtpChallenge.updateMany({
          where: {
            customerId: resetRecord.customerId,
            consumedAt: null,
            invalidatedAt: null
          },
          data: { invalidatedAt: now }
        });
      });

      reply.clearCookie(CLIENT_COOKIE_NAME, clearCookieOpts());

      await notifications.sendPasswordChangedEmail({
        recipientEmail: resetRecord.customer.email,
        fullName: resetRecord.customer.fullName,
        ipAddress: request.ip ?? null
      });

      return {
        data: {
          reset: true,
          message: 'Your password has been updated. Please sign in with your new password.'
        }
      };
    }
  );

  // ===========================================================================
  // GOOGLE OIDC IDENTITY RESOLUTION (NO OTP FOR GOOGLE PROVIDER AUTH)
  // ===========================================================================
  async function completeOAuthSessionOrLink(
    request: FastifyRequest,
    reply: FastifyReply,
    identity: VerifiedOidcIdentity,
    redirectPath: string
  ): Promise<void> {
    // 1. Returning customer lookup by (provider, providerSubject) -> Immediate session, NO OTP!
    const existingIdentity = await fastify.prisma.customerIdentity.findUnique({
      where: {
        provider_providerSubject: {
          provider: identity.provider,
          providerSubject: identity.subject
        }
      },
      include: { customer: true }
    });

    if (existingIdentity) {
      if (existingIdentity.customer.accountStatus === 'SUSPENDED') {
        reply.redirect('/login/?error=account_suspended');
        return;
      }

      await issueClientSession(request, reply, existingIdentity.customer);
      reply.redirect(redirectPath);
      return;
    }

    const normalizedEmail = identity.email.toLowerCase();

    // Prevent collision with staff/admin accounts
    const adminCollision = await fastify.prisma.adminUser.findUnique({
      where: { email: normalizedEmail },
      select: { id: true }
    });
    if (adminCollision) {
      reply.redirect('/login/?error=account_conflict');
      return;
    }

    const existingCustomerByEmail = await fastify.prisma.customer.findUnique({
      where: { email: normalizedEmail },
      include: { identities: true }
    });

    // 2. Account Linking Rule: NEVER automatically merge accounts based solely on matching email!
    // Require explicit ownership verification via OTP before linking, preserving booking ownership.
    if (existingCustomerByEmail) {
      if (existingCustomerByEmail.accountStatus === 'SUSPENDED') {
        reply.redirect('/login/?error=account_suspended');
        return;
      }

      const linkChallenge = await createAndSendEmailOtpChallenge({
        customer: existingCustomerByEmail,
        purpose: 'LINK_IDENTITY',
        ipAddress: request.ip ?? null,
        redirectPath,
        providerDisplayName: 'Google',
        pendingData: {
          provider: 'GOOGLE',
          providerSubject: identity.subject,
          providerEmail: normalizedEmail,
          fullName: identity.fullName
        }
      });

      reply.redirect(
        `/verify-otp/?challengeId=${encodeURIComponent(linkChallenge.challengeId)}&purpose=LINK_IDENTITY&provider=Google`
      );
      return;
    }

    // 3. Brand-new customer -> Create account & establish session immediately (NO password, NO OTP!)
    const fallbackName =
      normalizedEmail.split('@')[0]?.replace(/[._-]+/g, ' ') || 'Charter Guest';

    const newCustomer = await fastify.prisma.$transaction(async (tx) => {
      const created = await tx.customer.create({
        data: {
          fullName: identity.fullName || fallbackName,
          email: normalizedEmail,
          phone: '',
          passwordHash: null,
          emailVerified: true,
          emailVerifiedAt: new Date(),
          isPrivateRelayEmail: false,
          accountStatus: 'ACTIVE'
        }
      });

      await tx.customerIdentity.create({
        data: {
          customerId: created.id,
          provider: 'GOOGLE',
          providerSubject: identity.subject,
          providerEmail: normalizedEmail,
          emailVerified: true
        }
      });

      return created;
    });

    await issueClientSession(request, reply, newCustomer);
    reply.redirect(redirectPath);
  }

  // ===========================================================================
  // METHOD 2: CONTINUE WITH GOOGLE (OAUTH 2.0 / OPENID CONNECT + PKCE)
  // ===========================================================================
  fastify.get(
    '/api/v1/auth/google/start',
    {
      config: {
        rateLimit: {
          max: 20,
          timeWindow: '15 minutes'
        }
      }
    },
    async (request, reply) => {
      const query = (request.query ?? {}) as Record<string, unknown>;
      const redirectPath = sanitizeRedirectPath(query.redirect, '/login/');

      if (!oidc.isGoogleConfigured()) {
        reply.redirect('/login/?error=google_unavailable');
        return;
      }

      const state = generateBase64UrlToken(32);
      const nonce = generateBase64UrlToken(32);
      const codeVerifier = generateBase64UrlToken(32);
      const codeChallenge = pkceChallengeS256(codeVerifier);
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      await fastify.prisma.oAuthStateChallenge.create({
        data: {
          provider: 'GOOGLE',
          stateHash: sha256Hex(state),
          nonceHash: sha256Hex(nonce),
          codeVerifier,
          redirectPath,
          expiresAt,
          ipAddress: request.ip ?? null
        }
      });

      reply.setCookie(GOOGLE_STATE_COOKIE, state, googleStateCookieOpts(600));
      reply.redirect(oidc.buildGoogleAuthorizationUrl({ state, nonce, codeChallenge }));
    }
  );

  fastify.get(
    '/api/v1/auth/google/callback',
    {
      config: {
        rateLimit: {
          max: 20,
          timeWindow: '15 minutes'
        }
      }
    },
    async (request, reply) => {
      const query = (request.query ?? {}) as Record<string, unknown>;
      reply.clearCookie(GOOGLE_STATE_COOKIE, googleStateCookieOpts(0));

      if (typeof query.error === 'string' && query.error) {
        reply.redirect('/login/?error=google_cancelled');
        return;
      }

      const state = typeof query.state === 'string' ? query.state : '';
      const code = typeof query.code === 'string' ? query.code : '';
      const cookieState = request.cookies?.[GOOGLE_STATE_COOKIE] ?? '';

      if (!state || !code || !cookieState || !timingSafeEqualStr(state, cookieState)) {
        reply.redirect('/login/?error=oauth_invalid_state');
        return;
      }

      const now = new Date();
      const stateHash = sha256Hex(state);
      const challenge = await fastify.prisma.oAuthStateChallenge.findUnique({
        where: { stateHash }
      });

      if (
        !challenge ||
        challenge.provider !== 'GOOGLE' ||
        challenge.consumedAt ||
        challenge.expiresAt <= now ||
        !challenge.codeVerifier
      ) {
        reply.redirect('/login/?error=oauth_invalid_state');
        return;
      }

      const marked = await fastify.prisma.oAuthStateChallenge.updateMany({
        where: { id: challenge.id, consumedAt: null, expiresAt: { gt: now } },
        data: { consumedAt: now }
      });
      if (marked.count !== 1) {
        reply.redirect('/login/?error=oauth_invalid_state');
        return;
      }

      try {
        const verified = await oidc.completeGoogleAuthentication({
          code,
          codeVerifier: challenge.codeVerifier,
          expectedNonceHash: challenge.nonceHash
        });

        await completeOAuthSessionOrLink(
          request,
          reply,
          verified,
          sanitizeRedirectPath(challenge.redirectPath, '/login/')
        );
      } catch (err) {
        request.log.warn({ err: err instanceof Error ? err.message : 'oauth_error' }, 'Google OAuth failed');
        reply.redirect('/login/?error=google_auth_failed');
      }
    }
  );

  // ===========================================================================
  // SESSION MANAGEMENT & ACCOUNT BOOKINGS
  // ===========================================================================
  fastify.post('/api/v1/auth/logout', async (request, reply) => {
    const isAdmin = await tryResolveAdminSession(fastify.prisma, request, true);
    if (isAdmin && request.adminSession) {
      await fastify.prisma.adminSession.update({
        where: { id: request.adminSession.id },
        data: { revokedAt: new Date() }
      });
      await writeAuditLog(fastify.prisma, request, {
        action: 'ADMIN_LOGOUT',
        entityType: 'AdminSession',
        entityId: request.adminSession.id
      });
    } else {
      const isClient = await tryResolveClientSession(fastify.prisma, request, true);
      if (isClient && request.clientSession) {
        await fastify.prisma.customerSession.update({
          where: { id: request.clientSession.id },
          data: { revokedAt: new Date() }
        });
      } else {
        throw new UnauthorizedError('No active session to sign out.');
      }
    }

    reply.clearCookie(ADMIN_COOKIE_NAME, clearCookieOpts());
    reply.clearCookie(CLIENT_COOKIE_NAME, clearCookieOpts());

    return { data: { loggedOut: true } };
  });

  fastify.get('/api/v1/auth/me', async (request) => {
    const isAdmin = await tryResolveAdminSession(fastify.prisma, request, false);
    if (isAdmin && request.adminUser && request.adminSession) {
      return {
        data: {
          accountType: request.adminUser.accountType,
          user: request.adminUser,
          admin: request.adminUser,
          csrfToken: request.adminSession.csrfToken,
          expiresAt: request.adminSession.expiresAt.toISOString()
        }
      };
    }

    const isClient = await tryResolveClientSession(fastify.prisma, request, false);
    if (isClient && request.clientUser && request.clientSession) {
      const identities = await fastify.prisma.customerIdentity.findMany({
        where: { customerId: request.clientUser.id },
        select: { provider: true, emailVerified: true }
      });

      return {
        data: {
          accountType: 'CLIENT' as const,
          user: {
            ...request.clientUser,
            providers: identities.map((i) => i.provider)
          },
          csrfToken: request.clientSession.csrfToken,
          expiresAt: request.clientSession.expiresAt.toISOString()
        }
      };
    }

    throw new UnauthorizedError('Not signed in.');
  });

  fastify.get('/api/v1/auth/csrf', async (request) => {
    const isAdmin = await tryResolveAdminSession(fastify.prisma, request, false);
    if (isAdmin && request.adminSession) {
      return { data: { csrfToken: request.adminSession.csrfToken } };
    }
    const isClient = await tryResolveClientSession(fastify.prisma, request, false);
    if (isClient && request.clientSession) {
      return { data: { csrfToken: request.clientSession.csrfToken } };
    }
    throw new UnauthorizedError('Not signed in.');
  });

  fastify.get(
    '/api/v1/account/bookings',
    { preHandler: [fastify.requireClient] },
    async (request) => {
      const clientId = request.clientUser!.id;
      const bookings = await fastify.prisma.booking.findMany({
        where: { customerId: clientId },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          referenceCode: true,
          status: true,
          paymentStatus: true,
          startDate: true,
          endDate: true,
          durationDays: true,
          departureTime: true,
          returnTime: true,
          adults: true,
          children: true,
          totalGuests: true,
          charterStyle: true,
          occasion: true,
          specialRequests: true,
          pricingStatus: true,
          pricingStatusReason: true,
          totalCents: true,
          amountPaidCents: true,
          amountRefundedCents: true,
          currency: true,
          holdExpiresAt: true,
          paidAt: true,
          createdAt: true,
          yacht: {
            select: {
              id: true,
              name: true,
              slug: true,
              category: { select: { name: true } },
              images: {
                orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }],
                take: 1,
                select: { url: true }
              }
            }
          },
          destination: { select: { id: true, name: true, displayName: true } },
          services: {
            select: {
              id: true,
              serviceId: true,
              serviceNameSnapshot: true,
              quantity: true,
              unitPriceCents: true,
              totalCents: true
            }
          },
          payment: {
            select: {
              id: true,
              checkoutReference: true,
              status: true,
              paymentMethodBrand: true,
              paymentMethodLast4: true,
              reconciliationRequired: true
            }
          }
        }
      });

      const settledPaymentStatuses = new Set([
        'SUCCEEDED',
        'PROCESSING',
        'REFUNDED',
        'PARTIALLY_REFUNDED'
      ]);

      return {
        data: bookings.map((b) => {
          const canPayNow =
            isCardCheckoutReady() &&
            b.amountPaidCents === 0 &&
            b.totalCents >= 50 &&
            !settledPaymentStatuses.has(b.paymentStatus) &&
            (b.status === 'ENQUIRY' ||
              b.status === 'APPROVED' ||
              b.status === 'PENDING' ||
              b.status === 'CONFIRMED');

          return {
            ...b,
            startDate: formatCalendarDate(b.startDate),
            endDate: formatCalendarDate(b.endDate),
            canPayNow,
            primaryImageUrl:
              b.yacht.images?.[0]?.url || `/catalog/${b.yacht.slug}/1.webp`,
            yacht: {
              id: b.yacht.id,
              name: b.yacht.name,
              slug: b.yacht.slug,
              categoryName: b.yacht.category?.name ?? 'Luxury Yacht'
            }
          };
        })
      };
    }
  );
}
