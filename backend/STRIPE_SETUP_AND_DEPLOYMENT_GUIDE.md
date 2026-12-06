# YachtBeast (`yatchbeast.store`) — Stripe Configuration, Migration & Deployment Guide

This document provides step-by-step developer and administrator instructions for configuring Stripe card payments, registering the verified webhook endpoint, reviewing and applying the reversible PostgreSQL migration, deploying the staged build, and transitioning safely from **Stripe Test Mode** to **Stripe Live Mode**.

---

## 1. Configure an Eligible Stripe Business Account & Complete Verification

1. Sign in or create a dedicated Stripe account at `https://dashboard.stripe.com/register` for **Beast YATCH** (`https://yatchbeast.store`).
2. Navigate to **Settings → Account details** and **Settings → Business**:
   - **Legal Business Name & DBA:** Enter your registered Florida entity details and public statement descriptor **`BEAST YATCH`** (up to 22 characters, shown on customer bank statements).
   - **Business Website:** `https://yatchbeast.store` (ensure `/terms/` cancellation and weather rescheduling policies remain publicly accessible for Stripe underwriting).
   - **Industry / MCC:** Boat Leases and Boat Rentals / Maritime Charter Services (`MCC 4457`).
   - **Support Contact:** `concierge@yatchbeast.store` and your verified support phone number + address (`5420 Lagoon Drive, Fort Lauderdale, FL 33312`).
3. Complete **Identity, Beneficial Ownership, Tax ID (EIN), and USD Settlement Bank Account** verification under **Settings → Compliance and documents**, and enable **Two-Factor Authentication (2FA)** on all Stripe Dashboard administrator accounts.

---

## 2. Obtain Stripe Test Mode Credentials

> **Security Rule:** Keep **Test Mode** toggled **ON** in the top-right corner of the Stripe Dashboard throughout initial setup and verification. Never commit keys to Git or expose `STRIPE_SECRET_KEY` or `STRIPE_WEBHOOK_SECRET` in frontend code.

1. In Stripe Dashboard (**Test mode** enabled), open **Developers → API keys**.
2. Copy:
   - **Publishable key:** starts with `pk_test_...`
   - **Secret key** (or restricted backend key with `PaymentIntents: Write`, `Charges: Read`, `Refunds: Write`, `Webhook Endpoints: Read`): starts with `sk_test_...` (or `rk_test_...`).

---

## 3. Register the YachtBeast Webhook Endpoint in Stripe

Based on `/srv/app-data/yatchbeast/nginx/default.conf` (`location /api/ -> http://yatchbeast-api:3000`) and Fastify route registration in `src/modules/payments/payments.routes.ts`, the exact public webhook endpoint URL is:

```text
https://yatchbeast.store/api/v1/webhooks/stripe
```

1. In Stripe Dashboard (**Test mode**), navigate to **Developers → Webhooks → Add destination / Add endpoint**.
2. **Endpoint URL:** `https://yatchbeast.store/api/v1/webhooks/stripe`
3. **Events to listen to** — select these exact **6 events**:
   - `payment_intent.succeeded`
   - `payment_intent.processing`
   - `payment_intent.requires_action`
   - `payment_intent.payment_failed`
   - `payment_intent.canceled`
   - `charge.refunded`
4. Click **Add endpoint**, then click **Reveal** under **Signing secret** and copy the value starting with `whsec_...`.

---

## 4. Coordinate Receipt Emails & Supported Card Payment Methods

### A. Prevent Duplicate Receipt Emails
YachtBeast's backend (`NotificationsService` via Resend on `auth.yatchbeast.store`) automatically sends branded **Charter Reservation Confirmed** (`BOOKING_CONFIRMED`) and **Official Payment Receipt** (`PAYMENT_RECEIPT`) emails—plus **Refund Confirmation** (`REFUND_ISSUED`) emails—and intentionally omits `receipt_email` when creating Stripe `PaymentIntent`s.

To guarantee Stripe never dispatches a duplicate receipt email:
1. Open **Settings → Emails** in the Stripe Dashboard.
2. Under **Email customers about**:
   - Toggle **Successful payments** → **OFF**
   - Toggle **Refunds** → **OFF**

### B. Configure Supported Card Methods & 3D Secure
1. Open **Settings → Payment methods** in Stripe Dashboard.
2. Confirm **Cards** (Visa, Mastercard, American Express, Discover, eligible debit and credit cards) is **Enabled**.
3. Open **Radar → Rules** and verify that 3D Secure (`Request 3D Secure if 3D Secure is required for card` / `supported`) remains active; YachtBeast sets `request_three_d_secure: 'automatic'` on every `PaymentIntent` and handles 3DS challenges inline or via `/booking/confirmation/` server verification.

---

## 5. Connect Your Stripe API Key (2 Easy Options)

### Option A — Environment Variable (`.env`)
Paste your single Stripe Secret API Key into `/opt/applications/yatchbeast/.env` (`0600`):

