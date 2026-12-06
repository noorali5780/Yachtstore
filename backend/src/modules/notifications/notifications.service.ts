import nodemailer, { type Transporter } from 'nodemailer';
import type { NotificationType, PrismaClient } from '@prisma/client';
import type { AppEnv } from '../../config/env.js';
import type { FastifyBaseLogger } from 'fastify';

export interface NotificationPayload {
  bookingId?: string;
  recipientEmail: string;
  notificationType: NotificationType;
  subject: string;
  text: string;
  html?: string;
  /**
   * Optional redacted summary stored in `notifications.body_preview`.
   * Security-sensitive messages (OTPs, password reset links) MUST supply a redacted preview
   * so secrets never enter database previews or application logs.
   */
  redactedPreview?: string;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit
) => Promise<{ ok: boolean; status: number; json: () => Promise<any>; text: () => Promise<string> }>;

function scrubSensitivePreview(raw: string): string {
  return raw
    .replace(/\b\d{6}\b/g, '[REDACTED-OTP]')
    .replace(/([?&]token=)[A-Za-z0-9_-]+/gi, '$1[REDACTED-TOKEN]')
    .replace(/\b(sk_live_|sk_test_|whsec_|rk_live_|rk_test_)[A-Za-z0-9_]+/g, '[REDACTED-KEY]')
    .replace(/\bpi_[A-Za-z0-9]+_secret_[A-Za-z0-9]+/g, '[REDACTED-CLIENT-SECRET]')
    .slice(0, 500);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const INTERNAL_ADMIN_LEAK_RE =
  /\b(admin\s*console|operations\s*console|super_admin|admin_user|via\s+admin|operator[-\s]*approved|operator\s+override|internal\s*note|audit\s*reason|changed_by_admin)\b/i;

/**
 * Ensures internal administrative audit reasons, console labels, staff identifiers,
 * and operator-only notes are NEVER included in customer-facing emails.
 */
export function sanitizeCustomerFacingNote(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (INTERNAL_ADMIN_LEAK_RE.test(trimmed)) return null;
  // Block any internal staff/admin email address from appearing in guest messages
  if (/[A-Z0-9._%+-]+@(?:[A-Z0-9-]+\.)*yatchbeast\.store\b/i.test(trimmed) && !/\bconcierge@yatchbeast\.store\b/i.test(trimmed)) {
    return null;
  }
  return scrubSensitivePreview(trimmed);
}

function buildBrandedHtml(title: string, bodyParagraphs: string[], highlightCode?: string, actionLink?: { label: string; url: string }): string {
  const paragraphsHtml = bodyParagraphs
    .map(
      (p) =>
        `<p style="margin:0 0 14px 0;color:#273242;font-size:15px;line-height:1.6;">${escapeHtml(p)}</p>`
    )
    .join('');

  const codeHtml = highlightCode
    ? `<div style="margin:22px 0;padding:18px;background:#0E1724;border:1px solid #B49353;border-radius:8px;text-align:center;">
         <div style="color:#C8AA72;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;margin-bottom:6px;">Verification Code</div>
         <div style="color:#F8F7F3;font-family:monospace;font-size:32px;font-weight:700;letter-spacing:8px;">${escapeHtml(highlightCode)}</div>
       </div>`
    : '';

  const buttonHtml = actionLink
    ? `<div style="margin:24px 0;">
         <a href="${escapeHtml(actionLink.url)}" style="display:inline-block;padding:12px 24px;background:#B49353;color:#0C0E13;font-weight:700;font-size:14px;text-decoration:none;border-radius:6px;">${escapeHtml(actionLink.label)}</a>
       </div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:24px;background:#F8F7F3;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid rgba(180,147,83,0.28);border-radius:10px;overflow:hidden;">
    <div style="background:#121E2E;padding:20px 28px;border-bottom:2px solid #B49353;">
      <div style="color:#C8AA72;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;">South Florida Luxury Charters</div>
      <div style="color:#F8F7F3;font-size:20px;font-weight:700;margin-top:4px;">Beast YATCH</div>
    </div>
    <div style="padding:28px;">
      <h1 style="margin:0 0 16px 0;color:#121E2E;font-size:20px;">${escapeHtml(title)}</h1>
      ${paragraphsHtml}
      ${codeHtml}
      ${buttonHtml}
      <hr style="border:none;border-top:1px solid #EDECE6;margin:24px 0 14px 0;" />
      <p style="margin:0;color:#5C6776;font-size:12px;line-height:1.5;">
        Beast YATCH • 5420 Lagoon Drive, Fort Lauderdale, FL 33312 • Automated message from ${escapeHtml('no-reply@auth.yatchbeast.store')}
      </p>
    </div>
  </div>
</body>
</html>`;
}

export class NotificationsService {
  private readonly transporter: Transporter | null;
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly env: AppEnv,
    private readonly logger?: FastifyBaseLogger,
    options?: { fetchImpl?: FetchLike }
  ) {
    this.fetchImpl = options?.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);

    if (!env.RESEND_API_KEY && env.EMAIL_ENABLED && env.SMTP_HOST) {
      this.transporter = nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_SECURE,
        auth:
          env.SMTP_USER && env.SMTP_PASS
            ? {
                user: env.SMTP_USER,
                pass: env.SMTP_PASS
              }
            : undefined
      });
    } else {
      this.transporter = null;
    }
  }

  /**
   * Sends transactional email via Resend (`no-reply@auth.yatchbeast.store`) or fallback transport.
   * Never logs OTPs, reset tokens, or API keys.
   */
  async sendSafely(
    payload: NotificationPayload
  ): Promise<{ status: 'SENT' | 'SKIPPED' | 'FAILED'; providerMessageId?: string | null }> {
    const safePreview = scrubSensitivePreview(payload.redactedPreview ?? payload.text);

    const record = await this.prisma.notification.create({
      data: {
        bookingId: payload.bookingId ?? null,
        recipientEmail: payload.recipientEmail,
        notificationType: payload.notificationType,
        subject: payload.subject,
        bodyPreview: safePreview,
        status: 'PENDING',
        attempts: 1
      }
    });

    // Primary transport: Resend HTTPS API (https://api.resend.com/emails) with bounded retry on transient errors
    if (this.env.RESEND_API_KEY) {
      const maxAttempts = 2;
      let lastErrMsg = 'Unknown Resend dispatch error';

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          if (attempt > 1) {
            await this.prisma.notification.update({
              where: { id: record.id },
              data: { attempts: attempt }
            });
            await new Promise((r) => setTimeout(r, 80 * attempt));
          }

          const res = await this.fetchImpl(this.env.RESEND_API_URL, {
            method: 'POST',
            signal: AbortSignal.timeout(8000),
            headers: {
              Authorization: `Bearer ${this.env.RESEND_API_KEY}`,
              'Content-Type': 'application/json',
              'Idempotency-Key': record.id
            },
            body: JSON.stringify({
              from: this.env.AUTH_EMAIL_FROM,
              to: [payload.recipientEmail],
              subject: payload.subject,
              text: payload.text,
              ...(payload.html ? { html: payload.html } : {})
            })
          });

          if (!res.ok) {
            const transient = res.status === 429 || res.status >= 500;
            const msg = `Resend HTTP ${res.status}`;
            if (transient && attempt < maxAttempts) {
              lastErrMsg = msg;
              continue;
            }
            lastErrMsg = msg;
            break;
          }

          const body = await res.json();
          const messageId = typeof body?.id === 'string' ? body.id : null;

          await this.prisma.notification.update({
            where: { id: record.id },
            data: {
              status: 'SENT',
              attempts: attempt,
              providerMessageId: messageId,
              sentAt: new Date()
            }
          });

          return { status: 'SENT', providerMessageId: messageId };
        } catch (err) {
          lastErrMsg = scrubSensitivePreview(
            err instanceof Error ? err.message : 'Unknown Resend dispatch error'
          );
          if (attempt < maxAttempts && !lastErrMsg.startsWith('Resend HTTP 4')) {
            continue;
          }
        }
      }

      this.logger?.error(
        { err: lastErrMsg, notificationId: record.id, type: payload.notificationType },
        'Resend email dispatch failed'
      );
      await this.prisma.notification.update({
        where: { id: record.id },
        data: {
          status: 'FAILED',
          errorMessage: lastErrMsg.slice(0, 500)
        }
      });
      return { status: 'FAILED' };
    }

    // Secondary optional SMTP fallback if explicitly configured without Resend
    if (this.transporter) {
      try {
        const info = await this.transporter.sendMail({
          from: this.env.AUTH_EMAIL_FROM || this.env.EMAIL_FROM,
          to: payload.recipientEmail,
          subject: payload.subject,
          text: payload.text,
          html: payload.html
        });

        await this.prisma.notification.update({
          where: { id: record.id },
          data: {
            status: 'SENT',
            providerMessageId: info.messageId ?? null,
            sentAt: new Date()
          }
        });
        return { status: 'SENT', providerMessageId: info.messageId ?? null };
      } catch (err) {
        const errMsg = scrubSensitivePreview(
          err instanceof Error ? err.message : 'Unknown email transport error'
        );
        this.logger?.error({ err: errMsg, notificationId: record.id }, 'Email dispatch failed');
        await this.prisma.notification.update({
          where: { id: record.id },
          data: {
            status: 'FAILED',
            errorMessage: errMsg.slice(0, 500)
          }
        });
        return { status: 'FAILED' };
      }
    }

    await this.prisma.notification.update({
      where: { id: record.id },
      data: {
        status: 'SKIPPED',
        errorMessage: 'RESEND_API_KEY is not configured yet'
      }
    });
    return { status: 'SKIPPED' };
  }

  async sendRegistrationOtpEmail(params: {
    recipientEmail: string;
    fullName: string;
    otpCode: string;
    expiresMinutes: number;
  }): Promise<{ status: 'SENT' | 'SKIPPED' | 'FAILED' }> {
    const paragraphs = [
      `Hello ${params.fullName},`,
      `Welcome to Beast YATCH. Enter the 6-digit verification code below to verify your email address and activate your account.`,
      `This single-use code expires in ${params.expiresMinutes} minutes. If you did not create an account, you can safely ignore this email.`
    ];

    return this.sendSafely({
      recipientEmail: params.recipientEmail,
      notificationType: 'OTP_REGISTRATION',
      subject: 'Verify Your Beast YATCH Account',
      text: [...paragraphs, '', `Verification Code: ${params.otpCode}`].join('\n'),
      html: buildBrandedHtml('Verify Your Email Address', paragraphs, params.otpCode),
      redactedPreview: `Registration verification OTP sent to ${params.recipientEmail} (expires in ${params.expiresMinutes}m).`
    });
  }

  async sendLoginOtpEmail(params: {
    recipientEmail: string;
    fullName: string;
    otpCode: string;
    expiresMinutes: number;
  }): Promise<{ status: 'SENT' | 'SKIPPED' | 'FAILED' }> {
    const paragraphs = [
      `Hello ${params.fullName},`,
      `A sign-in attempt was initiated for your Beast YATCH account. Enter the 6-digit verification code below to complete sign-in.`,
      `This single-use code expires in ${params.expiresMinutes} minutes. Never share this code with anyone.`
    ];

    return this.sendSafely({
      recipientEmail: params.recipientEmail,
      notificationType: 'OTP_LOGIN',
      subject: 'Your Beast YATCH Sign-In Verification Code',
      text: [...paragraphs, '', `Verification Code: ${params.otpCode}`].join('\n'),
      html: buildBrandedHtml('Sign-In Verification Code', paragraphs, params.otpCode),
      redactedPreview: `Sign-in verification OTP sent to ${params.recipientEmail} (expires in ${params.expiresMinutes}m).`
    });
  }

  async sendIdentityLinkOtpEmail(params: {
    recipientEmail: string;
    fullName: string;
    providerName: string;
    otpCode: string;
    expiresMinutes: number;
  }): Promise<{ status: 'SENT' | 'SKIPPED' | 'FAILED' }> {
    const paragraphs = [
      `Hello ${params.fullName},`,
      `We received a request to link ${params.providerName} sign-in to your existing Beast YATCH account while preserving your charter booking history.`,
      `Enter the 6-digit verification code below within ${params.expiresMinutes} minutes to confirm ownership and complete account linking.`
    ];

    return this.sendSafely({
      recipientEmail: params.recipientEmail,
      notificationType: 'OTP_LINK_IDENTITY',
      subject: `Confirm ${params.providerName} Account Linking — Beast YATCH`,
      text: [...paragraphs, '', `Verification Code: ${params.otpCode}`].join('\n'),
      html: buildBrandedHtml(`Confirm ${params.providerName} Linking`, paragraphs, params.otpCode),
      redactedPreview: `Identity-linking OTP (${params.providerName}) sent to ${params.recipientEmail}.`
    });
  }

  async sendPasswordResetEmail(params: {
    recipientEmail: string;
    fullName: string;
    resetUrl: string;
    expiresMinutes: number;
    usesGoogleSignIn?: boolean;
  }): Promise<{ status: 'SENT' | 'SKIPPED' | 'FAILED' }> {
    const paragraphs = [
      `Hello ${params.fullName},`,
      `We received a password recovery request for your Beast YATCH account. Use the secure link below within ${params.expiresMinutes} minutes to choose a new password.`,
      ...(params.usesGoogleSignIn
        ? [
            `Note: Your account is currently connected with Google Sign-In. You can continue signing in directly with Google at any time, or use the link below if you also wish to enable email-and-password sign-in.`
          ]
        : []),
      `If you did not request a password reset, no changes have been made to your account.`
    ];

    return this.sendSafely({
      recipientEmail: params.recipientEmail,
      notificationType: 'PASSWORD_RESET',
      subject: 'Reset Your Beast YATCH Password',
      text: [...paragraphs, '', `Reset Password: ${params.resetUrl}`].join('\n'),
      html: buildBrandedHtml('Password Recovery Request', paragraphs, undefined, {
        label: 'Create New Password',
        url: params.resetUrl
      }),
      redactedPreview: `Password reset link dispatched to ${params.recipientEmail} (expires in ${params.expiresMinutes}m).`
    });
  }

  async sendPasswordChangedEmail(params: {
    recipientEmail: string;
    fullName: string;
    ipAddress?: string | null;
  }): Promise<{ status: 'SENT' | 'SKIPPED' | 'FAILED' }> {
    const paragraphs = [
      `Hello ${params.fullName},`,
      `Your Beast YATCH account password was just changed and all prior active sessions have been signed out.`,
      `If you did not perform this change, please reset your password immediately and contact Beast YATCH concierge support.`
    ];

    return this.sendSafely({
      recipientEmail: params.recipientEmail,
      notificationType: 'PASSWORD_CHANGED',
      subject: 'Security Notice: Your Beast YATCH Password Was Changed',
      text: paragraphs.join('\n\n'),
      html: buildBrandedHtml('Password Changed Successfully', paragraphs),
      redactedPreview: `Password change notification sent to ${params.recipientEmail}.`
    });
  }

  async sendSecurityNotificationEmail(params: {
    recipientEmail: string;
    fullName: string;
    eventSummary: string;
  }): Promise<{ status: 'SENT' | 'SKIPPED' | 'FAILED' }> {
    const paragraphs = [
      `Hello ${params.fullName},`,
      params.eventSummary,
      `If you recognize this activity, no further action is needed.`
    ];

    return this.sendSafely({
      recipientEmail: params.recipientEmail,
      notificationType: 'SECURITY_ALERT',
      subject: 'Beast YATCH Account Security Notification',
      text: paragraphs.join('\n\n'),
      html: buildBrandedHtml('Security Notification', paragraphs),
      redactedPreview: scrubSensitivePreview(params.eventSummary)
    });
  }

  async notifyBookingEnquiryCreated(params: {
    bookingId: string;
    referenceCode: string;
    customerName: string;
    customerEmail: string;
    yachtName: string;
    destinationName: string;
    startDate: string;
    endDate: string;
    totalGuests: number;
    totalUsdFormatted: string;
    totalCents?: number;
  }): Promise<void> {
    const origin = this.env.APP_ORIGIN.replace(/\/$/, '');
    const checkoutReady = typeof params.totalCents === 'number' ? params.totalCents >= 50 : !params.totalUsdFormatted.toLowerCase().includes('quote');
    const actionUrl = checkoutReady
      ? `${origin}/booking/?booking=${encodeURIComponent(params.bookingId)}`
      : `${origin}/account/`;
    const actionLabel = checkoutReady
      ? 'Proceed to Secure Checkout & Pay'
      : 'Open My Bookings Console';
    const paragraphs = [
      `Hello ${params.customerName},`,
      `Your South Florida charter itinerary with Beast YATCH has been saved.`,
      `Reference Code: ${params.referenceCode} | Vessel: ${params.yachtName} | Planning Area: ${params.destinationName} | Dates: ${params.startDate} to ${params.endDate} | Guests: ${params.totalGuests} | Charter Total: ${params.totalUsdFormatted}`,
      checkoutReady
        ? `Your itinerary and pricing are verified and ready for immediate online checkout. Sign in with ${params.customerEmail} and complete encrypted card payment anytime to lock and confirm your yacht dates.`
        : `Sign in to your Beast YATCH Member Console to view your reservation details.`
    ];

    await this.sendSafely({
      bookingId: params.bookingId,
      recipientEmail: params.customerEmail,
      notificationType: 'ENQUIRY_RECEIVED',
      subject: checkoutReady
        ? `Beast YATCH Itinerary Saved — Ready for Checkout (${params.referenceCode})`
        : `Beast YATCH Charter Itinerary Saved (${params.referenceCode}) — ${params.yachtName}`,
      text: [...paragraphs, '', `${actionLabel}: ${actionUrl}`].join('\n\n'),
      html: buildBrandedHtml(`Charter Reservation ${params.referenceCode}`, paragraphs, undefined, {
        label: actionLabel,
        url: actionUrl
      })
    });

    if (this.env.ADMIN_ALERT_EMAIL) {
      await this.sendSafely({
        bookingId: params.bookingId,
        recipientEmail: this.env.ADMIN_ALERT_EMAIL,
        notificationType: 'ADMIN_ALERT',
        subject: `Saved Charter Itinerary ${params.referenceCode}: ${params.yachtName}`,
        text: `Saved charter itinerary ${params.referenceCode} from ${params.customerName} (${params.customerEmail}) for ${params.yachtName} (${params.startDate} to ${params.endDate}, ${params.totalGuests} guests, ${params.totalUsdFormatted}).`
      });
    }
  }

  async notifyBookingStatusChange(params: {
    bookingId: string;
    referenceCode: string;
    customerName: string;
    customerEmail: string;
    yachtName: string;
    newStatus:
      | 'APPROVED'
      | 'REJECTED'
      | 'CONFIRMED'
      | 'CANCELLED'
      | 'ENQUIRY'
      | 'COMPLETED'
      | 'EXPIRED';
    customerMessage?: string | null;
    amountDueCents?: number;
  }): Promise<void> {
    const typeMap: Record<string, NotificationType> = {
      APPROVED: 'BOOKING_APPROVED',
      REJECTED: 'BOOKING_REJECTED',
      CONFIRMED: 'BOOKING_CONFIRMED',
      CANCELLED: 'BOOKING_CANCELLED',
      ENQUIRY: 'RESERVATION_UPDATED',
      COMPLETED: 'RESERVATION_UPDATED',
      EXPIRED: 'BOOKING_CANCELLED'
    };

    const origin = this.env.APP_ORIGIN.replace(/\/$/, '');
    const paymentReady =
      (params.newStatus === 'APPROVED' ||
        params.newStatus === 'CONFIRMED' ||
        params.newStatus === 'ENQUIRY') &&
      typeof params.amountDueCents === 'number' &&
      params.amountDueCents >= 50;
    const actionUrl = paymentReady
      ? `${origin}/booking/?booking=${encodeURIComponent(params.bookingId)}`
      : `${origin}/account/`;
    const actionLabel = paymentReady
      ? 'Complete Secure Charter Payment'
      : 'Open My Bookings Console';
    const amountFormatted =
      paymentReady && params.amountDueCents
        ? `$${(params.amountDueCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`
        : null;

    const guestNote = sanitizeCustomerFacingNote(params.customerMessage);

    const statusSummaryMap: Record<string, string> = {
      APPROVED: `Your Beast YATCH charter itinerary (${params.referenceCode}) for ${params.yachtName} is ready for secure online checkout.`,
      CONFIRMED: `Your Beast YATCH charter reservation (${params.referenceCode}) for ${params.yachtName} is confirmed.`,
      COMPLETED: `Thank you for sailing aboard ${params.yachtName}. Your Beast YATCH charter (${params.referenceCode}) is now marked completed.`,
      CANCELLED: `Your Beast YATCH charter reservation (${params.referenceCode}) for ${params.yachtName} has been cancelled.`,
      REJECTED: `We are unable to fulfill charter reservation ${params.referenceCode} for ${params.yachtName} on the requested dates.`,
      EXPIRED: `The temporary checkout hold for reservation ${params.referenceCode} (${params.yachtName}) has expired.`,
      ENQUIRY: `Your Beast YATCH charter reservation (${params.referenceCode}) for ${params.yachtName} has been updated.`
    };

    const paragraphs = [
      `Hello ${params.customerName},`,
      statusSummaryMap[params.newStatus] ??
        `Your Beast YATCH charter reservation (${params.referenceCode}) for ${params.yachtName} has been updated.`,
      ...(amountFormatted
        ? [
            `Amount Due: ${amountFormatted}. Use the secure checkout link below to lock your dates and finalize card payment.`
          ]
        : []),
      ...(guestNote ? [`Concierge Note: ${guestNote}`] : [])
    ];

    await this.sendSafely({
      bookingId: params.bookingId,
      recipientEmail: params.customerEmail,
      notificationType: typeMap[params.newStatus] ?? 'RESERVATION_UPDATED',
      subject: paymentReady
        ? `Complete Secure Checkout for ${params.yachtName} (${params.referenceCode})`
        : `Beast YATCH Reservation Update (${params.referenceCode}) — ${params.yachtName}`,
      text: [...paragraphs, '', `${actionLabel}: ${actionUrl}`].join('\n\n'),
      html: buildBrandedHtml(`Charter Update — ${params.yachtName}`, paragraphs, undefined, {
        label: actionLabel,
        url: actionUrl
      })
    });
  }

  async notifyCheckoutConfirmedAndReceipt(params: {
    primaryBookingId: string;
    checkoutReference: string;
    customerName: string;
    customerEmail: string;
    amountPaidCents: number;
    currency: string;
    stripePaymentIntentId: string;
    cardSummary?: string | null;
    confirmationUrl: string;
    bookings: Array<{
      bookingId: string;
      referenceCode: string;
      yachtName: string;
      destinationName: string;
      startDate: string;
      endDate: string;
      durationDays: number;
      departureTime: string;
      returnTime: string;
      totalGuests: number;
      charterStyle: string;
      totalCents: number;
    }>;
  }): Promise<void> {
    const formattedPaid = `$${(params.amountPaidCents / 100).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })} ${params.currency.toUpperCase()}`;

    const bookingLines = params.bookings.map(
      (b) =>
        `• ${b.referenceCode} — ${b.yachtName} (${b.destinationName}) | ${b.startDate} to ${b.endDate} (${b.durationDays} days, ${b.departureTime}–${b.returnTime}) | ${b.totalGuests} guests (${b.charterStyle}) | $${(b.totalCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`
    );

    const confirmParagraphs = [
      `Hello ${params.customerName},`,
      `Your South Florida luxury yacht charter with Beast YATCH is officially CONFIRMED.`,
      ...bookingLines,
      `Cancellation & Weather Policy: Severe weather or Small Craft Advisories determined unsafe by your assigned USCG Master Captain qualify for penalty-free rescheduling to an alternative mutually agreeable 3-day charter window. Contact concierge@yatchbeast.store for itinerary or dockside assistance.`
    ];

    await this.sendSafely({
      bookingId: params.primaryBookingId,
      recipientEmail: params.customerEmail,
      notificationType: 'BOOKING_CONFIRMED',
      subject: `Charter Reservation Confirmed (${params.bookings.map((b) => b.referenceCode).join(', ')}) — Beast YATCH`,
      text: [...confirmParagraphs, '', `View Confirmation: ${params.confirmationUrl}`].join('\n\n'),
      html: buildBrandedHtml(
        'Charter Reservation Confirmed',
        confirmParagraphs,
        undefined,
        { label: 'View Official Confirmation', url: params.confirmationUrl }
      )
    });

    const receiptParagraphs = [
      `Hello ${params.customerName},`,
      `Thank you for your payment to Beast YATCH. Please retain this official receipt for your records.`,
      `Checkout Reference: ${params.checkoutReference} | Payment Reference: ${params.stripePaymentIntentId}${params.cardSummary ? ` | Card: ${params.cardSummary}` : ''}`,
      ...bookingLines,
      `Total Amount Paid: ${formattedPaid} (Status: SUCCEEDED)`
    ];

    await this.sendSafely({
      bookingId: params.primaryBookingId,
      recipientEmail: params.customerEmail,
      notificationType: 'PAYMENT_RECEIPT',
      subject: `Official Payment Receipt (${params.checkoutReference}) — ${formattedPaid}`,
      text: [...receiptParagraphs, '', `View Receipt & Booking: ${params.confirmationUrl}`].join('\n\n'),
      html: buildBrandedHtml(
        `Payment Receipt • ${formattedPaid}`,
        receiptParagraphs,
        undefined,
        { label: 'View Booking Dashboard', url: params.confirmationUrl }
      )
    });

    if (this.env.ADMIN_ALERT_EMAIL) {
      await this.sendSafely({
        bookingId: params.primaryBookingId,
        recipientEmail: this.env.ADMIN_ALERT_EMAIL,
        notificationType: 'ADMIN_ALERT',
        subject: `Paid Charter Confirmed (${params.checkoutReference}) — ${formattedPaid}`,
        text: `Confirmed paid charter (${params.checkoutReference} / ${params.stripePaymentIntentId}) for ${params.customerName} (${params.customerEmail}). Total paid: ${formattedPaid}.\n${bookingLines.join('\n')}`
      });
    }
  }

  async notifyRefundIssued(params: {
    bookingId?: string;
    referenceCode: string;
    customerName: string;
    customerEmail: string;
    yachtName: string;
    refundAmountCents: number;
    currency: string;
    stripeRefundId: string;
    isPartial: boolean;
    customerNote?: string | null;
  }): Promise<void> {
    const formattedRefund = `$${(params.refundAmountCents / 100).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })} ${params.currency.toUpperCase()}`;

    const safeNote = sanitizeCustomerFacingNote(params.customerNote);

    const paragraphs = [
      `Hello ${params.customerName},`,
      `A ${params.isPartial ? 'partial ' : 'full '}refund of ${formattedRefund} has been processed for your Beast YATCH reservation (${params.referenceCode} — ${params.yachtName}).`,
      `Refund Reference: ${params.stripeRefundId}${safeNote ? ` | Details: ${safeNote}` : ''}`,
      `Funds typically appear on your card statement within 5–10 business days depending on your card issuer.`
    ];

    await this.sendSafely({
      bookingId: params.bookingId,
      recipientEmail: params.customerEmail,
      notificationType: 'REFUND_ISSUED',
      subject: `Beast YATCH Refund Confirmation (${params.referenceCode}) — ${formattedRefund}`,
      text: paragraphs.join('\n\n'),
      html: buildBrandedHtml(`Refund Processed • ${formattedRefund}`, paragraphs)
    });
  }

  async notifyReconciliationAlert(params: {
    bookingId?: string;
    checkoutReference: string;
    stripePaymentIntentId: string;
    customerEmail: string;
    customerName: string;
    summary: string;
    autoRefunded: boolean;
  }): Promise<void> {
    if (this.env.ADMIN_ALERT_EMAIL) {
      await this.sendSafely({
        bookingId: params.bookingId,
        recipientEmail: this.env.ADMIN_ALERT_EMAIL,
        notificationType: 'RECONCILIATION_ALERT',
        subject: `[URGENT] Payment Reconciliation Notice (${params.checkoutReference})`,
        text: `Checkout ${params.checkoutReference} (Stripe PI: ${params.stripePaymentIntentId}) for ${params.customerName} (${params.customerEmail}): ${params.summary}`
      });
    }

    if (!params.autoRefunded) {
      const guestParagraphs = [
        `Hello ${params.customerName},`,
        `We detected an availability conflict while finalizing your charter reservation (${params.checkoutReference}).`,
        `Our Fort Lauderdale operations team has been alerted immediately to complete a full refund to your payment card and assist with alternative yacht availability.`
      ];
      await this.sendSafely({
        bookingId: params.bookingId,
        recipientEmail: params.customerEmail,
        notificationType: 'BOOKING_CANCELLED',
        subject: `Important Update Regarding Your Charter Checkout (${params.checkoutReference})`,
        text: guestParagraphs.join('\n\n'),
        html: buildBrandedHtml('Reservation Reconciliation Notice', guestParagraphs)
      });
    }
  }
}
