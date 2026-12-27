
import crypto from 'crypto';
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += ALPHABET[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += ALPHABET[(val << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  let bits = 0, val = 0; const bytes = [];
  for (const ch of str.toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    const i = ALPHABET.indexOf(ch); if (i === -1) continue;
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { bytes.push((val >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret() { return base32Encode(crypto.randomBytes(20)); }
export function buildOtpAuthUri({ secret, email, issuer = 'LAMA MINER' }) {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(email)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&digits=6&period=30`;
}

export function generateTotpCode(secret, offsetStep = 0, nowMs = Date.now()) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / 30) + offsetStep));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const off = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[off] & 0x7f) << 24) | ((hmac[off + 1] & 0xff) << 16) | ((hmac[off + 2] & 0xff) << 8) | (hmac[off + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(secret, userCode, nowMs = Date.now()) {
  if (!secret || typeof userCode !== 'string' || !/^\d{6}$/.test(userCode.trim())) return false;
  const code = userCode.trim();
  for (const o of [-1, 0, 1]) {
    if (crypto.timingSafeEqual(Buffer.from(generateTotpCode(secret, o, nowMs)), Buffer.from(code))) return true;
  }
  return false;
}
