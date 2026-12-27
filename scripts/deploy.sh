#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -f .env ]]; then
  echo 'ERROR: Missing .env file.' >&2
  echo 'Copy .env.example to .env and configure real values.' >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo 'ERROR: Node.js is not installed.' >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo 'ERROR: npm is not installed.' >&2
  exit 1
fi

if [[ ! -f package.json ]]; then
  echo 'ERROR: package.json not found.' >&2
  exit 1
fi

npm ci
npm test
npm run migrate
npm start
