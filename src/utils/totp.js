import crypto from 'crypto';

const BASE32_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;

    while (bits >= 5) {
      output += BASE32_CHARS[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_CHARS[(value << (5 - bits)) & 31];
  }

  return output;
}

function base32Decode(secret) {
  const normalized = secret
    .replace(/[\s=-]/g, '')
    .toUpperCase();

  let bits = 0;
  let value = 0;
  const output = [];

  for (const char of normalized) {
    const index = BASE32_CHARS.indexOf(char);

    if (index === -1) {
      throw new Error('Invalid Base32 secret');
    }

    value = (value << 5) | index;
    bits += 5;

    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }

  return Buffer.from(output);
}

export function generateTotpSecret(bytes = 20) {
  if (!Number.isInteger(bytes) || bytes < 16 || bytes > 64) {
    throw new TypeError('Secret length must be between 16 and 64 bytes');
  }

  return base32Encode(crypto.randomBytes(bytes));
}

export function generateTotp(secret, time = Date.now(), period = 30) {
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new TypeError('Invalid TOTP secret');
  }

  if (!Number.isFinite(time) || time < 0) {
    throw new TypeError('Invalid time');
  }

  if (!Number.isInteger(period) || period < 1) {
    throw new TypeError('Invalid period');
  }

  const key = base32Decode(secret);
  const counter = Math.floor(time / 1000 / period);

  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));

  const hmac = crypto
    .createHmac('sha1', key)
    .update(message)
    .digest();

  const offset = hmac[hmac.length - 1] & 0x0f;

  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  return String(binary % 1_000_000).padStart(6, '0');
}

export function verifyTotp(
  secret,
  token,
  options = {}
) {
  const {
    time = Date.now(),
    window = 1,
    period = 30
  } = options;

  if (
    typeof token !== 'string' ||
    !/^\d{6}$/.test(token) ||
    !Number.isInteger(window) ||
    window < 0 ||
    window > 10
  ) {
    return false;
  }

  for (let offset = -window; offset <= window; offset++) {
    const candidateTime = time + offset * period * 1000;

    if (candidateTime < 0) continue;

    const expected = generateTotp(
      secret,
      candidateTime,
      period
    );

    const expectedBuffer = Buffer.from(expected);
    const tokenBuffer = Buffer.from(token);

    if (crypto.timingSafeEqual(expectedBuffer, tokenBuffer)) {
      return true;
    }
  }

  return false;
}

export default {
  generateTotpSecret,
  generateTotp,
  verifyTotp
};
