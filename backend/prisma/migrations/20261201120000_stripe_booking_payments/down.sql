-- Reversible Rollback Migration for 20261201120000_stripe_booking_payments
-- Safely removes Stripe payment tables/columns while preserving all pre-existing bookings & customers.

BEGIN;

-- 1. Remove payments:refund RBAC permission grant
DELETE FROM "role_permissions"
WHERE "permission_id" IN (SELECT "id" FROM "permissions" WHERE "code" = 'payments:refund');

DELETE FROM "permissions" WHERE "code" = 'payments:refund';

-- 2. Drop additive bookings foreign key, indexes, check constraint, and columns
ALTER TABLE "bookings" DROP CONSTRAINT IF EXISTS "bookings_payment_id_fkey";
ALTER TABLE "bookings" DROP CONSTRAINT IF EXISTS "bookings_payment_amounts_chk";
DROP INDEX IF EXISTS "bookings_status_hold_expires_at_idx";
DROP INDEX IF EXISTS "bookings_checkout_group_id_idx";
DROP INDEX IF EXISTS "bookings_payment_id_idx";

ALTER TABLE "bookings"
  DROP COLUMN IF EXISTS "checkout_group_id",
  DROP COLUMN IF EXISTS "cart_item_id",
  DROP COLUMN IF EXISTS "payment_id",
  DROP COLUMN IF EXISTS "hold_expires_at",
  DROP COLUMN IF EXISTS "guest_surcharge_cents",
  DROP COLUMN IF EXISTS "amount_paid_cents",
  DROP COLUMN IF EXISTS "amount_refunded_cents",
  DROP COLUMN IF EXISTS "billing_details",
  DROP COLUMN IF EXISTS "terms_accepted_at",
  DROP COLUMN IF EXISTS "paid_at",
  DROP COLUMN IF EXISTS "cancelled_at";

-- 3. Drop webhook events, refunds, and payments tables + dedicated enums
DROP TABLE IF EXISTS "stripe_webhook_events";
DROP TABLE IF EXISTS "payment_refunds";
DROP TABLE IF EXISTS "payments";
DROP TYPE IF EXISTS "RefundStatus";
DROP TYPE IF EXISTS "PaymentStatus";

-- 4. Safely normalize any rows using newly added enum values before restoring original enums
ALTER TABLE "bookings" DROP CONSTRAINT IF EXISTS "bookings_no_overlap_confirmed";

UPDATE "bookings" SET "status" = 'ENQUIRY' WHERE "status"::text = 'PENDING';
UPDATE "bookings" SET "status" = 'CONFIRMED' WHERE "status"::text = 'COMPLETED';
UPDATE "bookings" SET "status" = 'CANCELLED' WHERE "status"::text = 'EXPIRED';

UPDATE "booking_status_history" SET "from_status" = 'ENQUIRY' WHERE "from_status"::text = 'PENDING';
UPDATE "booking_status_history" SET "from_status" = 'CONFIRMED' WHERE "from_status"::text = 'COMPLETED';
UPDATE "booking_status_history" SET "from_status" = 'CANCELLED' WHERE "from_status"::text = 'EXPIRED';

UPDATE "booking_status_history" SET "to_status" = 'ENQUIRY' WHERE "to_status"::text = 'PENDING';
UPDATE "booking_status_history" SET "to_status" = 'CONFIRMED' WHERE "to_status"::text = 'COMPLETED';
UPDATE "booking_status_history" SET "to_status" = 'CANCELLED' WHERE "to_status"::text = 'EXPIRED';

UPDATE "bookings"
SET "payment_status" = 'AWAITING_PROVIDER'
WHERE "payment_status"::text NOT IN ('NOT_REQUIRED', 'AWAITING_PROVIDER', 'PENDING_INVOICE');

UPDATE "notifications"
SET "notification_type" = 'RESERVATION_UPDATED'
WHERE "notification_type"::text IN ('PAYMENT_RECEIPT', 'REFUND_ISSUED', 'RECONCILIATION_ALERT');

-- Restore BookingStatus
ALTER TYPE "BookingStatus" RENAME TO "BookingStatus_old";
CREATE TYPE "BookingStatus" AS ENUM ('ENQUIRY', 'APPROVED', 'CONFIRMED', 'REJECTED', 'CANCELLED');
ALTER TABLE "bookings" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "bookings" ALTER COLUMN "status" TYPE "BookingStatus" USING ("status"::text::"BookingStatus");
ALTER TABLE "bookings" ALTER COLUMN "status" SET DEFAULT 'ENQUIRY';
ALTER TABLE "booking_status_history" ALTER COLUMN "from_status" TYPE "BookingStatus" USING ("from_status"::text::"BookingStatus");
ALTER TABLE "booking_status_history" ALTER COLUMN "to_status" TYPE "BookingStatus" USING ("to_status"::text::"BookingStatus");
DROP TYPE "BookingStatus_old";

ALTER TABLE "bookings"
  ADD CONSTRAINT "bookings_no_overlap_confirmed"
    EXCLUDE USING gist (
      "yacht_id" WITH =,
      daterange("start_date", "end_date", '[)') WITH &&
    ) WHERE ("status" = 'CONFIRMED');

-- Restore PaymentPlaceholderStatus
ALTER TYPE "PaymentPlaceholderStatus" RENAME TO "PaymentPlaceholderStatus_old";
CREATE TYPE "PaymentPlaceholderStatus" AS ENUM ('NOT_REQUIRED', 'AWAITING_PROVIDER', 'PENDING_INVOICE');
ALTER TABLE "bookings" ALTER COLUMN "payment_status" DROP DEFAULT;
ALTER TABLE "bookings" ALTER COLUMN "payment_status" TYPE "PaymentPlaceholderStatus" USING ("payment_status"::text::"PaymentPlaceholderStatus");
ALTER TABLE "bookings" ALTER COLUMN "payment_status" SET DEFAULT 'AWAITING_PROVIDER';
DROP TYPE "PaymentPlaceholderStatus_old";

-- Restore NotificationType
ALTER TYPE "NotificationType" RENAME TO "NotificationType_old";
CREATE TYPE "NotificationType" AS ENUM (
  'ENQUIRY_RECEIVED',
  'ADMIN_ALERT',
  'BOOKING_APPROVED',
  'BOOKING_REJECTED',
  'BOOKING_CONFIRMED',
  'BOOKING_CANCELLED',
  'RESERVATION_UPDATED',
  'OTP_REGISTRATION',
  'OTP_LOGIN',
  'OTP_LINK_IDENTITY',
  'PASSWORD_RESET',
  'PASSWORD_CHANGED',
  'SECURITY_ALERT'
);
ALTER TABLE "notifications" ALTER COLUMN "notification_type" TYPE "NotificationType" USING ("notification_type"::text::"NotificationType");
DROP TYPE "NotificationType_old";

COMMIT;
