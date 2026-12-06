import type { PrismaClient } from '@prisma/client';
import Stripe from 'stripe';
import type { AppEnv } from '../../config/env.js';
import {
  decryptSecretValue,
  encryptSecretValue,
  maskStripeKey
} from '../../utils/crypto.js';
import { BadRequestError, ServiceUnavailableError } from '../../utils/errors.js';

export type StripeCheckoutMode = 'PAYMENT_ELEMENT' | 'HOSTED_CHECKOUT';

export interface NormalizedStripePaymentIntent {
  id: string;
  status: Stripe.PaymentIntent.Status;
  amount: number;
  amountReceived: number;
  currency: string;
  clientSecret: string | null;
  latestChargeId: string | null;
  paymentMethodBrand: string | null;
  paymentMethodLast4: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  metadata: Record<string, string>;
}

export interface NormalizedStripeCheckoutSession {
  id: string;
  url: string | null;
  status: Stripe.Checkout.Session.Status | null;
  paymentStatus: Stripe.Checkout.Session.PaymentStatus;
  amountTotal: number;
  currency: string;
  paymentIntentId: string | null;
  paymentIntent: NormalizedStripePaymentIntent | null;
  metadata: Record<string, string>;
}

export interface NormalizedStripeRefund {
  id: string;
  paymentIntentId: string | null;
  amount: number;
  currency: string;
  status: 'pending' | 'succeeded' | 'failed' | 'canceled';
  reason: string | null;
}

export interface CreatePaymentIntentParams {
  amountCents: number;
  currency: string;
  description: string;
  metadata: Record<string, string>;
  idempotencyKey: string;
}

export interface CreateHostedCheckoutSessionParams {
  amountCents: number;
  currency: string;
  title: string;
  description: string;
  checkoutReference: string;
  customerEmail: string;
  successUrl: string;
  cancelUrl: string;
  expiresAtUnix: number;
  metadata: Record<string, string>;
  idempotencyKey: string;
}

export interface CreateRefundParams {
  paymentIntentId: string;
  amountCents?: number;
  reason?: 'duplicate' | 'fraudulent' | 'requested_by_customer';
  metadata?: Record<string, string>;
  idempotencyKey: string;
}

export interface StripeConfigurationStatus {
  configured: boolean;
  mode: 'LIVE' | 'TEST' | 'UNCONFIGURED';
  checkoutMode: StripeCheckoutMode | 'UNCONFIGURED';
  hasPublishableKey: boolean;
  webhookConfigured: boolean;
  source: 'ENV' | 'DATABASE' | 'NONE';
  secretKeyMasked: string;
  publishableKey: string;
  webhookSecretMasked: string;
}

export interface StripeGateway {
  isConfigured(): boolean;
  isWebhookConfigured(): boolean;
  getPublishableKey(): string;
  hasPublishableKey?(): boolean;
  getCheckoutMode?(): StripeCheckoutMode;
  getConfigurationStatus?(): StripeConfigurationStatus;
  createPaymentIntent(params: CreatePaymentIntentParams): Promise<NormalizedStripePaymentIntent>;
  createCheckoutSession?(
    params: CreateHostedCheckoutSessionParams
  ): Promise<NormalizedStripeCheckoutSession>;
  retrieveCheckoutSession?(sessionId: string): Promise<NormalizedStripeCheckoutSession>;
  retrievePaymentIntent(paymentIntentId: string): Promise<NormalizedStripePaymentIntent>;
  cancelPaymentIntent(
    paymentIntentId: string,
    idempotencyKey?: string
  ): Promise<NormalizedStripePaymentIntent | null>;
  createRefund(params: CreateRefundParams): Promise<NormalizedStripeRefund>;
  constructWebhookEvent(rawBody: Buffer, signature: string): Stripe.Event;
}

function sanitizeCardErrorMessage(raw: string | undefined | null): string | null {
  if (!raw) return null;
  return raw
    .replace(/\b(sk_live_|sk_test_|whsec_|rk_live_|rk_test_)[A-Za-z0-9_]+/g, '[REDACTED]')
    .replace(/\bpi_[A-Za-z0-9]+_secret_[A-Za-z0-9]+/g, '[REDACTED]')
    .slice(0, 280);
}

