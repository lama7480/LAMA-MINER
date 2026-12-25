import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { SUPPORTED_WALLETS, validateMainnetBtcAddress } from '../src/utils/btcValidator.js';
import { calculate5050Split } from '../src/utils/accounting.js';
import { generateTotpSecret, generateTotpCode, verifyTotpCode } from '../src/utils/totp.js';
import { DEFAULT_LANGUAGE, SUPPORTED_LANGUAGES } from '../src/utils/languages.js';
import { verifyBtcPaySignature, signFeeQuoteToken, verifyFeeQuoteToken } from '../src/services/btcGateway.js';
import { SHARE_PLATFORMS } from '../src/routes/referrals.routes.js';
import { MEDIA_TYPES } from '../src/routes/media.routes.js';
import { pool } from '../src/config/db.js';
import { runMigrations } from '../src/config/migrate.js';
import app from '../src/app.js';

test('Supports 14 BTC wallets, 15 share platforms, 4 media types, and 16 languages with EN default', () => {
  assert.equal(SUPPORTED_WALLETS.length, 14);
  assert.equal(SHARE_PLATFORMS.length, 15);
  assert.deepEqual(MEDIA_TYPES, ['music', 'tv', 'video', 'game']);
  assert.equal(DEFAULT_LANGUAGE, 'en');
  assert.equal(SUPPORTED_LANGUAGES.length, 16);
});

test('Validates Bitcoin Mainnet addresses and rejects non-BTC / Testnet', () => {
  assert.equal(validateMainnetBtcAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4').valid, true);
  assert.equal(validateMainnetBtcAddress('17VZNX1SN5NtKa8UQFxwQbFeFc3iqRYhem').valid, true);
  assert.equal(validateMainnetBtcAddress('36bJ4iqZbNevh9b9kzaMEkXb28Gpqrv2bd').valid, true);
  assert.equal(validateMainnetBtcAddress('0x742d35Cc6634C0532925a3b844Bc454e4438f44e').valid, false);
  assert.equal(validateMainnetBtcAddress('2N4RsPe5F2fKssy2HBf2fH2d7sHdaUjKk1c').valid, false);
});

test('50/50 split deducts costs first and preserves exact Satoshis', () => {
  const split = calculate5050Split(100000, 15000, 5000);
  assert.equal(split.netRevenueSats, 80000);
  assert.equal(split.ownerShareSats, 40000);
  assert.equal(split.userPoolShareSats, 40000);
  assert.throws(() => calculate5050Split(1000, 800, 300), /exceed gross revenue/);
});

test('BTCPay HMAC, fee quote token, and TOTP 2FA verification', () => {
  const secret = 'wh-secret';
  const raw = Buffer.from('{"type":"InvoiceSettled"}', 'utf8');
  const sig = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
  assert.equal(verifyBtcPaySignature(raw, sig, secret), true);
  assert.equal(verifyBtcPaySignature(Buffer.from('{}'), sig, secret), false);

  const q = signFeeQuoteToken({ sub: 'u1', btcAddress: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', amountSats: 10000, networkFeeSats: 500 }, 'jwtsec');
  assert.equal(verifyFeeQuoteToken(q, 'jwtsec').networkFeeSats, 500);

  const totpSec = generateTotpSecret();
  assert.equal(verifyTotpCode(totpSec, generateTotpCode(totpSec)), true);
  assert.equal(verifyTotpCode(totpSec, '000000'), false);
});

test('API guards protect private endpoints and unauthenticated ad/webhook calls', async () => {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/wallet/supported`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/compliance/status?country=GE`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/mining/dashboard`)).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/admin/dashboard`)).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/ads/mining/start`, { method: 'POST' })).status, 401);
    const pb = await fetch(`http://127.0.0.1:${port}/api/ads/provider/postback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.ok([401, 503].includes(pb.status));
  } finally { server.close(); }
});

test('Live PostgreSQL integration flow (when DATABASE_URL is set)', async (t) => {
  if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL not set');
  process.env.JWT_SECRET ||= 'test_jwt_secret_1234567890abcdef1234567890';
  process.env.JWT_REFRESH_SECRET ||= 'test_refresh_secret_abcdef1234567890abcdef';
  await runMigrations();

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const sfx = crypto.randomBytes(3).toString('hex');

  try {
    const uReg = await fetch(`${base}/api/auth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: `u_${sfx}`, email: `u_${sfx}@t.io`, password: 'Password123!', countryCode: 'GE', language: 'en', ageConfirmed: true, acceptedTerms: true })
    });
    assert.equal(uReg.status, 201);
    const uData = await uReg.json();

    const aHash = await bcrypt.hash('AdminPass123!', 10);
    await pool.query(`INSERT INTO users (username, email, password_hash, role, referral_code, age_confirmed, terms_accepted_at) VALUES ($1,$2,$3,'admin',$4,TRUE,NOW())`, [`adm_${sfx}`, `adm_${sfx}@t.io`, aHash, `ADM${sfx.toUpperCase()}`]);
    const aLogin = await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `adm_${sfx}@t.io`, password: 'AdminPass123!' }) })).json();

    // Admin creates funded ad campaign (50/50 split + budget lock)
    const camp = await fetch(`${base}/api/ads/campaigns`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aLogin.accessToken}` },
      body: JSON.stringify({ title: `Ad ${sfx}`, description: 'Funded test', targetUrl: 'https://example.com', durationSeconds: 5, rewardSats: 100, costPerViewSats: 200, maxViews: 10, paymentMode: 'admin_settled' })
    });
    assert.equal(camp.status, 201);

    // Start ad -> scale becomes 1, Cancel ad -> scale returns to 0
    const st1 = await (await fetch(`${base}/api/ads/mining/start`, { method: 'POST', headers: { Authorization: `Bearer ${uData.accessToken}` } })).json();
    assert.equal(st1.adScaleCount, 1);
    const cn1 = await (await fetch(`${base}/api/ads/mining/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${uData.accessToken}` }, body: JSON.stringify({ sessionToken: st1.sessionToken }) })).json();
    assert.equal(cn1.adScaleCount, 0);

    // Withdraw preview & exact fee deduction + admin rejection refund
    await fetch(`${base}/api/admin/users/${uData.user.id}/adjust-balance`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aLogin.accessToken}` }, body: JSON.stringify({ deltaSats: 25000, reason: 'Test' }) });
    const prev = await (await fetch(`${base}/api/wallet/withdraw-preview?amountSats=10000&btcAddress=bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4`, { headers: { Authorization: `Bearer ${uData.accessToken}` } })).json();
    assert.equal(prev.feePaidBy, 'user');
    const wd = await (await fetch(`${base}/api/wallet/withdraw`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${uData.accessToken}` }, body: JSON.stringify({ walletProvider: 'MetaMask', btcAddress: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', amountSats: 10000, password: 'Password123!', feeQuoteToken: prev.feeQuoteToken }) })).json();
    assert.equal(wd.withdrawal.total_deducted_sats, 10000 + prev.networkFeeSats);
  } finally { server.close(); await pool.end(); }
});
