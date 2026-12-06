import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  APP_ORIGIN: z.string().url().default('https://yatchbeast.store'),
  CORS_ORIGINS: z.string().default('https://yatchbeast.store,https://www.yatchbeast.store'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  DATABASE_URL: z.string().min(1),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(12),
  COOKIE_SECURE: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? process.env.NODE_ENV === 'production' : v === 'true')),
  COOKIE_DOMAIN: z.string().optional().default(''),
  UPLOAD_DIR: z.string().min(1).default('/srv/app-data/yatchbeast/uploads'),
  MAX_UPLOAD_SIZE_MB: z.coerce.number().min(1).max(25).default(10),
  PUBLIC_UPLOAD_BASE_URL: z.string().default('/uploads'),

  // Email Delivery (Resend primary provider on auth.yatchbeast.store; legacy SMTP optional)
  EMAIL_PROVIDER: z.enum(['resend', 'smtp']).default('resend'),
  RESEND_API_KEY: z.string().optional().default(''),
  RESEND_API_URL: z.string().url().default('https://api.resend.com/emails'),
  AUTH_EMAIL_DOMAIN: z.string().default('auth.yatchbeast.store'),
  AUTH_EMAIL_FROM: z.string().default('Beast YATCH <no-reply@auth.yatchbeast.store>'),
  EMAIL_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  SMTP_HOST: z.string().optional().default(''),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  SMTP_USER: z.string().optional().default(''),
  SMTP_PASS: z.string().optional().default(''),
  EMAIL_FROM: z.string().default('Beast YATCH <no-reply@auth.yatchbeast.store>'),
  ADMIN_ALERT_EMAIL: z.string().default('concierge@yatchbeast.store'),

  // Email OTP & Password Recovery Security Parameters
  OTP_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
  OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().min(3).max(10).default(5),
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().min(5).max(120).default(30),

  // Method 2: Continue with Google (Official OAuth 2.0 / OpenID Connect)
  GOOGLE_CLIENT_ID: z.string().optional().default(''),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(''),
  GOOGLE_REDIRECT_URI: z
    .string()
    .url()
    .default('https://yatchbeast.store/api/v1/auth/google/callback'),

  // Stripe Payment Integration (STRIPE_API_KEY or STRIPE_SECRET_KEY activates direct Stripe checkout)
  STRIPE_API_KEY: z.string().optional().default(''),
  STRIPE_PUBLISHABLE_KEY: z.string().optional().default(''),
  STRIPE_SECRET_KEY: z.string().optional().default(''),
  STRIPE_WEBHOOK_SECRET: z.string().optional().default(''),
  STRIPE_CURRENCY: z
    .string()
    .trim()
    .toLowerCase()
    .refine((v) => v === 'usd', 'Only USD currency is supported by YachtBeast pricing rules')
    .default('usd'),
  CHECKOUT_HOLD_MINUTES: z.coerce.number().int().min(5).max(60).default(15),

  ENABLE_SWAGGER: z
    .string()
    .optional()
    .transform((v) => v !== 'false')
});

export type AppEnv = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  const data = parsed.data;
  if (!data.STRIPE_SECRET_KEY.trim() && data.STRIPE_API_KEY.trim()) {
    data.STRIPE_SECRET_KEY = data.STRIPE_API_KEY.trim();
  }
  return data;
}
