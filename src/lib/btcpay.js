
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

function getCfg() {
  return {
    baseUrl: (process.env.BTCPAY_URL || '').replace(/\/+$/, ''),
    storeId: process.env.BTCPAY_STORE_ID || '',
    apiKey: process.env.BTCPAY_API_KEY || ''
  };
}

function getJwtSecret(secret = process.env.JWT_SECRET) {
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new Error('JWT_SECRET_NOT_CONFIGURED');
  }

  return secret;
}

export function isBtcPayConfigured() {
  const c = getCfg();
  return Boolean(c.baseUrl && c.storeId && c.apiKey);
}

export function verifyBtcPaySignature(
  rawBody,
  sigHeader,
  secret = process.env.BTCPAY_WEBHOOK_SECRET
) {
  if (
    !secret ||
    typeof sigHeader !== 'string' ||
    !sigHeader.startsWith('sha256=') ||
    !(typeof rawBody === 'string' || Buffer.isBuffer(rawBody))
  ) {
    return false;
  }

  const buf = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(rawBody, 'utf8');

  const expected = crypto
    .createHmac('sha256', secret)
    .update(buf)
    .digest();

  const receivedHex = sigHeader.slice(7).trim();

  if (!/^[0-9a-fA-F]{64}$/.test(receivedHex)) {
    return false;
  }

  const received = Buffer.from(receivedHex, 'hex');

  return crypto.timingSafeEqual(expected, received);
}

async function btcpayReq(method, apiPath, body = null) {
  const c = getCfg();

  if (!c.baseUrl || !c.storeId || !c.apiKey) {
    throw new Error('BTCPAY_NOT_CONFIGURED');
  }

  let base;

  try {
    base = new URL(c.baseUrl);
  } catch {
    throw new Error('INVALID_BTCPAY_URL');
  }

  if (!['http:', 'https:'].includes(base.protocol)) {
    throw new Error('INVALID_BTCPAY_PROTOCOL');
  }

  const res = await fetch(
    `${c.baseUrl}${apiPath}`,
    {
      method,
      headers: {
        Authorization: `token ${c.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: body === null ? undefined : JSON.stringify(body)
    }
  );

  const responseText = await res.text();

  if (!res.ok) {
    throw new Error(
      `BTCPay API ${res.status}: ${responseText.slice(0, 500)}`
    );
  }

  if (!responseText) {
    return null;
  }

  try {
    return JSON.parse(responseText);
  } catch {
    throw new Error('INVALID_BTCPAY_RESPONSE');
  }
}

function storePath() {
  return `/api/v1/stores/${encodeURIComponent(getCfg().storeId)}`;
}

function satsToBtc(amountSats) {
  let amount;

  try {
    amount = BigInt(amountSats);
  } catch {
    throw new Error('Invalid satoshi amount');
  }

  if (amount <= 0n) {
    throw new Error('Invalid satoshi amount');
  }

  return `${amount / 100000000n}.${String(
    amount % 100000000n
  ).padStart(8, '0')}`;
}

export async function createDepositInvoice({
  amountSats,
  userId,
  orderId,
  redirectUrl
}) {
  if (!userId || !orderId) {
    throw new Error('INVALID_DEPOSIT_METADATA');
  }

  return btcpayReq(
    'POST',
    `${storePath()}/invoices`,
    {
      amount: satsToBtc(amountSats),
      currency: 'BTC',
      metadata: {
        orderId,
        userId,
        requestedSats: String(amountSats)
      },
      checkout: {
        redirectURL: redirectUrl || undefined
      }
    }
  );
}

export async function getInvoice(invoiceId) {
  if (typeof invoiceId !== 'string' || !invoiceId.trim()) {
    throw new Error('INVALID_INVOICE_ID');
  }

  return btcpayReq(
    'GET',
    `${storePath()}/invoices/${encodeURIComponent(invoiceId)}`
  );
}

export async function createOnChainPayout({
  destination,
  amountSats,
  withdrawalId
}) {
  if (
    typeof destination !== 'string' ||
    !destination.trim() ||
    !withdrawalId
  ) {
    throw new Error('INVALID_PAYOUT_DATA');
  }

  return btcpayReq(
    'POST',
    `${storePath()}/payouts`,
    {
      destination: destination.trim(),
      amount: satsToBtc(amountSats),
      payoutMethodId: 'BTC-CHAIN',
      metadata: { withdrawalId }
    }
  );
}

const VBYTES = {
  p2wpkh: 141,
  p2tr: 154,
  p2sh: 160,
  p2wsh: 165,
  p2pkh: 226
};

export async function estimateWithdrawalFee({
  addressType = 'p2wpkh',
  fallbackFeeSats = 1500
} = {}) {
  const estimatedVbytes = VBYTES[addressType] || 154;
  const fallback = Number(fallbackFeeSats);

  if (!Number.isSafeInteger(fallback) || fallback <= 0) {
    throw new Error('INVALID_FALLBACK_FEE');
  }

  if (isBtcPayConfigured()) {
    try {
      const d = await btcpayReq(
        'GET',
        `${storePath()}/payment-methods/BTC-CHAIN/wallet/feerate`
      );

      const rate = Number(d?.feeRate);

      if (Number.isFinite(rate) && rate > 0) {
        return {
          networkFeeSats: Math.ceil(rate * estimatedVbytes),
          feeRateSatVb: rate,
          estimatedVbytes,
          feeSource: 'btcpay'
        };
      }
    } catch {}
  }

  try {
    const response = await fetch(
      'https://mempool.space/api/v1/fees/recommended'
    );

    if (response.ok) {
      const fees = await response.json();
      const rate = Number(
        fees?.halfHourFee || fees?.fastestFee
      );

      if (Number.isFinite(rate) && rate > 0) {
        return {
          networkFeeSats: Math.ceil(rate * estimatedVbytes),
          feeRateSatVb: rate,
          estimatedVbytes,
          feeSource: 'mempool.space'
        };
      }
    }
  } catch {}

  return {
    networkFeeSats: fallback,
    feeRateSatVb: null,
    estimatedVbytes,
    feeSource: 'system_default'
  };
}

export function signFeeQuoteToken(
  payload,
  secret = process.env.JWT_SECRET
) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('INVALID_FEE_QUOTE_PAYLOAD');
  }

  return jwt.sign(payload, getJwtSecret(secret), {
    expiresIn: '5m',
    algorithm: 'HS256'
  });
}

export function verifyFeeQuoteToken(
  token,
  secret = process.env.JWT_SECRET
) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('INVALID_FEE_QUOTE_TOKEN');
  }

  return jwt.verify(token, getJwtSecret(secret), {
    algorithms: ['HS256']
  });
}
