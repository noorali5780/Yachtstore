import crypto from 'node:crypto';
import type { AppEnv } from '../../config/env.js';
import type { FetchLike } from '../notifications/notifications.service.js';
import { BadRequestError, UnauthorizedError } from '../../utils/errors.js';
import { sha256Hex, timingSafeEqualStr } from '../../utils/crypto.js';

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS_URI = 'https://www.googleapis.com/oauth2/v3/certs';

interface JwkEntry extends crypto.JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

interface JwksCacheEntry {
  keys: JwkEntry[];
  expiresAt: number;
}

export interface VerifiedOidcIdentity {
  provider: 'GOOGLE';
  subject: string;
  email: string;
  emailVerified: boolean;
  fullName: string | null;
}

function decodeJwtSegment<T = Record<string, any>>(segment: string): T {
  try {
    const json = Buffer.from(segment, 'base64url').toString('utf8');
    return JSON.parse(json) as T;
  } catch {
    throw new UnauthorizedError('Malformed identity token.');
  }
}

export class OidcService {
  private readonly fetchImpl: FetchLike;
  private readonly jwksCache = new Map<string, JwksCacheEntry>();

  constructor(
    private readonly env: AppEnv,
    options?: { fetchImpl?: FetchLike }
  ) {
    this.fetchImpl = options?.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  isGoogleConfigured(): boolean {
    return Boolean(this.env.GOOGLE_CLIENT_ID && this.env.GOOGLE_CLIENT_SECRET);
  }

  buildGoogleAuthorizationUrl(params: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }): string {
    const url = new URL(GOOGLE_AUTH_ENDPOINT);
    url.searchParams.set('client_id', this.env.GOOGLE_CLIENT_ID);
    url.searchParams.set('redirect_uri', this.env.GOOGLE_REDIRECT_URI);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', params.state);
    url.searchParams.set('nonce', params.nonce);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('prompt', 'select_account');
    return url.toString();
  }

  private async getSigningJwk(jwksUri: string, kid: string): Promise<JwkEntry> {
    const now = Date.now();
    const cached = this.jwksCache.get(jwksUri);
    if (cached && cached.expiresAt > now) {
      const hit = cached.keys.find((k) => k.kid === kid);
      if (hit) return hit;
    }

    const res = await this.fetchImpl(jwksUri, {
      method: 'GET',
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      throw new UnauthorizedError('Unable to retrieve OAuth provider signing keys.');
    }
    const body = (await res.json()) as { keys?: JwkEntry[] };
    const keys = Array.isArray(body?.keys) ? body.keys : [];
    this.jwksCache.set(jwksUri, {
      keys,
      expiresAt: now + 60 * 60 * 1000
    });

    const matched = keys.find((k) => k.kid === kid);
    if (!matched) {
      throw new UnauthorizedError('Identity token signing key was not recognized.');
    }
    return matched;
  }

  private async verifySignedJwt(params: {
    idToken: string;
    jwksUri: string;
    allowedIssuers: string[];
    expectedAudience: string;
    expectedNonceHash: string;
  }): Promise<Record<string, any>> {
    const parts = params.idToken.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new UnauthorizedError('Invalid identity token structure.');
    }

    const [rawHeader, rawPayload, rawSignature] = parts;
    const header = decodeJwtSegment<{ alg?: string; kid?: string }>(rawHeader);
    if (header.alg !== 'RS256' || !header.kid) {
      throw new UnauthorizedError('Unsupported identity token signature algorithm.');
    }

    const jwk = await this.getSigningJwk(params.jwksUri, header.kid);
    let signatureValid = false;
    try {
      const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      signatureValid = crypto.verify(
        'RSA-SHA256',
        Buffer.from(`${rawHeader}.${rawPayload}`),
        publicKey,
        Buffer.from(rawSignature, 'base64url')
      );
    } catch {
      signatureValid = false;
    }

    if (!signatureValid) {
      throw new UnauthorizedError('Identity token cryptographic signature verification failed.');
    }

    const payload = decodeJwtSegment<Record<string, any>>(rawPayload);

    if (typeof payload.iss !== 'string' || !params.allowedIssuers.includes(payload.iss)) {
      throw new UnauthorizedError('Identity token issuer mismatch.');
    }

    const audMatches = Array.isArray(payload.aud)
      ? payload.aud.includes(params.expectedAudience)
      : payload.aud === params.expectedAudience;
    if (
      !audMatches ||
      (payload.azp !== undefined && payload.azp !== params.expectedAudience) ||
      (Array.isArray(payload.aud) && payload.aud.length > 1 && !payload.azp)
    ) {
      throw new UnauthorizedError('Identity token audience mismatch.');
    }

    const nowMs = Date.now();
    if (typeof payload.exp !== 'number' || payload.exp * 1000 <= nowMs - 30_000) {
      throw new UnauthorizedError('Identity token has expired.');
    }
    if (typeof payload.iat !== 'number' || payload.iat * 1000 > nowMs + 120_000) {
      throw new UnauthorizedError('Identity token issue timestamp is invalid.');
    }

    if (typeof payload.nonce !== 'string' || !payload.nonce) {
      throw new UnauthorizedError('Identity token is missing required OAuth nonce.');
    }
    const nonceMatches = timingSafeEqualStr(sha256Hex(payload.nonce), params.expectedNonceHash);
    if (!nonceMatches) {
      throw new UnauthorizedError('Identity token nonce verification failed.');
    }

    if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
      throw new UnauthorizedError('Identity token is missing subject identifier.');
    }

    return payload;
  }

  async completeGoogleAuthentication(params: {
    code: string;
    codeVerifier: string;
    expectedNonceHash: string;
  }): Promise<VerifiedOidcIdentity> {
    if (!this.isGoogleConfigured()) {
      throw new BadRequestError('Google authentication is not configured.');
    }

    const form = new URLSearchParams({
      code: params.code,
      client_id: this.env.GOOGLE_CLIENT_ID,
      client_secret: this.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: this.env.GOOGLE_REDIRECT_URI,
      grant_type: 'authorization_code',
      code_verifier: params.codeVerifier
    });

    const tokenRes = await this.fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    });

    if (!tokenRes.ok) {
      throw new UnauthorizedError('Google authorization code exchange failed.');
    }

    const tokenData = (await tokenRes.json()) as { id_token?: string };
    if (!tokenData?.id_token || typeof tokenData.id_token !== 'string') {
      throw new UnauthorizedError('Google token response did not include an ID token.');
    }

    const claims = await this.verifySignedJwt({
      idToken: tokenData.id_token,
      jwksUri: GOOGLE_JWKS_URI,
      allowedIssuers: ['https://accounts.google.com', 'accounts.google.com'],
      expectedAudience: this.env.GOOGLE_CLIENT_ID,
      expectedNonceHash: params.expectedNonceHash
    });

    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
    const emailVerified = claims.email_verified === true || claims.email_verified === 'true';
    if (!email || !emailVerified) {
      throw new UnauthorizedError('Google account must have a verified email address.');
    }

    const fullName =
      typeof claims.name === 'string' && claims.name.trim().length >= 2
        ? claims.name.trim()
        : [claims.given_name, claims.family_name]
            .filter((x) => typeof x === 'string' && x.trim())
            .join(' ')
            .trim() || null;

    return {
      provider: 'GOOGLE',
      subject: claims.sub.trim(),
      email,
      emailVerified: true,
      fullName
    };
  }
}
