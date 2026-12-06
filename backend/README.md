# YatchBeast (`yatchbeast.store`) — Production Backend & Operations Guide

## 1. Architecture Overview

The YatchBeast platform pairs the existing static **Astro 6** frontend (`yatchbeast-web`, `nginx:alpine`) with a dedicated, non-root **Node.js 22.12 + TypeScript + Fastify + Prisma + PostgreSQL 17** backend service (`yatchbeast-api`).

- **Public Ingress:** Central `caddy` (`proxy-frontend`) forwards `https://yatchbeast.store` traffic to `yatchbeast-web:80`.
- **Internal Reverse Proxy (`yatchbeast-web`):** Serves static HTML, CSS, JS, and `/catalog/*` images from `/srv/app-data/yatchbeast/html` and proxies `/api/*` and `/uploads/*` over `yatchbeast-internal` to `http://yatchbeast-api:3000`. **Zero central Caddy modifications are required.**
  - *Direct upstream reference (if ever needed in Caddy):* `yatchbeast-api:3000` on `yatchbeast-internal`.
- **Database (`shared-postgres`):** Dedicated `db_yatchbeast` PostgreSQL 17 database on `db-network`, accessed with restricted non-superuser credentials (`rolsuper=false, rolcreatedb=false`). Never exposed publicly.
- **Persistent Uploads:** Stored on the host at `/srv/app-data/yatchbeast/uploads` and mounted into `yatchbeast-api:/app/uploads`.

---

## 2. Database Schema (`db_yatchbeast`)

Managed via Prisma Migrations (`prisma/migrations/20261130000000_init/migration.sql`):

- **IAM & Audit:** `roles` (`SUPER_ADMIN`, `MANAGER`, `OPERATOR`), `permissions`, `role_permissions`, `admin_users` (Argon2id hashes), `admin_sessions` (SHA-256 hashed session tokens + per-session CSRF tokens), `audit_logs`.
- **Fleet Catalog:** `yacht_categories` (7 categories), `yachts` (50 seeded models + admin CRUD/archiving), `yacht_images` (150 catalog `.webp` references + operator uploads), `amenities`, `yacht_amenities`, `destinations` (`Miami, FL`, `Fort Lauderdale, FL`, `West Palm Beach, FL`), `yacht_destinations`.
- **Pricing Engine:** `pricing_rules` (`SEASONAL`, `WEEKEND`, `DURATION_DISCOUNT`, `GUEST_SURCHARGE`, `TAX_FEE`, `CUSTOM_DISCOUNT`), `additional_services` (optional onboard extras).
- **Bookings & Availability:** `customers` (protected PII), `bookings` (`ENQUIRY | APPROVED | CONFIRMED | REJECTED | CANCELLED`, authoritative breakdown JSONB, payment-intent placeholder), `booking_services`, `booking_status_history`, `availability_blocks`, `maintenance_periods`.
- **Database-Level Conflict Protection:**
  - PostgreSQL `btree_gist` exclusion constraint `bookings_no_overlap_confirmed`: prevents any two `CONFIRMED` bookings for the same `yacht_id` from overlapping on `daterange(start_date, end_date, '[)')`.
  - Combined with `SELECT id FROM yachts WHERE id = $1 FOR UPDATE` inside Prisma transactions.
- **Notifications & Settings:** `notifications` (tracks `SENT | FAILED | SKIPPED` without blocking bookings), `app_settings`.

---

## 3. REST API Reference (`/api/v1`)

Interactive OpenAPI/Swagger documentation is available at `/api/v1/docs` when `ENABLE_SWAGGER=true`.