export function normalizePaymentIntent(pi: Stripe.PaymentIntent): NormalizedStripePaymentIntent {
  let latestChargeId: string | null = null;
  let brand: string | null = null;
  let last4: string | null = null;

  if (typeof pi.latest_charge === 'string') {
    latestChargeId = pi.latest_charge;
  } else if (pi.latest_charge && typeof pi.latest_charge === 'object') {
    const ch = pi.latest_charge as Stripe.Charge;
    latestChargeId = ch.id;
    const card = ch.payment_method_details?.card;
    if (card) {
      brand = card.brand ?? null;
      last4 = card.last4 ?? null;
    }
  }

  return {
    id: pi.id,
    status: pi.status,
    amount: pi.amount,
    amountReceived: pi.amount_received ?? 0,
    currency: pi.currency.toLowerCase(),
    clientSecret: pi.client_secret ?? null,
    latestChargeId,
    paymentMethodBrand: brand,
    paymentMethodLast4: last4,
    lastErrorCode: pi.last_payment_error?.code ?? null,
    lastErrorMessage: sanitizeCardErrorMessage(pi.last_payment_error?.message),
    metadata: (pi.metadata ?? {}) as Record<string, string>
  };
}

export function normalizeCheckoutSession(
  session: Stripe.Checkout.Session
): NormalizedStripeCheckoutSession {
  let paymentIntentId: string | null = null;
  let normalizedPi: NormalizedStripePaymentIntent | null = null;

  if (typeof session.payment_intent === 'string') {
    paymentIntentId = session.payment_intent;
  } else if (session.payment_intent && typeof session.payment_intent === 'object') {
    const piObj = session.payment_intent as Stripe.PaymentIntent;
    paymentIntentId = piObj.id;
    normalizedPi = normalizePaymentIntent(piObj);
  }

  return {
    id: session.id,
    url: session.url ?? null,
    status: session.status ?? null,
    paymentStatus: session.payment_status,
    amountTotal: session.amount_total ?? 0,
    currency: (session.currency ?? 'usd').toLowerCase(),
    paymentIntentId,
    paymentIntent: normalizedPi,
    metadata: (session.metadata ?? {}) as Record<string, string>
  };
}

const STRIPE_RUNTIME_SETTINGS_KEY = 'stripe_runtime_config';

interface EncryptedStripeSettingsRecord {
  secretKeyEnc?: string;
  publishableKey?: string;
  webhookSecretEnc?: string;
  updatedAt?: string;
}

export class OfficialStripeGateway implements StripeGateway {
  private stripe: Stripe | null = null;
  private secretKey = '';
  private publishableKey = '';
  private webhookSecret = '';
  private source: 'ENV' | 'DATABASE' | 'NONE' = 'NONE';

  constructor(private readonly env: AppEnv) {
    const envSecret = (env.STRIPE_SECRET_KEY || env.STRIPE_API_KEY || '').trim();
    const envPub = (env.STRIPE_PUBLISHABLE_KEY || '').trim();
    const envWh = (env.STRIPE_WEBHOOK_SECRET || '').trim();

    if (envSecret || envPub || envWh) {
      this.applyCredentials(
        {
          secretKey: envSecret,
          publishableKey: envPub,
          webhookSecret: envWh
        },
        envSecret ? 'ENV' : 'NONE'
      );
    }
  }

  applyCredentials(
    creds: { secretKey?: string; publishableKey?: string; webhookSecret?: string },
    source: 'ENV' | 'DATABASE' | 'NONE'
  ): void {
    const nextSecret = (creds.secretKey ?? '').trim();
    const nextPub = (creds.publishableKey ?? '').trim();
    const nextWh = (creds.webhookSecret ?? '').trim();

    this.secretKey = nextSecret;
    this.publishableKey = nextPub;
    this.webhookSecret = nextWh;
    this.source = nextSecret ? source : 'NONE';

    if (nextSecret.length > 0) {
      this.stripe = new Stripe(nextSecret, {
        typescript: true,
        maxNetworkRetries: 2,
        timeout: 15000
      });
    } else {
      this.stripe = null;
    }
  }

