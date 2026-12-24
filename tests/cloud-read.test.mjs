// The tax page must load even when the Firestore stream never answers (2026-12-24: the
// finance document hung forever on the stream and took every later read down with it).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(ROOT, 'shared/cloud-read.js'), 'utf8');
const { createCloudReader } = await import('data:text/javascript,' + encodeURIComponent(source));
console.warn = () => {};

let failed = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `   got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};

const hang = () => new Promise(() => {});
const app = { name: 'signed-in app' };
function setup({ sdk, lite, demo = false }) {
  const calls = [];
  const fb = { auth: { app }, db: 'db', doc: (_db, ...p) => p.join('/'), getDoc: r => { calls.push('sdk ' + r); return sdk(); } };
  const liteModule = { getFirestore: a => { if (a !== app) throw new Error('wrong app'); return 'lite'; }, doc: (_db, ...p) => p.join('/'), getDoc: r => { calls.push('lite ' + r); return lite(); } };
  const read = createCloudReader(fb, { loadLite: async () => liteModule, isDemo: () => demo, liteTimeoutMs: 40, sdkTimeoutMs: 40 });
  return { calls, read: () => read('users', 'u', 'finance', 'data').then(v => v, e => 'rejected: ' + e.message) };
}

let t = setup({ sdk: hang, lite: async () => 'doc' });
check('a hung stream does not stop the read', await t.read(), 'doc');
check('and the stream is not touched at all', t.calls, ['lite users/u/finance/data']);

t = setup({ sdk: async () => 'doc', lite: async () => { throw new Error('blocked'); } });
check('direct read fails: the SDK answers', await t.read(), 'doc');

t = setup({ sdk: async () => 'doc', lite: hang });
check('direct read hangs: the SDK answers', await t.read(), 'doc');

t = setup({ sdk: hang, lite: hang });
check('both hang: rejects, never an empty document', await t.read(), 'rejected: Firestore timeout');

t = setup({ sdk: async () => 'empty snapshot', lite: async () => 'REAL ACCOUNT', demo: true });
check('demo mode stays behind the firebase-config barrier', await t.read(), 'empty snapshot');
check('demo mode never reaches Lite', t.calls, ['sdk users/u/finance/data']);

const page = readFileSync(join(ROOT, 'tax-optimizer.html'), 'utf8');
check('all three page loads use the reader', (page.match(/settle\(readCloudDoc\(/g) || []).length, 3);
const v = /firebasejs\/([\d.]+)\//;
check('Lite is the same SDK version as firebase-config.js', v.exec(source)[1], v.exec(readFileSync(join(ROOT, 'firebase-config.js'), 'utf8'))[1]);

if (failed) { console.error(`\n✗ ${failed} failed`); process.exit(1); }
console.log('\n✓ all passed');
