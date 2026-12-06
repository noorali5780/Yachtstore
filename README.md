# Beast YATCH (`yatchbeast.store`) — Full-Stack Luxury Yacht Charter Platform

Full-stack luxury yacht charter booking, pricing, fleet catalog, and operations platform for South Florida (**Miami**, **Fort Lauderdale**, and **West Palm Beach**).

## Architecture & Tech Stack

- **Frontend (`frontend/`):** Astro 6 + TypeScript 5.7 + Stripe.js hybrid static/hydrated storefront & 7-tab Charter Operations Console (`/admin/`).
  - Pre-renders 50 luxury yacht models across 7 vessel categories (`Motor Yachts`, `Motorboats`, `Power Catamarans`, `Sailboats`, `Sailing Catamarans`, `Superyachts`, `Trawlers`) with progressive live hydration against `/api/v1/*`.
  - Dedicated customer flows: Fleet explorer (`/fleet/`), vessel detail & availability calculator (`/fleet/[slug]/`), multi-vessel Trip Cart (`/cart/`), Stripe checkout & reservation holds (`/booking/`), unified Sign In / Sign Up (`/login/`, `/signup/`), 6-digit Email OTP verification (`/verify-otp/`), password recovery (`/forgot-password/`), and Member Bookings portal (`/account/`).
- **Backend (`backend/`):** Node.js 22.12 + TypeScript 5.7 + Fastify 5 + Prisma 6 + Zod 4 REST API (`/api/v1`).
  - **Authentication & RBAC:** Argon2id password hashing, SHA-256 hashed opaque session cookies (`HttpOnly`, `Secure`, `SameSite=Lax`), constant-time `x-csrf-token` protection, 6-digit Email OTP via Resend, official Google OAuth 2.0 / OIDC with PKCE, and granular RBAC (`SUPER_ADMIN`, `MANAGER`, `OPERATOR`).
  - **Booking & Conflict Prevention:** Row-locked transactions (`SELECT ... FOR UPDATE`) combined with PostgreSQL `btree_gist` exclusion constraints (`bookings_no_overlap_confirmed`) to guarantee zero double-bookings.
  - **Payments:** Stripe `PaymentIntent` integration with 3D Secure support, reservation holds, verified webhook processing (`/api/v1/webhooks/stripe`), and admin refund reconciliation.
  - **Media Hardening:** Binary magic-byte validation (`file-type`), EXIF stripping, and `.webp` conversion via `sharp`.
- **Database:** PostgreSQL 17 managed via Prisma Migrations (`backend/prisma/migrations/`).
- **Gateway (`nginx/`):** Nginx reverse proxy serving immutable Astro static bundles and routing `/api/*` and `/uploads/*` to `yatchbeast-api:3000`.

---

## Repository Layout

```text
.
├── frontend/                  # Astro 6 storefront, customer portal & admin console
│   ├── public/                # Static assets, logos, destination imagery & 150-photo yacht catalog
│   └── src/                   # Astro pages, layouts, components, TypeScript client modules & CSS tokens
├── backend/                   # Fastify 5 + Prisma 6 + PostgreSQL 17 API service
│   ├── prisma/                # Schema, SQL migrations & catalog/pricing database seeder
│   ├── scripts/               # Build script, admin bootstrapper & staging rehearsal suite
│   ├── src/                   # Domain modules (auth, yachts, pricing, availability, bookings, payments, admin)
│   └── tests/                 # Automated Vitest integration & isolated Stripe verification suites
├── data/                      # Authoritative charter pricing workbook used by database seed
├── nginx/                     # Internal Nginx gateway & static asset caching configuration
├── deploy/                    # Multi-network production VPS Docker Compose definition
├── scripts/                   # Catalog & vessel data preparation utilities
├── .env.example               # Environment variable template (zero secrets)
└── docker-compose.yml         # Self-contained Docker Compose stack (Postgres 17 + API + Nginx)
```

---

## Quick Start

### 1. Configure Environment Variables

Copy `.env.example` to `.env` (and `backend/.env` for local non-Docker backend development) and populate your credentials:

```bash
cp .env.example .env
# Generate a strong 64-character hex session secret:
openssl rand -hex 32
```

> **Security Note:** Never commit `.env` files, API keys, database dumps, or private certificates to Git.

### 2. Local Development

**Backend API (`backend/`):**

```bash
cd backend
npm ci
npx prisma generate
npx prisma migrate deploy
npm run seed
ADMIN_BOOTSTRAP_EMAIL=admin@example.com \
ADMIN_BOOTSTRAP_USERNAME=admin \
ADMIN_BOOTSTRAP_PASSWORD='<STRONG_PASSWORD>' \
  npm run bootstrap:admin
npm run dev
```

**Frontend Storefront (`frontend/`):**

```bash
cd frontend
npm ci
npm run dev
```

### 3. Production Build & Docker Compose

```bash
# Build static Astro storefront into frontend/dist
cd frontend && npm ci && npm run build && cd ..

# Launch PostgreSQL 17, Fastify API, and Nginx gateway
docker compose up -d --build
```

---

## Additional Documentation

- [Backend Architecture & REST API Reference](backend/README.md)
- [External Authentication, Resend DNS & Google OAuth Setup](backend/AUTH_EXTERNAL_SETUP_GUIDE.md)
- [Stripe Configuration, Webhooks & Deployment Guide](backend/STRIPE_SETUP_AND_DEPLOYMENT_GUIDE.md)
