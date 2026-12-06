import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { PrismaClient } from '@prisma/client';
import { ZodError } from 'zod';
import { loadEnv, type AppEnv } from './config/env.js';
import prismaPlugin from './plugins/prisma.js';
import authPlugin from './plugins/auth.js';
import { AppError } from './utils/errors.js';
import {
  NotificationsService,
  type FetchLike
} from './modules/notifications/notifications.service.js';
import { OidcService } from './modules/auth/oidc.service.js';
import { registerAuthRoutes } from './modules/auth/auth.routes.js';
import { registerYachtRoutes } from './modules/yachts/yachts.routes.js';
import { registerPricingRoutes } from './modules/pricing/pricing.routes.js';
import { registerAvailabilityRoutes } from './modules/availability/availability.routes.js';
import { registerBookingRoutes } from './modules/bookings/bookings.routes.js';
import { registerCustomerRoutes } from './modules/customers/customers.routes.js';
import { registerUploadRoutes } from './modules/uploads/uploads.routes.js';
import { registerAdminRoutes } from './modules/admin/admin.routes.js';
import {
  OfficialStripeGateway,
  type StripeGateway
} from './modules/payments/stripe.service.js';
import { registerPaymentRoutes } from './modules/payments/payments.routes.js';

export interface BuildAppOptions {
  env?: AppEnv;
  prisma?: PrismaClient;
  notifications?: NotificationsService;
  oidc?: OidcService;
  stripeGateway?: StripeGateway;
  fetchImpl?: FetchLike;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const env = options.env ?? loadEnv();

  const app = Fastify({
    logger:
      env.NODE_ENV === 'test'
        ? false
        : {
            level: env.LOG_LEVEL,
            serializers: {
              req: (request) => ({
                method: request.method,
                url: request.url?.split('?')[0]
              })
            },
            redact: {
              paths: [
                'req.headers.authorization',
                'req.headers.cookie',
                'req.headers["stripe-signature"]',
                'res.headers["set-cookie"]',
                'body.password',
                'body.confirmPassword',
                'body.otp',
                'body.token',
                'body.code',
                'body.id_token',
                'body.clientSecret',
                'body.stripeSecretKey',
                'body.stripeApiKey',
                'body.stripeWebhookSecret',
                'body.cardNumber',
                'body.cvv',
                'body.cvc'
              ],
              censor: '[REDACTED]'
            }
          },
    trustProxy: env.TRUST_PROXY,
    bodyLimit: 1024 * 1024 // 1 MB JSON/form body limit (multipart uses its own MAX_UPLOAD_SIZE_MB)
  });

  // Parse application/x-www-form-urlencoded (required for Sign in with Apple response_mode=form_post)
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: 64 * 1024 },
    (_req, body, done) => {
      try {
        const parsed = Object.fromEntries(new URLSearchParams(String(body ?? '')));
        done(null, parsed);
      } catch (err) {
        done(err as Error, undefined);
      }
    }
  );

  const allowedOrigins = env.CORS_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'", "'unsafe-inline'"]
      }
    },
    crossOriginResourcePolicy: { policy: 'same-site' }
  });

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes(origin)) {
        cb(null, true);
        return;
      }
      cb(new Error('Origin not permitted by CORS policy'), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS']
  });

  await app.register(cookie, {
    secret: env.SESSION_SECRET
  });

  await app.register(rateLimit, {
    max: 180,
    timeWindow: '1 minute'
  });

  await app.register(multipart, {
    limits: {
      files: 1,
      fields: 10,
      fileSize: env.MAX_UPLOAD_SIZE_MB * 1024 * 1024
    }
  });

  if (env.ENABLE_SWAGGER) {
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'YatchBeast Charter API',
          description: 'Production REST API for YatchBeast (yatchbeast.store)',
          version: '1.0.0'
        },
        servers: [{ url: env.APP_ORIGIN }]
      }
    });

    await app.register(swaggerUi, {
      routePrefix: '/api/v1/docs'
    });
  }

  await app.register(prismaPlugin, { prisma: options.prisma });
  await app.register(authPlugin);

  // Serve optimized uploaded images safely with nosniff & attachment prevention for non-images
  await app.register(fastifyStatic, {
    root: env.UPLOAD_DIR,
    prefix: '/uploads/',
    decorateReply: false,
    dotfiles: 'deny',
    index: false,
    list: false,
    setHeaders: (res: any) => {
      const set = (k: string, v: string) => {
        if (typeof res.header === 'function') res.header(k, v);
        else if (typeof res.setHeader === 'function') res.setHeader(k, v);
      };
      set('X-Content-Type-Options', 'nosniff');
      set('Content-Security-Policy', "default-src 'none'; img-src 'self'");
      set('Cache-Control', 'public, max-age=86400, immutable');
    }
  });

  // Global error handler — never leaks stack traces, tokens, or database details
  app.setErrorHandler((error: any, request, reply) => {
    if (error instanceof AppError) {
      reply.status(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {})
        }
      });
      return;
    }

    if (error?.code === 'P2002') {
      reply.status(409).send({
        error: {
          code: 'CONFLICT',
          message: 'This record already exists. Please refresh and try again.'
        }
      });
      return;
    }

    if (error instanceof ZodError) {
      reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed.',
          details: error.issues
        }
      });
      return;
    }

    if (error?.statusCode === 429) {
      reply.status(429).send({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests. Please wait before trying again.'
        }
      });
      return;
    }

    if (error?.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
      reply.status(error.statusCode).send({
        error: {
          code: 'BAD_REQUEST',
          message: error.message || 'Invalid request.'
        }
      });
      return;
    }

    request.log.error({ type: error?.name, code: error?.code }, 'Unhandled internal error');
    reply.status(500).send({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected server error occurred.'
      }
    });
  });

  app.setNotFoundHandler((_request, reply) => {
    reply.status(404).send({
      error: {
        code: 'NOT_FOUND',
        message: 'Endpoint not found.'
      }
    });
  });

  // Public Health Endpoint
  app.get('/api/v1/health', async (_request, reply) => {
    try {
      await app.prisma.$queryRaw`SELECT 1`;
      return {
        data: {
          status: 'ok',
          database: 'connected',
          timestamp: new Date().toISOString()
        }
      };
    } catch {
      reply.status(503);
      return {
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Database connectivity check failed.'
        }
      };
    }
  });

  const notifications =
    options.notifications ??
    new NotificationsService(app.prisma, env, app.log, { fetchImpl: options.fetchImpl });

  const oidc = options.oidc ?? new OidcService(env, { fetchImpl: options.fetchImpl });
  const stripeGateway = options.stripeGateway ?? new OfficialStripeGateway(env);
  if (stripeGateway instanceof OfficialStripeGateway) {
    await stripeGateway.hydrateFromDatabaseIfNeeded(app.prisma);
  }

  await registerAuthRoutes(app, env, notifications, oidc, () => stripeGateway.isConfigured());
  await registerYachtRoutes(app);
  await registerPricingRoutes(app);
  await registerAvailabilityRoutes(app);
  await registerBookingRoutes(app, notifications);
  await registerPaymentRoutes(app, env, notifications, stripeGateway);
  await registerCustomerRoutes(app);
  await registerUploadRoutes(app, env);
  await registerAdminRoutes(app);

  return app;
}