  async hydrateFromDatabaseIfNeeded(prisma: PrismaClient): Promise<void> {
    try {
      const row = await prisma.appSetting.findUnique({
        where: { key: STRIPE_RUNTIME_SETTINGS_KEY }
      });
      if (!row || !row.value || typeof row.value !== 'object') return;
      const val = row.value as EncryptedStripeSettingsRecord;

      const dbSecret = val.secretKeyEnc
        ? decryptSecretValue(this.env.SESSION_SECRET, val.secretKeyEnc) ?? ''
        : '';
      const dbPub = typeof val.publishableKey === 'string' ? val.publishableKey.trim() : '';
      const dbWh = val.webhookSecretEnc
        ? decryptSecretValue(this.env.SESSION_SECRET, val.webhookSecretEnc) ?? ''
        : '';

      const envSecret = (this.env.STRIPE_SECRET_KEY || this.env.STRIPE_API_KEY || '').trim();
      const envPub = (this.env.STRIPE_PUBLISHABLE_KEY || '').trim();
      const envWh = (this.env.STRIPE_WEBHOOK_SECRET || '').trim();

      const effectiveSecret = envSecret || dbSecret;
      const effectivePub = envPub || dbPub;
      const effectiveWh = envWh || dbWh;

      if (effectiveSecret) {
        this.applyCredentials(
          {
            secretKey: effectiveSecret,
            publishableKey: effectivePub,
            webhookSecret: effectiveWh
          },
          envSecret ? 'ENV' : 'DATABASE'
        );
      }
    } catch {
      // Non-fatal if database is still migrating during startup
    }
  }

  async saveRuntimeSettings(
    prisma: PrismaClient,
    adminUserId: string,
    input: {
      stripeSecretKey?: string;
      stripePublishableKey?: string;
      stripeWebhookSecret?: string;
    }
  ): Promise<StripeConfigurationStatus> {
    const existingRow = await prisma.appSetting.findUnique({
      where: { key: STRIPE_RUNTIME_SETTINGS_KEY }
    });
    const prev = (
      existingRow?.value && typeof existingRow.value === 'object' ? existingRow.value : {}
    ) as EncryptedStripeSettingsRecord;

    const prevSecret = prev.secretKeyEnc
      ? decryptSecretValue(this.env.SESSION_SECRET, prev.secretKeyEnc) ?? ''
      : '';
    const prevPub = typeof prev.publishableKey === 'string' ? prev.publishableKey.trim() : '';
    const prevWh = prev.webhookSecretEnc
      ? decryptSecretValue(this.env.SESSION_SECRET, prev.webhookSecretEnc) ?? ''
      : '';

    const nextSecret =
      input.stripeSecretKey !== undefined ? input.stripeSecretKey.trim() : prevSecret;
    const nextPub =
      input.stripePublishableKey !== undefined ? input.stripePublishableKey.trim() : prevPub;
    const nextWh =
      input.stripeWebhookSecret !== undefined ? input.stripeWebhookSecret.trim() : prevWh;

    if (nextSecret && !/^(sk_live_|sk_test_|rk_live_|rk_test_)[A-Za-z0-9_]{8,}$/.test(nextSecret)) {
      throw new BadRequestError(
        'Stripe API Secret Key must start with sk_live_, sk_test_, rk_live_, or rk_test_.'
      );
    }
    if (nextPub && !/^(pk_live_|pk_test_)[A-Za-z0-9_]{8,}$/.test(nextPub)) {
      throw new BadRequestError(
        'Stripe Publishable Key must start with pk_live_ or pk_test_ (or leave blank to use Direct Stripe Hosted Checkout).'
      );
    }
    if (nextWh && !/^whsec_[A-Za-z0-9_]{8,}$/.test(nextWh)) {
      throw new BadRequestError('Stripe Webhook Signing Secret must start with whsec_.');
    }
    if (
      nextSecret &&
      nextPub &&
      ((nextSecret.includes('_live_') && nextPub.startsWith('pk_test_')) ||
        (nextSecret.includes('_test_') && nextPub.startsWith('pk_live_')))
    ) {
      throw new BadRequestError(
        'Stripe Secret Key and Publishable Key must both be Live mode or both be Test mode.'
      );
    }

    // Verify secret key live against Stripe API if non-empty in production/development
    if (nextSecret && this.env.NODE_ENV !== 'test') {
      const probeClient = new Stripe(nextSecret, {
        typescript: true,
        maxNetworkRetries: 1,
        timeout: 10000
      });
      try {
        await probeClient.paymentIntents.list({ limit: 1 });
      } catch (err: any) {
        if (err?.statusCode === 401 || err?.type === 'StripeAuthenticationError') {
          throw new BadRequestError(
            'Stripe rejected this API key (401 Unauthorized). Please verify your sk_live_ or sk_test_ key.'
          );
        }
      }
    }

    const record: EncryptedStripeSettingsRecord = {
      ...(nextSecret
        ? { secretKeyEnc: encryptSecretValue(this.env.SESSION_SECRET, nextSecret) }
        : {}),
      publishableKey: nextPub,
      ...(nextWh
        ? { webhookSecretEnc: encryptSecretValue(this.env.SESSION_SECRET, nextWh) }
        : {}),
      updatedAt: new Date().toISOString()
    };

    await prisma.appSetting.upsert({
      where: { key: STRIPE_RUNTIME_SETTINGS_KEY },
      update: {
        value: record as any,
        updatedByAdminId: adminUserId,
        description: 'Encrypted runtime Stripe API configuration'
      },
      create: {
        key: STRIPE_RUNTIME_SETTINGS_KEY,
        value: record as any,
        updatedByAdminId: adminUserId,
        description: 'Encrypted runtime Stripe API configuration'
      }
    });

    const envSecret = (this.env.STRIPE_SECRET_KEY || this.env.STRIPE_API_KEY || '').trim();
    const envPub = (this.env.STRIPE_PUBLISHABLE_KEY || '').trim();
    const envWh = (this.env.STRIPE_WEBHOOK_SECRET || '').trim();

    const effectiveSecret = nextSecret || envSecret;
    const effectivePub = nextPub || envPub;
    const effectiveWh = nextWh || envWh;

    this.applyCredentials(
      {
        secretKey: effectiveSecret,
        publishableKey: effectivePub,
        webhookSecret: effectiveWh
      },
      nextSecret ? 'DATABASE' : envSecret ? 'ENV' : 'NONE'
    );

    return this.getConfigurationStatus();
  }

