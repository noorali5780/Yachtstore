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

function deriveEncryptionKey(masterSecret: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(masterSecret, 'utf8'),
      Buffer.from('yatchbeast-stripe-runtime-v1', 'utf8'),
      Buffer.from('aes-256-gcm', 'utf8'),
      32
    )
  );
}

/**
 * Encrypts a sensitive runtime configuration secret at rest with AES-256-GCM.
 */
export function encryptSecretValue(masterSecret: string, plaintext: string): string {
  const key = deriveEncryptionKey(masterSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

/**
 * Decrypts an AES-256-GCM encrypted secret value, returning null if invalid or tampered.
 */
export function decryptSecretValue(masterSecret: string, payload: string): string | null {
  try {
    const parts = payload.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') return null;
    const key = deriveEncryptionKey(masterSecret);
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

export function maskStripeKey(rawKey: string | undefined | null): string {
  const trimmed = (rawKey ?? '').trim();
  if (!trimmed) return '';
  const prefixMatch = trimmed.match(/^(sk_live_|sk_test_|rk_live_|rk_test_|pk_live_|pk_test_|whsec_)/);
  const prefix = prefixMatch ? prefixMatch[1] : trimmed.slice(0, 4);
  const tail = trimmed.length > prefix.length + 4 ? trimmed.slice(-4) : '••••';
  return `${prefix}••••••••${tail}`;
}
