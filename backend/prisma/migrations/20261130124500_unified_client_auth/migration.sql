-- Add client credentials & sessions for unified authentication portal
ALTER TABLE "customers"
  ADD COLUMN "username" TEXT,
  ADD COLUMN "password_hash" TEXT,
  ADD COLUMN "last_login_at" TIMESTAMP(3),
  ALTER COLUMN "phone" SET DEFAULT '';

CREATE UNIQUE INDEX "customers_username_key" ON "customers"("username");

CREATE TABLE "customer_sessions" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "csrf_token" TEXT NOT NULL,
    "ip_address" TEXT,
    "user_agent" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_sessions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "customer_sessions_token_hash_key" ON "customer_sessions"("token_hash");
CREATE INDEX "customer_sessions_customer_id_idx" ON "customer_sessions"("customer_id");
CREATE INDEX "customer_sessions_expires_at_idx" ON "customer_sessions"("expires_at");

ALTER TABLE "customer_sessions"
  ADD CONSTRAINT "customer_sessions_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
