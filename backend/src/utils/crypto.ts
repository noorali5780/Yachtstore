import { Algorithm, hash, verify } from '@node-rs/argon2';
import crypto from 'node:crypto';

export async function hashPassword(password: string): Promise<string> {
  return hash(password, {
    algorithm: Algorithm.Argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1
  });
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function generateBase64UrlToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function pkceChallengeS256(codeVerifier: string): string {
  return crypto.createHash('sha256').update(codeVerifier).digest('base64url');
}

/**
 * Generates a cryptographically secure 6-digit numeric OTP (100000 - 999999).
 */
export function generateSixDigitOtp(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

/**
 * Computes a domain-separated HMAC-SHA256 digest of an OTP bound to its challenge UUID.
 * Raw OTP codes are never stored in PostgreSQL or written to logs.
 */
export function hashOtpCode(secret: string, challengeId: string, otp: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`yb-email-otp:v1:${challengeId}:${otp}`)
    .digest('hex');
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

export function maskEmailAddress(email: string): string {
  const [local, domain] = email.toLowerCase().split('@');
  if (!local || !domain) return '***';
  if (local.length <= 2) {
    return `${local[0] ?? '*'}***@${domain}`;
  }
  return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`;
}

export function generateBookingReference(): string {
  const suffix = crypto.randomInt(100000, 999999);
  const tag = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `BY-FL-${suffix}-${tag}`;
}

export function generateCheckoutReference(): string {
  const suffix = crypto.randomInt(100000, 999999);
  const tag = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `CHK-FL-${suffix}-${tag}`;
}
