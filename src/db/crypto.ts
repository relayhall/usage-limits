import crypto from 'node:crypto';

export interface EncryptedSecret {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  keyId: string;
  keyHint: string;
}

export class SecretStoreKeyError extends Error {
  readonly code = 'SECRET_STORE_KEY_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'SecretStoreKeyError';
  }
}

export function deriveAesKey(rawSecretKey: string | undefined): Buffer {
  if (typeof rawSecretKey !== 'string' || Buffer.byteLength(rawSecretKey.trim(), 'utf8') < 32) {
    throw new SecretStoreKeyError('BUDGETS_SECRET_KEY must be set to at least 32 UTF-8 bytes');
  }
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(rawSecretKey, 'utf8'),
      Buffer.from('relayhall-plugin-budgets-secret-v1', 'utf8'),
      Buffer.from('holds-write-credential-aes-256-gcm', 'utf8'),
      32,
    ),
  );
}

/**
 * Redacted scheme indicator for UI display; never exposes any character of the
 * secret body or key identifier beyond the fixed scheme prefix.
 */
export function redactKeyHint(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.startsWith('rh_live_')) return 'rh_live_…';
  if (trimmed.startsWith('rh_test_')) return 'rh_test_…';
  if (trimmed.startsWith('rh_')) return 'rh_…';
  return 'credential…';
}

export function encryptCredentialSecret(secret: string, rawSecretKey: string | undefined, keyId = 'v1'): EncryptedSecret {
  const trimmed = secret.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new Error('CREDENTIAL_SECRET_INVALID');
  }
  const key = deriveAesKey(rawSecretKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`relayhall-budgets:${keyId}`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext,
    iv,
    tag,
    keyId,
    keyHint: redactKeyHint(trimmed),
  };
}

export function decryptCredentialSecret(
  encrypted: { ciphertext: Buffer; iv: Buffer; tag: Buffer; keyId: string },
  rawSecretKey: string | undefined,
): string {
  const key = deriveAesKey(rawSecretKey);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, encrypted.iv);
  decipher.setAAD(Buffer.from(`relayhall-budgets:${encrypted.keyId}`, 'utf8'));
  decipher.setAuthTag(encrypted.tag);
  return Buffer.concat([decipher.update(encrypted.ciphertext), decipher.final()]).toString('utf8');
}
