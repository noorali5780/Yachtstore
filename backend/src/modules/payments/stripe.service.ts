import Stripe from 'stripe';
import type { AppEnv } from '../../config/env.js';
import { BadRequestError, ServiceUnavailableError } from '../../utils/errors.js';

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

export interface CreateRefundParams {
  paymentIntentId: string;
  amountCents?: number;
  reason?: 'duplicate' | 'fraudulent' | 'requested_by_customer';
  metadata?: Record<string, string>;
  idempotencyKey: string;
}

export interface StripeGateway {
  isConfigured(): boolean;
  isWebhookConfigured(): boolean;
  getPublishableKey(): string;
  createPaymentIntent(params: CreatePaymentIntentParams): Promise<NormalizedStripePaymentIntent>;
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

export class OfficialStripeGateway implements StripeGateway {
  private readonly stripe: Stripe | null;

  constructor(private readonly env: AppEnv) {
    if (env.STRIPE_SECRET_KEY && env.STRIPE_SECRET_KEY.trim().length > 0) {
      this.stripe = new Stripe(env.STRIPE_SECRET_KEY.trim(), {
        typescript: true,
        maxNetworkRetries: 2,
        timeout: 15000
      });
    } else {
      this.stripe = null;
    }
  }

  isConfigured(): boolean {
    return Boolean(
      this.stripe &&
        this.env.STRIPE_PUBLISHABLE_KEY &&
        this.env.STRIPE_PUBLISHABLE_KEY.trim().length > 0
    );
  }

  isWebhookConfigured(): boolean {
    return Boolean(this.env.STRIPE_WEBHOOK_SECRET && this.env.STRIPE_WEBHOOK_SECRET.trim().length > 0);
  }

  getPublishableKey(): string {
    return this.env.STRIPE_PUBLISHABLE_KEY.trim();
  }

  private requireClient(): Stripe {
    if (!this.stripe || !this.isConfigured()) {
      throw new ServiceUnavailableError(
        'Card payments are temporarily unavailable while payment credentials are being configured.',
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
      // Intentionally omit `receipt_email` so Stripe does not send duplicate customer receipts
      // alongside YachtBeast's verified Resend confirmation & receipt emails.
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

  async retrievePaymentIntent(paymentIntentId: string): Promise<NormalizedStripePaymentIntent> {
    const stripe = this.requireClient();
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
    try {
      const refund = await stripe.refunds.create(
        {
          payment_intent: params.paymentIntentId,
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
      return Stripe.webhooks.constructEvent(
        rawBody,
        signature,
        this.env.STRIPE_WEBHOOK_SECRET.trim()
      );
    } catch {
      throw new BadRequestError('Invalid Stripe webhook signature.');
    }
  }
}
