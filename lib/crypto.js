// AES-256-GCM at-rest encryption for the CV rows (cv_master/cv_structure) —
// Plan 3 decision #7: CV text is the most sensitive data in the Zeal family,
// so it never sits in Postgres as plaintext. Packed format:
// base64(iv(12) | auth tag(16) | ciphertext).
import crypto from 'node:crypto';

const hex = process.env.DATA_ENCRYPTION_KEY || '';
if (!/^[0-9a-f]{64}$/i.test(hex)) {
  // Fail fast at startup — an invalid key must not silently encrypt with a
  // bad buffer or blow up later on the first CV write/read.
  throw new Error('DATA_ENCRYPTION_KEY must be 64 hex chars (openssl rand -hex 32)');
}
const KEY = Buffer.from(hex, 'hex');

export function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

export function decrypt(packed) {
  const buf = Buffer.from(packed, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}
