
import crypto from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  if (!Buffer.isBuffer(buf)) {
    throw new Error('Input must be a Buffer');
  }

  let bits = 0;
  let val = 0;
  let out = '';

  for (const b of buf) {
    val = (val << 8) | b;
    bits += 8;

    while (bits >= 5) {
      out += ALPHABET[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    out += ALPHABET[(val << (5 - bits)) & 31];
  }

  return out;
}

export function base32Decode(str) {
  if (typeof str !== 'string' || !str.trim()) {
    throw new Error('Invalid Base32 secret');
  }

  const normalized = str.toUpperCase().replace(/=+$/, '');

  if (!/^[A-Z2-7]+$/.test(normalized)) {
    throw new Error('Invalid Base32 characters');
  }

  let bits = 0;
  let val = 0;
  const bytes = [];

  for (const ch of normalized) {
    val = (val << 5) | ALPHABET.indexOf(ch);
    bits += 5;

    if (bits >= 8) {
      bytes.push((val >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  if (bits > 0 && (val & ((1 << bits) - 1)) !== 0) {
    throw new Error('Invalid Base32 padding');
  }

  const result = Buffer.from(bytes);

  if (result.length < 16) {
    throw new Error('TOTP secret must contain at least 128 bits');
  }

  return result;
}

export function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

export function buildOtpAuthUri({
  secret,
  email,
  issuer = 'LAMA MINER'
}) {
  base32Decode(secret);

  if (
    typeof email !== 'string' ||
    !email.trim() ||
    typeof issuer !== 'string' ||
    !issuer.trim()
  ) {
    throw new Error('Invalid OTP authentication details');
  }

  const label = `${issuer}:${email}`;

  return (
    `otpauth://totp/${encodeURIComponent(label)}` +
    `?secret=${encodeURIComponent(secret)}` +
    `&issuer=${encodeURIComponent(issuer)}` +
    '&digits=6&period=30'
  );
}

export function generateTotpCode(
  secret,
  offsetStep = 0,
  nowMs = Date.now()
) {
  const key = base32Decode(secret);

  if (
    !Number.isSafeInteger(offsetStep) ||
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0
  ) {
    throw new Error('Invalid TOTP time parameters');
  }

  const counter = Math.floor(nowMs / 30000) + offsetStep;

  if (!Number.isSafeInteger(counter) || counter < 0) {
    throw new Error('Invalid TOTP counter');
  }

  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));

  const hmac = crypto
    .createHmac('sha1', key)
    .update(buf)
    .digest();

  const off = hmac[hmac.length - 1] & 0x0f;

  const bin =
    ((hmac[off] & 0x7f) << 24) |
    ((hmac[off + 1] & 0xff) << 16) |
    ((hmac[off + 2] & 0xff) << 8) |
    (hmac[off + 3] & 0xff);

  return String(bin % 1000000).padStart(6, '0');
}

export function verifyTotpCode(
  secret,
  userCode,
  nowMs = Date.now()
) {
  if (
    typeof userCode !== 'string' ||
    !/^\d{6}$/.test(userCode.trim())
  ) {
    return false;
  }

  try {
    base32Decode(secret);

    const code = Buffer.from(userCode.trim(), 'utf8');

    for (const offset of [-1, 0, 1]) {
      const expected = Buffer.from(
        generateTotpCode(secret, offset, nowMs),
        'utf8'
      );

      if (crypto.timingSafeEqual(expected, code)) {
        return true;
      }
    }
  } catch {
    return false;
  }

  return false;
}

