import crypto from 'crypto';
import jwt from 'jsonwebtoken';

function getCfg() {
  return {
    baseUrl: (process.env.BTCPAY_URL || '').replace(/\/+$/, ''),
    storeId: process.env.BTCPAY_STORE_ID || '',
    apiKey: process.env.BTCPAY_API_KEY || '',
    webhookSecret: process.env.BTCPAY_WEBHOOK_SECRET || ''
  };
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
  if (!secret || typeof sigHeader !== 'string' || !sigHeader.startsWith('sha256=')) {
    return false;
  }

  const buf = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(String(rawBody), 'utf8');

  const exp = crypto.createHmac('sha256', secret).update(buf).digest('hex');
  const rec = sigHeader.slice(7).trim();

  if (exp.length !== rec.length || !/^[0-9a-fA-F]+$/.test(rec)) {
    return false;
  }

  return crypto.timingSafeEqual(
    Buffer.from(exp, 'hex'),
    Buffer.from(rec, 'hex')
  );
}

async function btcpayReq(method, apiPath, body = null) {
  const c = getCfg();

  if (!c.baseUrl || !c.storeId || !c.apiKey) {
    throw new Error('BTCPAY_NOT_CONFIGURED');
  }

  const res = await fetch(`${c.baseUrl}${apiPath}`, {
    method,
    headers: {
      Authorization: `token ${c.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });

  if (!res.ok) {
    throw new Error(`BTCPay API ${res.status}: ${await res.text()}`);
  }

  return res.json();
}

function satsToBtc(amountSats) {
  const n = BigInt(amountSats);

  if (n <= 0n) {
    throw new Error('Invalid satoshi amount');
  }

  return `${n / 100000000n}.${String(n % 100000000n).padStart(8, '0')}`;
}

export async function createDepositInvoice({
  amountSats,
  userId,
  orderId,
  redirectUrl
}) {
  const c = getCfg();

  return btcpayReq('POST', `/api/v1/stores/${c.storeId}/invoices`, {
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
  });
}

export async function getInvoice(invoiceId) {
  return btcpayReq(
    'GET',
    `/api/v1/stores/${getCfg().storeId}/invoices/${encodeURIComponent(invoiceId)}`
  );
}

export async function createOnChainPayout({
  destination,
  amountSats,
  withdrawalId
}) {
  return btcpayReq(
    'POST',
    `/api/v1/stores/${getCfg().storeId}/payouts`,
    {
      destination,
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
}) {
  const estimatedVbytes = VBYTES[addressType] || 154;

  if (isBtcPayConfigured()) {
    try {
      const d = await btcpayReq(
        'GET',
        `/api/v1/stores/${getCfg().storeId}/payment-methods/BTC-CHAIN/wallet/feerate`
      );

      if (
        Number.isFinite(Number(d?.feeRate)) &&
        Number(d.feeRate) > 0
      ) {
        return {
          networkFeeSats: Math.ceil(Number(d.feeRate) * estimatedVbytes),
          feeRateSatVb: Number(d.feeRate),
          estimatedVbytes,
          feeSource: 'btcpay'
        };
      }
    } catch {}
  }

  try {
    const r = await fetch('https://mempool.space/api/v1/fees/recommended');

    if (r.ok) {
      const f = await r.json();
      const rate = Number(f?.halfHourFee || f?.fastestFee);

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
    networkFeeSats: Number(fallbackFeeSats),
    feeRateSatVb: null,
    estimatedVbytes,
    feeSource: 'system_default'
  };
}

export function signFeeQuoteToken(
  payload,
  secret = process.env.JWT_SECRET
) {
  return jwt.sign(payload, secret, { expiresIn: '5m' });
}

export function verifyFeeQuoteToken(
  token,
  secret = process.env.JWT_SECRET
) {
  return jwt.verify(token, secret);
}