### Public Endpoints
| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/v1/health` | Service readiness & PostgreSQL connectivity check |
| `GET` | `/api/v1/yachts` | Paginated, filterable, sortable public yacht catalog |
| `GET` | `/api/v1/yachts/:id` | Yacht detail by UUID or URL slug |
| `GET` | `/api/v1/categories` | Yacht categories |
| `GET` | `/api/v1/destinations` | South Florida planning areas & sample 3-day itineraries |
| `GET` | `/api/v1/amenities` | Vessel features & amenities |
| `GET` | `/api/v1/services` | Optional charter services & concierge extras |
| `GET` | `/api/v1/availability` | Server-side availability validation for `[startDate, endDate)` |
| `GET` | `/api/v1/availability/calendar` | Sanitized unavailable date intervals (zero customer PII) |
| `GET` / `POST` | `/api/v1/pricing/quote` | Authoritative backend charter quote & breakdown |
| `POST` | `/api/v1/bookings` | Submit charter booking enquiry (`ENQUIRY` status, idempotency-safe) |

### Authentication & Administrative Endpoints
All mutating routes require `yb_admin_session` (`HttpOnly; Secure; SameSite=Lax`) **and** matching `x-csrf-token` header.

| Method | Endpoint | Permission | Description |
| --- | --- | --- | --- |
| `POST` | `/api/v1/auth/login` | Public (Rate-limited: 8 / 15m) | Authenticate admin & issue session cookie + CSRF token |
| `POST` | `/api/v1/auth/logout` | Authenticated + CSRF | Revoke session & clear cookie |
| `GET` | `/api/v1/auth/me` | Authenticated | Current admin profile, role, permissions & CSRF token |
| `GET` | `/api/v1/auth/csrf` | Authenticated | Retrieve current session CSRF token |
| `GET` | `/api/v1/admin/dashboard` | Authenticated | Fleet, enquiry, reservation & customer KPIs |
| `GET` | `/api/v1/admin/bookings` | `bookings:read` | Search/filter booking enquiries & reservations |
| `GET` | `/api/v1/admin/bookings/:id` | `bookings:read` | Detailed booking, customer, notifications & status history |
| `PATCH` | `/api/v1/admin/bookings/:id` | `bookings:manage` | Approve, confirm, reject, cancel or update internal notes |
| `GET` | `/api/v1/admin/customers` | `customers:read` | Protected customer directory & charter counts |
| `GET` | `/api/v1/admin/customers/:id` | `customers:read` | Customer profile & full charter history |
| `PATCH` | `/api/v1/admin/customers/:id` | `customers:write` | Update VIP/Active/Suspended status & admin notes |
| `GET` | `/api/v1/admin/yachts` | `yachts:read` | All yachts including hidden & archived |
| `POST` | `/api/v1/admin/yachts` | `yachts:write` | Add new yacht to inventory |
| `PATCH` | `/api/v1/admin/yachts/:id` | `yachts:write` | Edit specs, berths, rates, visibility, featured, or restore |
| `DELETE` | `/api/v1/admin/yachts/:id` | `yachts:write` | Soft-archive yacht safely |
| `DELETE` | `/api/v1/admin/yachts/:id/images/:imageId` | `yachts:write` | Remove gallery image |
| `POST` | `/api/v1/admin/uploads` | `yachts:write` | Verify magic bytes, strip EXIF, convert to WebP & persist |
| `GET` | `/api/v1/admin/availability` | `availability:read` | View blocks, maintenance periods & confirmed bookings |
| `POST` | `/api/v1/admin/availability` | `availability:write` | Create unavailable block or maintenance period |
| `DELETE` | `/api/v1/admin/availability/:id` | `availability:write` | Remove block or maintenance period |
| `GET` | `/api/v1/admin/pricing` | `pricing:read` | List pricing rules & additional services |
| `POST` | `/api/v1/admin/pricing` | `pricing:write` | Create dynamic pricing rule |
| `PATCH` | `/api/v1/admin/pricing/:id` | `pricing:write` | Update or toggle pricing rule |
| `DELETE` | `/api/v1/admin/pricing/:id` | `pricing:write` | Delete pricing rule |
| `POST` | `/api/v1/admin/services` | `pricing:write` | Create optional charter service |
| `GET` | `/api/v1/admin/audit-logs` | `audit:read` | View chronological security & operations audit trail |
| `GET` / `POST` / `PATCH` | `/api/v1/admin/users` | `users:manage` | Manage administrator accounts (`SUPER_ADMIN`) |

---

## 4. Security Controls Implemented

1. **Password Hashing:** Argon2id (`memoryCost: 65536`, `timeCost: 3`, `parallelism: 1`) via `@node-rs/argon2`. Plaintext `localStorage` password storage from the static handoff has been completely removed.
2. **Session & CSRF Security:** 256-bit random session token stored only as SHA-256 hash in PostgreSQL; cookie set with `HttpOnly`, `Secure`, `SameSite=Lax`; constant-time CSRF token validation on all mutating admin endpoints.
3. **PCI / Card Safety:** Raw credit card fields were removed from `/cart/`; `POST /api/v1/bookings` uses `.strict()` Zod validation and explicitly rejects any `cardNumber`/`cvv`/`cvc` fields.
4. **Upload Hardening:** Magic-byte verification (`file-type` allowlist: `image/jpeg`, `image/png`, `image/webp`), pixel-bomb limit (`40M` pixels), full re-encoding to `.webp` via `sharp` (stripping EXIF/scripts), UUID filenames, served with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; img-src 'self'`.
5. **Network & Container Isolation:** Non-root container user (`node`, UID 1000), `no-new-privileges:true`, zero host ports published, no Docker socket mounted, CPU/RAM limits, and `npm audit` verified at **0 vulnerabilities** across all 164 packages.

