-- Reversible Down Migration for 20261206120000_direct_stripe_payments
ALTER TYPE "PaymentPlaceholderStatus" ADD VALUE IF NOT EXISTS 'AWAITING_PROVIDER';
ALTER TYPE "PaymentPlaceholderStatus" ADD VALUE IF NOT EXISTS 'PENDING_INVOICE';