  /**
   * Direct Stripe checkout requires ONLY a valid Stripe Secret/API key (`STRIPE_SECRET_KEY` or `STRIPE_API_KEY`).
   * When `STRIPE_PUBLISHABLE_KEY` is also provided, inline Stripe Payment Element is enabled automatically;
   * otherwise Direct Stripe Hosted Checkout (`checkout.stripe.com`) is used seamlessly.
   */
  isConfigured(): boolean {
    return Boolean(this.stripe && this.secretKey.length > 0);
  }

  hasPublishableKey(): boolean {
    return Boolean(this.publishableKey.length > 0);
  }

  getCheckoutMode(): StripeCheckoutMode {
    return this.hasPublishableKey() ? 'PAYMENT_ELEMENT' : 'HOSTED_CHECKOUT';
  }

  isWebhookConfigured(): boolean {
    return Boolean(this.webhookSecret.length > 0);
  }

  getPublishableKey(): string {
    return this.publishableKey;
  }

  getConfigurationStatus(): StripeConfigurationStatus {
    const configured = this.isConfigured();
    const mode: 'LIVE' | 'TEST' | 'UNCONFIGURED' = !configured
      ? 'UNCONFIGURED'
      : this.secretKey.includes('_live_')
        ? 'LIVE'
        : 'TEST';

    return {
      configured,
      mode,
      checkoutMode: configured ? this.getCheckoutMode() : 'UNCONFIGURED',
      hasPublishableKey: this.hasPublishableKey(),
      webhookConfigured: this.isWebhookConfigured(),
      source: configured ? this.source : 'NONE',
      secretKeyMasked: maskStripeKey(this.secretKey),
      publishableKey: this.publishableKey,
      webhookSecretMasked: maskStripeKey(this.webhookSecret)
    };
  }

  private requireClient(): Stripe {
    if (!this.stripe || !this.isConfigured()) {
      throw new ServiceUnavailableError(
        'Stripe API key is not configured yet. Add STRIPE_API_KEY (or STRIPE_SECRET_KEY) in .env or configure it in Admin → Payments & Stripe.',
        'PAYMENT_PROVIDER_UNCONFIGURED'
      );
    }
    return this.stripe;
  }

  async createPaymentIntent(
    params: CreatePaymentIntentParams
  ): Promise<NormalizedStripePaymentIntent> {
    const stripe = this.requireClient();
    try {
      const pi = await stripe.paymentIntents.create(
        {
          amount: params.amountCents,
          currency: params.currency.toLowerCase(),
          allowed_payment_method_types: ['card'],
          payment_method_options: {
            card: {
              request_three_d_secure: 'automatic'
            }
          },
          description: params.description,
          metadata: params.metadata
        },
        {
          idempotencyKey: params.idempotencyKey
        }
      );
      return normalizePaymentIntent(pi);
    } catch (err: any) {
      if (err?.type === 'StripeInvalidRequestError') {
        throw new BadRequestError('Unable to initialize card payment for this booking amount.');
      }
      throw new ServiceUnavailableError(
        'Stripe payment service is temporarily unreachable. Your card has not been charged—please try again shortly.',
        'STRIPE_UNAVAILABLE'
      );
    }
  }