---

## 5. Deployment Instructions (Phase 9 — Run After Owner Authorization)

1. **Back up current Compose & live HTML:**
   ```bash
   cp /opt/applications/yatchbeast/docker-compose.yml /opt/applications/yatchbeast/docker-compose.yml.bak
   rsync -a /srv/app-data/yatchbeast/html/ /srv/app-data/yatchbeast/html.pre-backend.bak/
   ```
2. **Publish built frontend (preserving `/catalog/*` images) & activate Compose:**
   ```bash
   rsync -a --delete --exclude='catalog/' /srv/app-data/yatchbeast/frontend-preview/dist/ /srv/app-data/yatchbeast/html/
   rsync -a /srv/app-data/yatchbeast/frontend-preview/dist/catalog/ /srv/app-data/yatchbeast/html/catalog/
   cp /opt/applications/yatchbeast/docker-compose.backend.yml /opt/applications/yatchbeast/docker-compose.yml
   cd /opt/applications/yatchbeast && docker compose up -d --build
   ```
3. **Rotate bootstrap administrator password:**
   Sign in at `https://yatchbeast.store/login/` (username `admin` / `admin@yatchbeast.store`) or run `npm run bootstrap:admin` with a new strong password.

---

## 6. Backup & Recovery Instructions

- **Database Backup (`db_yatchbeast` only):**
  ```bash
  set -a && source /opt/applications/yatchbeast/.env && set +a
  docker exec -e PGPASSWORD="$DATABASE_PASSWORD" shared-postgres \
    pg_dump -U "$DATABASE_USER" -Fc "$DATABASE_NAME" > /srv/app-data/yatchbeast/db_yatchbeast_$(date +%F).dump
  ```
- **Uploads & Static Assets Backup:**
  ```bash
  tar -czf /srv/app-data/yatchbeast/uploads_$(date +%F).tar.gz -C /srv/app-data/yatchbeast uploads
  ```
- **Rollback to Pre-Backend Static Site:**
  ```bash
  cp /opt/applications/yatchbeast/docker-compose.yml.bak /opt/applications/yatchbeast/docker-compose.yml
  rsync -a --delete /srv/app-data/yatchbeast/html.pre-backend.bak/ /srv/app-data/yatchbeast/html/
  cd /opt/applications/yatchbeast && docker compose up -d --remove-orphans
  ```

---

## 7. Remaining Limitations

1. **SMTP Credentials:** `EMAIL_ENABLED` defaults to `false` until external SMTP credentials (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`) are added to `/opt/applications/yatchbeast/.env`. While disabled, notifications are safely recorded in the `notifications` table with status `SKIPPED`.
2. **Direct Stripe Payment Connection:** Paste your Stripe Secret API Key into `STRIPE_API_KEY` (or `STRIPE_SECRET_KEY`) in `.env` — or save it directly inside `/admin/` → **Payments & Stripe** (AES-256-GCM encrypted at rest). Direct Stripe Hosted Checkout works immediately with a single secret key; adding `STRIPE_PUBLISHABLE_KEY` also enables inline Stripe Elements on `/booking/`.
3. **Manufacturer Photo Rights:** As documented in `Photo_Sources.csv`, the 150 reference catalog images carry `Reference only. Commercial reuse permission unverified.` Operators can replace individual yacht photos via the `/admin/` upload tool as licensed hull photography is supplied.
