-- Three-method customer authentication: Email + OTP, Google OIDC, Apple Sign-In, Password Reset
-- Non-destructive migration preserving all existing customers, bookings, and relationships

-- 1. Extend NotificationType enum
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'OTP_REGISTRATION';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'OTP_LOGIN';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'OTP_LINK_IDENTITY';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'PASSWORD_RESET';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'PASSWORD_CHANGED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'SECURITY_ALERT';

-- 2. Create AuthProvider and OtpChallengePurpose enums
CREATE TYPE "AuthProvider" AS ENUM ('EMAIL', 'GOOGLE', 'APPLE');
CREATE TYPE "OtpChallengePurpose" AS ENUM ('REGISTER_VERIFY', 'LOGIN_VERIFY', 'LINK_IDENTITY');

-- 3. Extend customers table without modifying or deleting existing records
ALTER TABLE "customers"
  ADD COLUMN "email_verified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "email_verified_at" TIMESTAMP(3),
  ADD COLUMN "is_private_relay_email" BOOLEAN NOT NULL DEFAULT false;

-- 4. Create customer_identities table (supports EMAIL, GOOGLE, APPLE without auto-merging)
CREATE TABLE "customer_identities" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "provider" "AuthProvider" NOT NULL,
    "provider_subject" TEXT NOT NULL,
    "provider_email" TEXT,
    "email_verified" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_identities_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "customer_identities_provider_provider_subject_key"
  ON "customer_identities"("provider", "provider_subject");
CREATE UNIQUE INDEX "customer_identities_customer_id_provider_key"
  ON "customer_identities"("customer_id", "provider");
CREATE INDEX "customer_identities_customer_id_idx"
  ON "customer_identities"("customer_id");

ALTER TABLE "customer_identities"
  ADD CONSTRAINT "customer_identities_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 5. Create email_otp_challenges table (6-digit CSPRNG OTP stored hashed, 5m expiry, single-use)
CREATE TABLE "email_otp_challenges" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "purpose" "OtpChallengePurpose" NOT NULL,
    "code_hash" TEXT NOT NULL,
    "pending_data" JSONB,
    "redirect_path" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 5,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "resend_available_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "invalidated_at" TIMESTAMP(3),
    "ip_address" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_otp_challenges_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "email_otp_challenges_customer_id_purpose_created_at_idx"
  ON "email_otp_challenges"("customer_id", "purpose", "created_at");
CREATE INDEX "email_otp_challenges_expires_at_idx"
  ON "email_otp_challenges"("expires_at");

ALTER TABLE "email_otp_challenges"
  ADD CONSTRAINT "email_otp_challenges_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 6. Create password_reset_tokens table
CREATE TABLE "password_reset_tokens" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "invalidated_at" TIMESTAMP(3),
    "ip_address" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "password_reset_tokens_token_hash_key"
  ON "password_reset_tokens"("token_hash");
CREATE INDEX "password_reset_tokens_customer_id_created_at_idx"
  ON "password_reset_tokens"("customer_id", "created_at");
CREATE INDEX "password_reset_tokens_expires_at_idx"
  ON "password_reset_tokens"("expires_at");

ALTER TABLE "password_reset_tokens"
  ADD CONSTRAINT "password_reset_tokens_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 7. Create oauth_state_challenges table (OAuth 2.0 / OIDC state, nonce, and PKCE verification)
CREATE TABLE "oauth_state_challenges" (
    "id" UUID NOT NULL,
    "provider" "AuthProvider" NOT NULL,
    "state_hash" TEXT NOT NULL,
    "nonce_hash" TEXT NOT NULL,
    "code_verifier" TEXT,
    "redirect_path" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "ip_address" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oauth_state_challenges_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "oauth_state_challenges_state_hash_key"
  ON "oauth_state_challenges"("state_hash");
CREATE INDEX "oauth_state_challenges_expires_at_idx"
  ON "oauth_state_challenges"("expires_at");

-- 8. Backfill EMAIL identity for any pre-existing password-registered customer
UPDATE "customers"
SET "email_verified" = true,
    "email_verified_at" = COALESCE("last_login_at", "created_at")
WHERE "password_hash" IS NOT NULL;

INSERT INTO "customer_identities" (
  "id",
  "customer_id",
  "provider",
  "provider_subject",
  "provider_email",
  "email_verified",
  "created_at",
  "updated_at"
)
SELECT
  gen_random_uuid(),
  "id",
  'EMAIL'::"AuthProvider",
  LOWER("email"),
  LOWER("email"),
  true,
  "created_at",
  CURRENT_TIMESTAMP
FROM "customers"
WHERE "password_hash" IS NOT NULL
ON CONFLICT DO NOTHING;