  async createCheckoutSession(
    params: CreateHostedCheckoutSessionParams
  ): Promise<NormalizedStripeCheckoutSession> {
    const stripe = this.requireClient();
    try {
      const session = await stripe.checkout.sessions.create(
        {
          mode: 'payment',
          client_reference_id: params.checkoutReference,
          customer_email: params.customerEmail,
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: params.currency.toLowerCase(),
                unit_amount: params.amountCents,
                product_data: {
                  name: params.title.slice(0, 240),
                  description: params.description.slice(0, 480)
                }
              }
            }
          ],
          payment_intent_data: {
            description: params.description.slice(0, 480),
            metadata: params.metadata
          },
          payment_method_options: {
            card: {
              request_three_d_secure: 'automatic'
            }
          },
          metadata: params.metadata,
          expires_at: params.expiresAtUnix,
          success_url: params.successUrl,
          cancel_url: params.cancelUrl
        },
        {
          idempotencyKey: params.idempotencyKey
        }
      );
      return normalizeCheckoutSession(session);
    } catch (err: any) {
      if (err?.type === 'StripeInvalidRequestError') {
        throw new BadRequestError(
          sanitizeCardErrorMessage(err?.message) ||
            'Unable to initialize Stripe Checkout for this charter reservation.'
        );
      }
      throw new ServiceUnavailableError(
        'Stripe Checkout service is temporarily unreachable. Your card has not been charged—please try again shortly.',
        'STRIPE_UNAVAILABLE'
      );
    }
  }

  async retrieveCheckoutSession(sessionId: string): Promise<NormalizedStripeCheckoutSession> {
    const stripe = this.requireClient();
    try {
      const session = await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ['payment_intent', 'payment_intent.latest_charge']
      });
      return normalizeCheckoutSession(session);
    } catch (err: any) {
      if (err?.statusCode === 404) {
        throw new BadRequestError('Stripe Checkout session could not be located.');
      }
      throw new ServiceUnavailableError(
        'Unable to verify Stripe Checkout session right now. Please wait a moment and refresh.',
        'STRIPE_UNAVAILABLE'
      );
    }
  }

  async retrievePaymentIntent(paymentIntentId: string): Promise<NormalizedStripePaymentIntent> {
    const stripe = this.requireClient();
    if (paymentIntentId.startsWith('cs_')) {
      const session = await this.retrieveCheckoutSession(paymentIntentId);
      if (session.paymentIntent) {
        return session.paymentIntent;
      }
      if (session.paymentIntentId) {
        const pi = await stripe.paymentIntents.retrieve(session.paymentIntentId, {
          expand: ['latest_charge']
        });
        return normalizePaymentIntent(pi);
      }
      const syntheticStatus: Stripe.PaymentIntent.Status =
        session.paymentStatus === 'paid'
          ? 'succeeded'
          : session.status === 'expired'
            ? 'canceled'
            : 'requires_payment_method';
      return {
        id: session.id,
        status: syntheticStatus,
        amount: session.amountTotal,
        amountReceived: session.paymentStatus === 'paid' ? session.amountTotal : 0,
        currency: session.currency,
        clientSecret: null,
        latestChargeId: null,
        paymentMethodBrand: null,
        paymentMethodLast4: null,
        lastErrorCode: null,
        lastErrorMessage: null,
        metadata: session.metadata
      };
    }

    try {
      const pi = await stripe.paymentIntents.retrieve(paymentIntentId, {
        expand: ['latest_charge']
      });
      return normalizePaymentIntent(pi);
    } catch (err: any) {
      if (err?.statusCode === 404) {
        throw new BadRequestError('Payment session could not be located.');
      }
      throw new ServiceUnavailableError(
        'Unable to verify payment status with Stripe right now. Please wait a moment and refresh.',
        'STRIPE_UNAVAILABLE'
      );
    }
  }

  async cancelPaymentIntent(
    paymentIntentId: string,
    idempotencyKey?: string
  ): Promise<NormalizedStripePaymentIntent | null> {
    const stripe = this.requireClient();
    if (paymentIntentId.startsWith('cs_')) {
      try {
        const current = await stripe.checkout.sessions.retrieve(paymentIntentId, {
          expand: ['payment_intent']
        });
        if (current.payment_intent && typeof current.payment_intent === 'object') {
          const pi = current.payment_intent as Stripe.PaymentIntent;
          if (pi.status === 'succeeded') {
            return normalizePaymentIntent(pi);
          }
        }
        if (current.status === 'open') {
          await stripe.checkout.sessions.expire(
            paymentIntentId,
            undefined,
            idempotencyKey ? { idempotencyKey } : undefined
          );
        }
        return {
          id: paymentIntentId,
          status: 'canceled',
          amount: current.amount_total ?? 0,
          amountReceived: 0,
          currency: (current.currency ?? 'usd').toLowerCase(),
          clientSecret: null,
          latestChargeId: null,
          paymentMethodBrand: null,
          paymentMethodLast4: null,
          lastErrorCode: null,
          lastErrorMessage: null,
          metadata: (current.metadata ?? {}) as Record<string, string>
        };
      } catch {
        return null;
      }
    }

    try {
      const current = await stripe.paymentIntents.retrieve(paymentIntentId);
      const cancelable = new Set<Stripe.PaymentIntent.Status>([
        'requires_payment_method',
        'requires_capture',
        'requires_confirmation',
        'requires_action',
        'processing'
      ]);
      if (!cancelable.has(current.status)) {
        return normalizePaymentIntent(current);
      }
      const canceled = await stripe.paymentIntents.cancel(
        paymentIntentId,
        { cancellation_reason: 'abandoned' },
        idempotencyKey ? { idempotencyKey } : undefined
      );
      return normalizePaymentIntent(canceled);
    } catch {
      return null;
    }
  }

  async createRefund(params: CreateRefundParams): Promise<NormalizedStripeRefund> {
    const stripe = this.requireClient();
    let targetPiId = params.paymentIntentId;
    if (targetPiId.startsWith('cs_')) {
      const session = await this.retrieveCheckoutSession(targetPiId);
      if (!session.paymentIntentId) {
        throw new BadRequestError('No settled Stripe PaymentIntent is associated with this session.');
      }
      targetPiId = session.paymentIntentId;
    }

    try {
      const refund = await stripe.refunds.create(
        {
          payment_intent: targetPiId,
          ...(params.amountCents !== undefined ? { amount: params.amountCents } : {}),
          ...(params.reason ? { reason: params.reason } : {}),
          ...(params.metadata ? { metadata: params.metadata } : {})
        },
        {
          idempotencyKey: params.idempotencyKey
        }
      );

      const rawStatus = refund.status ?? 'pending';
      const normalizedStatus: NormalizedStripeRefund['status'] =
        rawStatus === 'succeeded' ||
        rawStatus === 'failed' ||
        rawStatus === 'canceled' ||
        rawStatus === 'pending'
          ? rawStatus
          : 'pending';

      return {
        id: refund.id,
        paymentIntentId:
          typeof refund.payment_intent === 'string'
            ? refund.payment_intent
            : refund.payment_intent?.id ?? null,
        amount: refund.amount,
        currency: refund.currency.toLowerCase(),
        status: normalizedStatus,
        reason: refund.reason ?? null
      };
    } catch (err: any) {
      if (err?.type === 'StripeInvalidRequestError') {
        throw new BadRequestError(
          sanitizeCardErrorMessage(err?.message) || 'Refund request was rejected by Stripe.'
        );
      }
      throw new ServiceUnavailableError(
        'Stripe refund service is temporarily unavailable. Please try again shortly.',
        'STRIPE_REFUND_UNAVAILABLE'
      );
    }
  }

  constructWebhookEvent(rawBody: Buffer, signature: string): Stripe.Event {
    if (!this.isWebhookConfigured()) {
      throw new ServiceUnavailableError(
        'Stripe webhook secret is not configured.',
        'WEBHOOK_UNCONFIGURED'
      );
    }
    if (!signature || typeof signature !== 'string') {
      throw new BadRequestError('Missing Stripe-Signature header.');
    }
    try {
      return Stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
    } catch {
      throw new BadRequestError('Invalid Stripe webhook signature.');
    }
  }
}