```dotenv
STRIPE_API_KEY=sk_live_...
# Optional: Add STRIPE_PUBLISHABLE_KEY=pk_live_... to also enable inline Stripe Elements on /booking/
# Optional: Add STRIPE_WEBHOOK_SECRET=whsec_... for async webhook events (/api/v1/webhooks/stripe)
STRIPE_CURRENCY=usd
CHECKOUT_HOLD_MINUTES=15
```

### Option B — Admin Console UI (`/admin/` → Payments & Stripe)
Sign in as `SUPER_ADMIN` at `https://yatchbeast.store/admin/`, open the **Payments & Stripe** tab, paste your `sk_live_...` (or `sk_test_...`) API key, and click **Verify & Connect Stripe API Key**. Keys saved via the Admin Console are encrypted at rest with AES-256-GCM and activate immediately without restarting containers.

Template reference files (containing zero secrets):
- `/opt/applications/yatchbeast/.env.example`
- `/srv/app-data/yatchbeast/backend/.env.example`

---

## 6. Review & Apply Pending Database Migration + Deploy Staged Build

Pending migration files prepared for review (not yet executed on production):
- **Up Migration:** `/srv/app-data/yatchbeast/backend/prisma/migrations/20261201120000_stripe_booking_payments/migration.sql`
- **Reversible Down Rollback:** `/srv/app-data/yatchbeast/backend/prisma/migrations/20261201120000_stripe_booking_payments/down.sql`

### Step-by-Step Controlled Deployment (Run After Owner Approval)

```bash
# 1. Back up production database & current static HTML before changes
set -a && source /opt/applications/yatchbeast/.env && set +a
docker exec -e PGPASSWORD="$DATABASE_PASSWORD" shared-postgres \
  pg_dump -U "$DATABASE_USER" -Fc "$DATABASE_NAME" > /srv/app-data/yatchbeast/db_yatchbeast_pre_stripe_$(date +%F).dump
rsync -a /srv/app-data/yatchbeast/html/ /srv/app-data/yatchbeast/html.pre-stripe.bak/

# 2. Apply pending Prisma migration to isolated test DB first and run full integration suite
cd /srv/app-data/yatchbeast/backend
DATABASE_URL="postgresql://${DATABASE_USER}:${DATABASE_PASSWORD}@127.0.0.1:5432/db_yatchbeast_test" npx prisma migrate deploy

# 3. Apply non-destructive migration to db_yatchbeast via yatchbeast-api container network
cd /opt/applications/yatchbeast
docker compose build api
docker compose run --rm api npx prisma migrate deploy

# 4. Publish staged Astro frontend build (preserving /catalog/* images) & restart API
rsync -a --delete --exclude='catalog/' /srv/app-data/yatchbeast/frontend-preview/dist/ /srv/app-data/yatchbeast/html/
rsync -a /srv/app-data/yatchbeast/frontend-preview/dist/catalog/ /srv/app-data/yatchbeast/html/catalog/
cd /opt/applications/yatchbeast && docker compose up -d api
```

### Reversible Rollback Procedure (If Ever Required)

```bash
set -a && source /opt/applications/yatchbeast/.env && set +a
docker exec -i -e PGPASSWORD="$DATABASE_PASSWORD" shared-postgres \
  psql -U "$DATABASE_USER" -d "$DATABASE_NAME" < /srv/app-data/yatchbeast/backend/prisma/migrations/20261201120000_stripe_booking_payments/down.sql
rsync -a --delete /srv/app-data/yatchbeast/html.pre-stripe.bak/ /srv/app-data/yatchbeast/html/
```

---

## 7. Transitioning Safely from Stripe Test Mode to Live Mode

Perform live cutover **only** after verifying test payments (`4242 4242 4242 4242`), declined cards (`4000 0000 0000 0002`), and 3D Secure authentication (`4000 0027 6000 3184`) in Stripe Test Mode:

1. Toggle **Test mode OFF** (switch to **Live mode**) in Stripe Dashboard after account verification shows **Active / Payouts Enabled**.
2. Under **Live mode → Developers → Webhooks**, register `https://yatchbeast.store/api/v1/webhooks/stripe` with the same 6 events (`payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.requires_action`, `payment_intent.payment_failed`, `payment_intent.canceled`, `charge.refunded`) and copy the **live** `whsec_...` signing secret.
3. Under **Live mode → Developers → API keys**, copy your **live** `pk_live_...` and `sk_live_...` keys.
4. Confirm **Live mode → Settings → Emails** also has automatic Stripe customer receipts toggled **OFF**.
5. Replace `STRIPE_PUBLISHABLE_KEY`, `STRIPE_SECRET_KEY`, and `STRIPE_WEBHOOK_SECRET` in `/opt/applications/yatchbeast/.env` (`0600`) and recreate `yatchbeast-api`:
   ```bash
   cd /opt/applications/yatchbeast && docker compose up -d api
   ```
6. Verify `GET https://yatchbeast.store/api/v1/health` returns `200 OK` and monitor **Developers → Webhooks** in Stripe Dashboard for `200 OK` delivery responses.
