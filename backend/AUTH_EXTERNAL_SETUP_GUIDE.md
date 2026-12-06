# YachtBeast (`yatchbeast.store`) — External Authentication & Email Setup Guide

This guide documents the external credentials and DNS records for YachtBeast's authentication system:
1. **Resend** transactional email delivery (`no-reply@auth.yatchbeast.store` on `auth.yatchbeast.store`)
2. **Namecheap DNS** verification, SPF, DKIM, and DMARC records (without installing Postfix, Dovecot, or any mail server on the VPS)
3. **Continue with Google** (Official OAuth 2.0 / OpenID Connect)
4. **Production `.env` variables** on the VPS (`/opt/applications/yatchbeast/.env`)

---

## 1. Resend Account, Sending Domain & API Key

YachtBeast dispatches registration OTPs, sign-in OTPs, password recovery links, password-change alerts, security notifications, and charter booking notifications via Resend's HTTPS API (`https://api.resend.com/emails`) from **`no-reply@auth.yatchbeast.store`**.

1. Sign in to `https://resend.com` → **Domains** → add sending domain **`auth.yatchbeast.store`**.
2. Copy the DNS records shown in Resend into Namecheap (Section 2 below) and click **Verify DNS Records** until `auth.yatchbeast.store` shows **Verified**.
3. Ensure your `RESEND_API_KEY` in `/opt/applications/yatchbeast/.env` has **Sending access** for `auth.yatchbeast.store`.

---

## 2. Namecheap DNS Verification, SPF, DKIM & DMARC (`yatchbeast.store`)

> **Namecheap Host Field Rule:** Namecheap automatically appends `.yatchbeast.store` to the **Host** column. Never paste `.yatchbeast.store` at the end of the **Host** field in Namecheap.

In **Namecheap** → **Domain List** → **Manage** (`yatchbeast.store`) → **Advanced DNS** (keeping existing `A` / `CNAME` web records untouched):

| Purpose | Namecheap Record Type | Namecheap **Host** Field (strip `.yatchbeast.store`) | **Value** / **Mail Server** | Priority | TTL |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DKIM Verification** | `TXT Record` | `resend._domainkey.auth` | *(Exact DKIM `p=...` string shown in Resend dashboard)* | — | Automatic |
| **SPF Bounce Return-Path (MX)** | `MX Record` | `send.auth` *(or exact bounce host shown by Resend)* | *(Exact MX mail server shown in Resend dashboard)* | `10` *(or exact priority shown in Resend)* | Automatic |
| **SPF Authorization** | `TXT Record` | `send.auth` *(matching the SPF host shown by Resend)* | *(Exact `v=spf1 include:... ~all` value shown in Resend dashboard)* | — | Automatic |
| **DMARC Policy** | `TXT Record` | `_dmarc.auth` | `v=DMARC1; p=quarantine; adkim=s; aspf=s; pct=100` *(or your preferred DMARC policy)* | — | Automatic |

---

## 3. Google OAuth 2.0 / OpenID Connect

In **Google Cloud Console** → **APIs & Services** → **Credentials** → your Web OAuth 2.0 Client ID:
- **Authorized JavaScript origins:** `https://yatchbeast.store`
- **Authorized redirect URIs:** `https://yatchbeast.store/api/v1/auth/google/callback`
- Ensure **OAuth Consent Screen** has `yatchbeast.store` under Authorized Domains and is published to **In production** so external customers can sign in.

---

## 4. Production Environment Variables (`/opt/applications/yatchbeast/.env`)

```dotenv
EMAIL_PROVIDER=resend
RESEND_API_KEY=<YOUR_RESEND_API_KEY>
RESEND_API_URL=https://api.resend.com/emails
AUTH_EMAIL_DOMAIN=auth.yatchbeast.store
AUTH_EMAIL_FROM="Beast YATCH <no-reply@auth.yatchbeast.store>"
EMAIL_FROM="Beast YATCH <no-reply@auth.yatchbeast.store>"

OTP_TTL_SECONDS=300
OTP_RESEND_COOLDOWN_SECONDS=60
OTP_MAX_ATTEMPTS=5
PASSWORD_RESET_TTL_MINUTES=30

GOOGLE_CLIENT_ID=<YOUR_GOOGLE_OAUTH_CLIENT_ID>
GOOGLE_CLIENT_SECRET=<YOUR_GOOGLE_OAUTH_CLIENT_SECRET>
GOOGLE_REDIRECT_URI=https://yatchbeast.store/api/v1/auth/google/callback
```
