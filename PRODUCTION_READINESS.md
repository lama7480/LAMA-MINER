# Production readiness and verification

## Checks completed in this environment
- All JavaScript files in `src/`, `scripts/`, `public/`, and `tests/` pass `node --check`.
- Finance unit tests pass, including exact satoshi arithmetic above `Number.MAX_SAFE_INTEGER`.
- Static project file checks pass.
- The schema contains the tables referenced by the included backend routes.
- Ad session reservation now checks both campaign budget and maximum view capacity in the same transaction.
- Withdrawal fee quotes are tied to the user's selected wallet and derive the address type from the saved wallet record.
- Public static assets are resolved relative to the source file rather than the process working directory.

## Not verifiable from this archive or execution environment
- npm dependency installation did not complete in the available environment; dependencies must be installed by the deployment build.
- No PostgreSQL server or live database credentials were available, so migrations and database integration tests were not run.
- No BTCPay Server credentials were available; deposit invoice creation and webhook settlement were not exercised end-to-end.
- No verified rewarded-ad provider credentials or callback integration are present. Ad completion intentionally returns HTTP 503 and does not credit balances until provider verification is implemented.
- Mining is a status/control feature only; it does not perform Bitcoin mining and does not generate BTC by itself.
- Withdrawal requests are held for admin review. An admin approval state is not proof of an on-chain payout; payout execution and confirmation must be integrated and tested before enabling real withdrawals.
- Email verification, password reset, refresh-token revocation/rotation, and full 2FA recovery flows are not complete.
- The browser UI is a starter interface and does not expose every backend/admin feature.

## Required before real users or real money
1. Configure production PostgreSQL and run `npm run migrate` against a backup/staging database first.
2. Set unique long `JWT_SECRET` and `JWT_REFRESH_SECRET`, `ADMIN_EMAIL`, and a strong `ADMIN_PASSWORD`; then run `npm run seed:admin` once.
3. Configure and test BTCPay invoice/webhook handling using test funds and verify webhook signing.
4. Integrate a legitimate ad provider with server-side completion verification, fraud controls, budget reconciliation, and idempotency.
5. Implement and independently test on-chain withdrawal execution, payout confirmation, failure handling, and reconciliation. Keep withdrawals disabled until then.
6. Run `npm run verify`, dependency audit, and end-to-end tests against a staging PostgreSQL database.
7. Review legal, tax, consumer-protection, privacy, and crypto-service requirements for each country before launch.

Never put `.env`, private keys, provider API keys, or passwords into GitHub.
