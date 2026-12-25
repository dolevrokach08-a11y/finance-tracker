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
const finance = readFileSync(join(ROOT, 'finance.html'), 'utf8').replace(/\r\n/g, '\n');
const body = (from, to) => finance.slice(finance.indexOf(from), finance.indexOf(to, finance.indexOf(from)));
const load = body('async function loadFromFirebase()', 'function loadFromLocalStorage()');
check('the finance page loads through the reader, not the stream', [load.includes("await readCloudDoc('users', currentUser.uid, 'finance', 'data')"), load.includes('getDoc(')], [true, false]);
check('saves are unlocked only after the cloud answered', load.indexOf('cloudLoadOk = true') > load.indexOf('await readCloudDoc('), true);
// Run the page's own function with stand-ins for everything around it.
async function runLoad(readCloudDoc) {
  const run = new Function('readCloudDoc', `
    let data = null, cloudLoadOk = false, cloudLastModified = null, localLoadTime, lastSyncTime, dataSource, syncStatus;
    const currentUser = { uid: 'u' }, navigator = { onLine: true }, window = {}, console = { log() {}, warn() {}, error() {} };
    const localStorage = { setItem() {} }, notify = () => {}, updateSyncWidget = () => {}, setSyncMeta = () => {}, getSyncMeta = () => null;
    const loadFromLocalStorage = () => { data = 'local copy'; return true; };
    ${load}
    return loadFromFirebase().then(() => ({ cloudLoadOk, cloudLastModified, got: data && data.transactions ? data.transactions.length : data }));`);
  return run(readCloudDoc);
}
const snapshot = d => async () => ({ exists: () => !!d, data: () => d });
check('the finance page shows what the cloud returned', await runLoad(snapshot({ lastModified: 'T1', transactions: [1, 2, 3] })),
  { cloudLoadOk: true, cloudLastModified: 'T1', got: 3 });
check('a failed cloud read opens the local copy and keeps empty saves blocked', await runLoad(async () => { throw new Error('timeout'); }),
  { cloudLoadOk: false, cloudLastModified: null, got: 'local copy' });
const refocus = body("document.addEventListener('visibilitychange', async", 'visibility sync check failed');
check('returning to the tab reads only the small fields', [refocus.includes('readCloudMetaViaRest(currentUser)'), refocus.includes('getDoc(')], [true, false]);
// The other screens. Each function is run as the page has it, with stand-ins around it.
for (const f of ['app/core/firebase-session.js', 'portfolio.html', 'mortgage.html']) {
  const code = readFileSync(join(ROOT, f), 'utf8');
  check(f + ' reads documents only through the reader', [/\bgetDoc\(/.test(code), code.includes('createCloudReader(')], [false, true]);
}
const portfolioPage = readFileSync(join(ROOT, 'portfolio.html'), 'utf8').replace(/\r\n/g, '\n');
const loadData = portfolioPage.slice(portfolioPage.indexOf('async function loadData()'), portfolioPage.indexOf('function loadFromLocalStorage()'));
const runPortfolio = readCloudDoc => new Function('readCloudDoc', `
  let portfolio = null, cloudLastModified = null;
  const _isDemoMode = false, currentUser = { uid: 'u' }, console = { log() {}, warn() {}, error() {} };
  const window = { FTData: { normalizePortfolio: d => d } }, localStorage = { setItem() {} }, migrateOldData = () => {};
  const loadFromLocalStorage = () => { portfolio = 'local copy'; return true; };
  ${loadData}
  return loadData().then(() => [cloudLastModified, portfolio.holdings ? portfolio.holdings.length : portfolio]);`)(readCloudDoc);
check('investments show what the cloud returned', await runPortfolio(snapshot({ lastModified: 'T1', holdings: [1, 2] })), ['T1', 2]);
check('investments open the local copy when it cannot be read', await runPortfolio(async () => { throw new Error('timeout'); }), [null, 'local copy']);

const mortgagePage = readFileSync(join(ROOT, 'mortgage.html'), 'utf8').replace(/\r\n/g, '\n');
const loadMortgage = mortgagePage.slice(mortgagePage.indexOf('async function loadFromFirebase()'), mortgagePage.indexOf('window._saveToFirebase = async'));
const runMortgage = readCloudDoc => new Function('readCloudDoc', `
  const seen = [], currentUser = { uid: 'u' }, firebaseReady = true, console = { log() {}, warn() {}, error() {} };
  const window = { loadFirebaseData: d => seen.push(d.tranches.length), SyncWidget: { shouldPreserveLocal: () => false,
    markLoadedFromCloud: m => seen.push(m), markLocalOnly: () => seen.push('local'), markError: () => seen.push('error') } };
  ${loadMortgage}
  return loadFromFirebase().then(() => seen);`)(readCloudDoc);
check('mortgage shows what the cloud returned', await runMortgage(snapshot({ lastModified: 'T1', tranches: [1, 2, 3] })), [3, 'T1']);
check('mortgage says so when it cannot be read', await runMortgage(async () => { throw new Error('timeout'); }), ['error']);
const v = /firebasejs\/([\d.]+)\//;
check('Lite is the same SDK version as firebase-config.js', v.exec(source)[1], v.exec(readFileSync(join(ROOT, 'firebase-config.js'), 'utf8'))[1]);

if (failed) { console.error(`\n✗ ${failed} failed`); process.exit(1); }
console.log('\n✓ all passed');
