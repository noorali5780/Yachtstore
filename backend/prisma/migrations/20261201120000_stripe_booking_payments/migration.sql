-- YachtBeast Stripe Booking & Payment Integration Migration
-- Non-destructive additive migration preserving all existing bookings, customers, and constraints.
-- Reversible via ./down.sql

-- 1. Extend BookingStatus enum with checkout lifecycle states
ALTER TYPE "BookingStatus" ADD VALUE IF NOT EXISTS 'PENDING';
ALTER TYPE "BookingStatus" ADD VALUE IF NOT EXISTS 'COMPLETED';
ALTER TYPE "BookingStatus" ADD VALUE IF NOT EXISTS 'EXPIRED';

-- 2. Extend PaymentPlaceholderStatus enum on bookings.payment_status
ALTER TYPE "PaymentPlaceholderStatus" ADD VALUE IF NOT EXISTS 'PENDING';
ALTER TYPE "PaymentPlaceholderStatus" ADD VALUE IF NOT EXISTS 'REQUIRES_ACTION';
ALTER TYPE "PaymentPlaceholderStatus" ADD VALUE IF NOT EXISTS 'PROCESSING';
ALTER TYPE "PaymentPlaceholderStatus" ADD VALUE IF NOT EXISTS 'SUCCEEDED';
ALTER TYPE "PaymentPlaceholderStatus" ADD VALUE IF NOT EXISTS 'FAILED';
ALTER TYPE "PaymentPlaceholderStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';
ALTER TYPE "PaymentPlaceholderStatus" ADD VALUE IF NOT EXISTS 'REFUNDED';
ALTER TYPE "PaymentPlaceholderStatus" ADD VALUE IF NOT EXISTS 'PARTIALLY_REFUNDED';

-- 3. Extend NotificationType enum for receipts, refunds, and reconciliation alerts
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'PAYMENT_RECEIPT';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'REFUND_ISSUED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'RECONCILIATION_ALERT';

-- 4. Create dedicated PaymentStatus and RefundStatus enums
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PaymentStatus') THEN
    CREATE TYPE "PaymentStatus" AS ENUM (
      'PENDING',
      'REQUIRES_ACTION',
      'PROCESSING',
      'SUCCEEDED',
      'FAILED',
      'CANCELLED',
      'REFUNDED',
      'PARTIALLY_REFUNDED'
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'RefundStatus') THEN
    CREATE TYPE "RefundStatus" AS ENUM (
      'PENDING',
      'SUCCEEDED',
      'FAILED',
      'CANCELLED'
    );
  END IF;
END $$;

-- 5. Create payments table
CREATE TABLE "payments" (
    "id" UUID NOT NULL,
    "checkout_reference" TEXT NOT NULL,
    "customer_id" UUID NOT NULL,
    "stripe_payment_intent_id" TEXT NOT NULL,
    "stripe_customer_id" TEXT,
    "stripe_latest_charge_id" TEXT,
    "payment_method_brand" TEXT,
    "payment_method_last4" TEXT,
    "amount_cents" INTEGER NOT NULL,
    "amount_received_cents" INTEGER NOT NULL DEFAULT 0,
    "amount_refunded_cents" INTEGER NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "cart_fingerprint" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "failure_code" TEXT,
    "failure_message" TEXT,
    "reconciliation_required" BOOLEAN NOT NULL DEFAULT false,
    "reconciliation_reason" TEXT,
    "receipt_sent_at" TIMESTAMP(3),
    "paid_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payments_amounts_valid_chk" CHECK (
      "amount_cents" > 0 AND "amount_received_cents" >= 0 AND "amount_refunded_cents" >= 0
    )
);

