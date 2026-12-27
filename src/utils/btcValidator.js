
import { sha256 } from 'ethers';

const BASE58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

const BECH32_ALPHABET =
  'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function validateBase58(address) {
  let num = 0n;

  for (const char of address) {
    const index = BASE58_ALPHABET.indexOf(char);
    if (index === -1) return null;
    num = num * 58n + BigInt(index);
  }

  let hex = num.toString(16);
  if (hex.length % 2) hex = '0' + hex;

  let bytes = num === 0n
    ? []
    : hex.match(/.{2}/g).map(x => parseInt(x, 16));

  for (const char of address) {
    if (char !== '1') break;
    bytes.unshift(0);
  }

  if (bytes.length !== 25) return null;

  const payload = new Uint8Array(bytes.slice(0, 21));
  const checksum = bytes.slice(21);

  const firstHash = sha256(payload);
  const secondHash = sha256(
    Uint8Array.from(
      firstHash.slice(2).match(/.{2}/g).map(x => parseInt(x, 16))
    )
  );

  const expected = secondHash.slice(2, 10);

  if (expected !== checksum.map(
    x => x.toString(16).padStart(2, '0')
  ).join('')) return null;

  if (bytes[0] === 0) return 'legacy';
  if (bytes[0] === 5) return 'p2sh';

  return null;
}

function polymod(values) {
  const generators = [
    0x3b6a57b2,
    0x26508e6d,
    0x1ea119fa,
    0x3d4233dd,
    0x2a1462b3
  ];

  let chk = 1;

  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;

    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) {
        chk ^= generators[i];
      }
    }
  }

  return chk >>> 0;
}

function hrpExpand(hrp) {
  return [
    ...[...hrp].map(c => c.charCodeAt(0) >>> 5),
    0,
    ...[...hrp].map(c => c.charCodeAt(0) & 31)
  ];
}

function convertBits(data, from, to, pad) {
  let acc = 0;
  let bits = 0;
  const result = [];
  const maxv = (1 << to) - 1;

  for (const value of data) {
    if (value < 0 || (value >>> from) !== 0) {
      return null;
    }

    acc = (acc << from) | value;
    bits += from;

    while (bits >= to) {
      bits -= to;
      result.push((acc >>> bits) & maxv);
    }
  }

  if (pad) {
    if (bits) {
      result.push((acc << (to - bits)) & maxv);
    }
  } else {
    if (bits >= from || ((acc << (to - bits)) & maxv)) {
      return null;
    }
  }

  return result;
}

function validateBech32(address) {
  if (address.length < 14 || address.length > 90) {
    return null;
  }

  if (address !== address.toLowerCase() &&
      address !== address.toUpperCase()) {
    return null;
  }

  const value = address.toLowerCase();
  const pos = value.lastIndexOf('1');

  if (pos < 1 || pos + 7 > value.length) return null;

  const hrp = value.slice(0, pos);

  if (hrp !== 'bc') return null;

  const data = [];

  for (const char of value.slice(pos + 1)) {
    const index = BECH32_ALPHABET.indexOf(char);
    if (index === -1) return null;
    data.push(index);
  }

  const check = polymod([
    ...hrpExpand(hrp),
    ...data
  ]);

  const version = data[0];

  if (version > 16) return null;

  if (version === 0 && check !== 1) return null;
  if (version > 0 && check !== 0x2bc830a3) return null;

  const program = convertBits(
    data.slice(1, -6),
    5,
    8,
    false
  );

  if (!program || program.length < 2 || program.length > 40) {
    return null;
  }

  if (version === 0) {
    if (program.length !== 20 && program.length !== 32) {
      return null;
    }
    return 'segwit';
  }

  if (version === 1 && program.length === 32) {
    return 'taproot';
  }

  return 'witness';
}

export function validateBtcAddress(address) {
  if (typeof address !== 'string') {
    return { valid: false, reason: 'Invalid address' };
  }

  const value = address.trim();

  if (!value || value.length > 90) {
    return { valid: false, reason: 'Invalid address length' };
  }

  const type = value.startsWith('1') || value.startsWith('3')
    ? validateBase58(value)
    : validateBech32(value);

  if (!type) {
    return {
      valid: false,
      reason: 'Invalid Bitcoin mainnet address'
    };
  }

  return {
    valid: true,
    type,
    network: 'mainnet'
  };
}

export default validateBtcAddress;

