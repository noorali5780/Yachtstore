-- YachtBeast Direct Stripe Payment Activation Migration
-- Removes legacy AWAITING_PROVIDER / PENDING_INVOICE placeholder states and sets PENDING as default.

-- 1. Migrate any legacy placeholder statuses on existing bookings without data loss
UPDATE "bookings"
SET "payment_status" = CASE
  WHEN "amount_paid_cents" > 0 THEN 'SUCCEEDED'::"PaymentPlaceholderStatus"
  WHEN "status"::text IN ('CANCELLED', 'REJECTED', 'EXPIRED') THEN 'CANCELLED'::"PaymentPlaceholderStatus"
  ELSE 'PENDING'::"PaymentPlaceholderStatus"
END
WHERE "payment_status"::text NOT IN (
  'NOT_REQUIRED',
  'PENDING',
  'REQUIRES_ACTION',
  'PROCESSING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'REFUNDED',
  'PARTIALLY_REFUNDED'
);

-- 2. Replace PaymentPlaceholderStatus enum cleanly without AWAITING_PROVIDER or PENDING_INVOICE
ALTER TABLE "bookings" ALTER COLUMN "payment_status" DROP DEFAULT;

ALTER TYPE "PaymentPlaceholderStatus" RENAME TO "PaymentPlaceholderStatus_legacy";

CREATE TYPE "PaymentPlaceholderStatus" AS ENUM (
  'NOT_REQUIRED',
  'PENDING',
  'REQUIRES_ACTION',
  'PROCESSING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'REFUNDED',
  'PARTIALLY_REFUNDED'
);

ALTER TABLE "bookings"
  ALTER COLUMN "payment_status" TYPE "PaymentPlaceholderStatus"
  USING ("payment_status"::text::"PaymentPlaceholderStatus");

ALTER TABLE "bookings"
  ALTER COLUMN "payment_status" SET DEFAULT 'PENDING'::"PaymentPlaceholderStatus";

DROP TYPE "PaymentPlaceholderStatus_legacy";
