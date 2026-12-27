import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const required = [
  'src/server.js','src/app.js','src/config/db.js','src/config/migrate.js',
  'database/schema.sql','public/index.html','public/app.js','public/styles.css',
  'src/routes/auth.routes.js','src/routes/ads.routes.js','src/routes/tasks.routes.js',
  'src/routes/wallet.routes.js','src/routes/payments.routes.js','src/routes/admin.routes.js'
];
const missing = required.filter((f) => !fs.existsSync(f));
if (missing.length) {
  console.error('Missing required project files:', missing.join(', '));
  process.exit(1);
}
const jsFiles = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (full.endsWith('.js')) jsFiles.push(full);
  }
}
for (const dir of ['src','scripts','public','tests']) walk(dir);
for (const file of jsFiles) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    console.error(`Syntax check failed: ${file}\n${result.stderr}`);
    process.exit(1);
  }
}
console.log(`Project structure OK; JavaScript syntax OK (${jsFiles.length} files).`);
console.log('This check does not validate live PostgreSQL, payment-provider, ad-provider, or payout credentials.');
