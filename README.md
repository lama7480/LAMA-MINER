# LAMA MINER

Mobile-first starter web application for funded ad campaigns, approved tasks, referrals, BTC wallet records, and satoshi accounting.

## Project structure
- `schema.sql`: PostgreSQL schema applied by `npm run migrate`.
- `public/`: browser UI assets.
- `scripts/`: admin seeding, database backup, project checks, and deployment helper.
- `src/config/`: database connection and migration runner.
- `src/middleware/`: authentication and rate limits.
- `src/services/btcGateway.js`: BTCPay invoice, webhook, and fee helpers.
- `src/utils/`: language constants, Bitcoin address validation, accounting, and TOTP.
- `src/routes/`: API route modules.
- `tests/`: backend unit tests.

## Run locally
1. Install Node.js 20 or newer and PostgreSQL 16 or newer.
2. Copy `.env.example` to `.env` and set a database URL plus unique JWT secrets.
3. Run `npm install`.
4. Run `npm run migrate`.
5. Run `npm run seed:admin` after setting a strong admin email and password.
6. Run `npm run verify` and then `npm start`.
7. Open `http://localhost:4000`.

## Important product and safety limits
- No simulated BTC is credited as real income.
- Ad completion remains disabled until a real server-verified ad provider is configured.
- The mining screen does not mine Bitcoin; it is a status/control screen.
- Wallet address format validation does not prove wallet ownership.
- Withdrawals are review-only; on-chain payout execution is not complete.
- Never use real funds until the remaining production checks in `PRODUCTION_READINESS.md` are completed.

## Deployment
`render.yaml` defines a Render web service and PostgreSQL database. Set every `sync: false` variable in the Render dashboard before deploying. Keep all secrets out of the repository.
