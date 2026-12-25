#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${1:-${GITHUB_REPO_URL:-}}"
if [[ -z "$REPO_URL" || "$REPO_URL" == *"YOUR_USERNAME"* || "$REPO_URL" == *"example"* ]]; then
  echo "Usage: ./deploy.sh https://github.com/<your-user>/<your-repo>.git"
  exit 1
fi
if [[ ! -f ".env" ]]; then
  echo "Error: .env missing. Copy .env.example to .env and fill real values."
  exit 1
fi

npm ci || npm install
npm run migrate
npm test

if [[ ! -d ".git" ]]; then git init && git branch -M main; fi
if git remote get-url origin >/dev/null 2>&1; then git remote set-url origin "$REPO_URL"; else git remote add origin "$REPO_URL"; fi

git add .
git commit -m "LAMA MINER complete release" || echo "Nothing new to commit."
git push -u origin main
