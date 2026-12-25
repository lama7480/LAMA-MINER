# LAMA MINER

A mobile-first web application and Node.js/Express API scaffold reconstructed from the supplied ZIP fragments.

## Run locally
1. Install Node.js 20+ and PostgreSQL 16+.
2. Copy `.env.example` to `.env`; set a real database URL and two different high-entropy JWT secrets.
3. Run `npm install`.
4. Run `npm run migrate`.
5. Run `npm run seed:admin` after setting a unique `ADMIN_PASSWORD` (12+ characters) and `ADMIN_EMAIL`.
6. Run `npm test` and `npm start`.

## Deploy
Render blueprint is in `render.yaml`. Set all required environment variables in Render. Do not commit `.env`, provider secrets, or admin passwords.

## Current implementation boundaries
- Registration, login, JWT access/refresh, user profile, funded ad session creation/completion endpoint, task submission and admin review, referrals summary, BTC mainnet address format validation, withdrawal quote and withdrawal request, admin overview/maintenance/review, country rules, media listing and notifications are wired.
- Real ad-provider completion verification is NOT connected. The `/api/ads/complete` endpoint is not sufficient for production until a trusted provider callback/verification is implemented; do not credit real rewards based on client claims.
- BTC deposits and payouts are NOT production-ready. Deposit settlement webhook must verify the invoice directly with BTCPay before crediting; payouts need an operator approval and broadcast workflow. Keep payment credentials unset and real money features disabled until independently tested.
- The current web UI is a functional starter, not the full approved six-page LAMA MINER design. Some task submission and withdrawal confirmation UI is not implemented.
- Mining is a status/control feature only; no Bitcoin mining is performed and no mining rewards are generated.
- Wallet address validation checks mainnet address format, not ownership. The database defaults `is_verified` to false.
- Satoshi amounts are retained as PostgreSQL BIGINT strings and handled with JavaScript BigInt in financial helpers.
- The 50/50 split is applied to net revenue after operating costs and payment fees. No real revenue is generated until advertiser payments are connected and settled.
- User withdrawal requests deduct the requested amount plus the estimated network fee; rejection refunds the full deduction. Network fee is shown in a signed five-minute quote.

## Security and production checklist
Before public launch, have a qualified engineer independently review authentication, CSRF/session strategy, 2FA enrollment and verification, webhook idempotency and provider settlement verification, ad completion attestation, payout authorization, abuse prevention, GDPR/privacy, tax and crypto regulatory obligations, database backups/restore, and all transaction paths. Never use real user funds until these are completed.

## Deployment notes

- This repository is a Node.js 20+ application. On Render, use `npm install` as the build command and `npm start` as the start command.
- Configure a PostgreSQL `DATABASE_URL`, `DB_SSL=true`, `JWT_SECRET`, and `JWT_REFRESH_SECRET` in the service environment. Set the provider/API variables only after configuring and testing those integrations.
- Run `npm run migrate` against the intended database before serving traffic (the included Render blueprint uses a pre-deploy migration command).
- The included `render.yaml` currently specifies paid `starter` plans for the web service and database. Review/change those plan values in Render before creating resources if you intend to use a free tier; do not deploy the blueprint without checking its pricing.
- This reconstruction has passing syntax checks and unit tests, but has not been verified against a live PostgreSQL database or deployed on Render. Do not use real funds or live payout credentials until the unfinished integrations and security review described in `REVIEW_REPORT.md` are completed.
