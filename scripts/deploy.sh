#!/usr/bin/env bash
set -euo pipefail

if [[ ! -f .env ]]; then
  echo 'Missing .env. Copy .env.example and fill real values.' >&2
  exit 1
fi

npm install
npm test
npm run migrate
npm start
