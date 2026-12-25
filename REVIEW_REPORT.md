# LAMA MINER — reconstruction and validation report

## Work completed
- Consolidated the two duplicate ZIP pairs and retained all 19 original archive entries under `source_fragments/`.
- Reconstructed the Node/Express project structure, package manifest, Render blueprint, database migration, server entry point, middleware, route modules, utilities, scripts, and a responsive starter web interface.
- Replaced PostgreSQL BIGINT parsing as JavaScript Number with string parsing and BigInt-based satoshi calculations in the financial helper.
- Preserved net-revenue 50/50 split after operating costs and payment fees.
- Removed the default daily ad reward cap from the schema; ad availability remains limited by funded advertiser campaign budgets and view limits.
- Changed new wallet records to default to unverified. Mainnet address format validation is not ownership verification.
- Added rate limits, authentication, role checks, admin audit records for withdrawal review, withdrawal fee quote signing, and rejection refunds.
- Added a database backup script and admin seed script with a placeholder-only `.env.example`.
- Added a starter mobile-first LAMA MINER web interface.
- Disabled ad reward crediting because a trusted ad-provider verification integration is not present. Ad completion returns 503 and does not credit balances.
- Added BTCPay invoice lookup and settled-amount checking before deposit crediting; this still requires live sandbox/provider integration tests.

## Validation performed
- `node --check` passed for all JavaScript files.
- `node --test tests/*.test.js`: 4 tests passed, 0 failed.
- Archive contents and duplicate pairs were compared by SHA-256.
- Full dependency installation could not be completed within the available execution window; therefore runtime integration, PostgreSQL migration execution, and Render deployment were not verified.

## Not production-ready yet
- No trusted ad network callback/attestation is connected; real ad rewards remain disabled.
- Withdrawal approval is implemented, but automatic BTC payout broadcasting and confirmation reconciliation are not implemented. Do not send real payouts.
- BTCPay integration needs sandbox testing of webhook signature header, invoice response fields, idempotency, under/overpayment, and retries before enabling deposits.
- The frontend is a starter dashboard, not the full approved six-page design. Task submission, fee quote/withdrawal confirmation, full settings, and support interfaces are incomplete.
- Mining is a status/control feature only. It does not mine Bitcoin or generate mining rewards.
- 2FA enrollment and TOTP verification endpoints are present, but recovery codes, trusted-device handling, and security review are not implemented.
- The SQL migration was not executed against PostgreSQL in this environment.
- Authentication refresh tokens are signed JWTs and are not persisted/revocable in the database; a production refresh-token rotation/revocation flow is still needed.
- Country, tax, consumer-protection, privacy, AML/KYC and crypto regulatory compliance require professional review before launch.

## Important operational instruction
Do not put real user funds or live payout credentials into this build until the unfinished integrations and security items above have been independently reviewed and tested. No real BTC, advertiser revenue, or payout is simulated or claimed as real.