CREATE UNIQUE INDEX "payments_checkout_reference_key" ON "payments"("checkout_reference");
CREATE UNIQUE INDEX "payments_stripe_payment_intent_id_key" ON "payments"("stripe_payment_intent_id");
CREATE UNIQUE INDEX "payments_idempotency_key_key" ON "payments"("idempotency_key");
CREATE INDEX "payments_customer_id_created_at_idx" ON "payments"("customer_id", "created_at");
CREATE INDEX "payments_status_expires_at_idx" ON "payments"("status", "expires_at");
CREATE INDEX "payments_reconciliation_required_idx" ON "payments"("reconciliation_required");

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 6. Create payment_refunds table
CREATE TABLE "payment_refunds" (
    "id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "stripe_refund_id" TEXT NOT NULL,
    "amount_cents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "status" "RefundStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "initiated_by_admin_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_refunds_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payment_refunds_amount_valid_chk" CHECK ("amount_cents" > 0)
);

CREATE UNIQUE INDEX "payment_refunds_stripe_refund_id_key" ON "payment_refunds"("stripe_refund_id");
CREATE INDEX "payment_refunds_payment_id_created_at_idx" ON "payment_refunds"("payment_id", "created_at");

ALTER TABLE "payment_refunds"
  ADD CONSTRAINT "payment_refunds_payment_id_fkey"
  FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "payment_refunds"
  ADD CONSTRAINT "payment_refunds_initiated_by_admin_id_fkey"
  FOREIGN KEY ("initiated_by_admin_id") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 7. Create stripe_webhook_events table for idempotent webhook processing
CREATE TABLE "stripe_webhook_events" (
    "id" UUID NOT NULL,
    "stripe_event_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "livemode" BOOLEAN NOT NULL DEFAULT false,
    "payment_id" UUID,
    "stripe_object_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PROCESSED',
    "error_message" TEXT,
    "processed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stripe_webhook_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "stripe_webhook_events_stripe_event_id_key" ON "stripe_webhook_events"("stripe_event_id");
CREATE INDEX "stripe_webhook_events_payment_id_idx" ON "stripe_webhook_events"("payment_id");
CREATE INDEX "stripe_webhook_events_event_type_created_at_idx" ON "stripe_webhook_events"("event_type", "created_at");

ALTER TABLE "stripe_webhook_events"
  ADD CONSTRAINT "stripe_webhook_events_payment_id_fkey"
  FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 8. Add checkout, reservation hold, billing, and payment tracking columns to bookings
ALTER TABLE "bookings"
  ADD COLUMN "checkout_group_id" UUID,
  ADD COLUMN "cart_item_id" TEXT,
  ADD COLUMN "payment_id" UUID,
  ADD COLUMN "hold_expires_at" TIMESTAMP(3),
  ADD COLUMN "guest_surcharge_cents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "amount_paid_cents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "amount_refunded_cents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "billing_details" JSONB,
  ADD COLUMN "terms_accepted_at" TIMESTAMP(3),
  ADD COLUMN "paid_at" TIMESTAMP(3),
  ADD COLUMN "cancelled_at" TIMESTAMP(3);

ALTER TABLE "bookings"
  ADD CONSTRAINT "bookings_payment_amounts_chk" CHECK (
    "amount_paid_cents" >= 0 AND "amount_refunded_cents" >= 0
  ),
  ADD CONSTRAINT "bookings_payment_id_fkey"
    FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "bookings_status_hold_expires_at_idx" ON "bookings"("status", "hold_expires_at");
CREATE INDEX "bookings_checkout_group_id_idx" ON "bookings"("checkout_group_id");
CREATE INDEX "bookings_payment_id_idx" ON "bookings"("payment_id");

-- 9. Seed administrative refund permission (SUPER_ADMIN & MANAGER only)
INSERT INTO "permissions" ("id", "code", "description")
VALUES (
  gen_random_uuid(),
  'payments:refund',
  'Issue full or partial Stripe refunds and reconcile payments'
)
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
CROSS JOIN "permissions" p
WHERE r."name" IN ('SUPER_ADMIN', 'MANAGER')
  AND p."code" = 'payments:refund'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
