// The real capital-gains table: tax if everything were sold today, after the part of each
// gain that is only the index or the exchange rate (section 88), and after losses.
//
// Found on 2026-12-25: exchange rates that stopped at 2026-04, the purchase month's index
// where the law takes the last one published before the day, a fall in the index that
// raised the tax, losing securities left out, and a savings figure that did not match the
// two totals beside it.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(ROOT, 'tax-optimizer.src.jsx'), 'utf8').replace(/\r\n/g, '\n');
const from = src.indexOf('const CPI_CACHE_KEY'), to = src.indexOf('function TaxBracketWaterfall');
if (from === -1 || to < from) { console.error('✗ could not find the calculation; this test is checking nothing.'); process.exit(1); }

const file = JSON.parse(readFileSync(join(ROOT, 'data/boi-exchange-rates.json'), 'utf8'));
let store = {}, requests = [], answer = {};
const env = {
  window: { FTData: { WORKER_BASE: 'https://worker' } },
  localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
  console: { warn() {} },
  fetch: async url => {
    const key = Object.keys(answer).find(k => url.includes(k));
    requests.push(url);
    if (!key) throw new Error('offline');
    return { ok: true, json: async () => answer[key] };
  },
};
const T = new Function(...Object.keys(env), src.slice(from, to) +
  '; return { publishedCPIKey, parseCBSCPIData, getCPIForDate, getFXForDate, realGain, calcSimulatedTax, totalSimulatedTax, sellUnits, sellForTax, bondAsHolding, bondLots, fetchCPIMap, fetchFXMap };')(...Object.values(env));

let failed = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `   got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};
const r2 = n => Math.round(n * 100) / 100;

// ---- which index counts ----
check('on the 15th the new index is not out yet', T.publishedCPIKey('2026-12-15'), '2026-10');
check('from the 16th it is', T.publishedCPIKey('2026-12-16'), '2026-11');
check('across a new year', [T.publishedCPIKey('2026-01-10'), T.publishedCPIKey('2026-01-20')], ['2025-11', '2025-12']);

const item = (year, month, percent, value, baseDesc) => ({ year, month, percent, currBase: { value, baseDesc } });
const chained = T.parseCBSCPIData({ month: [{ date: [
  item(2025, 1, 0.6, 101.0, 'B'), item(2024, 12, -0.3, 108.0, 'A'), item(2024, 11, 0, 100.0, 'A'), item(2025, 2, 0, 102.01, 'B') ] }] });
check('published values within a base, the percent only across a re-base',
  [...chained], [['2024-11', 100], ['2024-12', 108], ['2025-01', 108.648], ['2025-02', 109.7345]]);

const cpi = new Map([['2026-01', 100], ['2026-02', 110], ['2026-03', 105]]);
check('the index for a day is the last published one', T.getCPIForDate('2026-03-20', cpi), 110);
check('newer than the data: the newest index', T.getCPIForDate('2026-12-20', cpi), 105);
check('older than the data: no index', T.getCPIForDate('2025-01-20', cpi), null);

// ---- the rule itself ----
check('gain 500 on 1000, index up 10%: 400 is real', r2(T.realGain(1500, 1000, 1.1)), 400);
check('index up more than the price: nothing is real, and no loss either', T.realGain(1050, 1000, 1.1), 0);
check('a falling index does not raise the gain', T.realGain(1500, 1000, 0.9), 500);
check('a loss stays as it is', T.realGain(900, 1000, 1.1), -100);

// ---- a whole holding ----
const lot = (date, price, remaining, currency) => ({ date, price, remaining, shares: remaining, currency });
const fx = new Map([['2026-04-30', { USD: 3 }], ['2026-09-24', { USD: 4 }]]);
const run = (h, lots, rates = {}) => T.calcSimulatedTax(h, lots, cpi, fx, rates);
const ils = { currency: 'ILS', currentPrice: 15, isCPIIndexed: true };
let r = run(ils, [lot('2026-02-20T12:00:00.000Z', 10, 100, 'ILS')]);
check('shekel lot: 100 x (15 - 10 x 1.05)', [r2(r.flatGain), r2(r.realGain)], [500, 450]);
r = run({ ...ils, isCPIIndexed: false }, [lot('2026-02-20', 10, 100, 'ILS')]);
check('not marked as indexed: the plain gain', r2(r.realGain), 500);
r = run(ils, [lot('2020-02-20', 10, 100, 'ILS')]);
check('older than the index: unindexed, and says so', [r2(r.realGain), r.cpiMissing], [500, true]);

const usd = { currency: 'USD', currentPrice: 12 };
r = run(usd, [lot('2026-09-24T12:00:00.000Z', 10, 100, 'USD')], { USD: 5 });
check('dollar lot uses the rate of its own day: 6000 - 4000 - 1000', [r2(r.flatGain), r2(r.realGain), r.fxLate], [1000, 1000, []]);
r = run(usd, [lot('2026-09-26', 10, 100, 'USD')], { USD: 3 });
check('dollar fell: only the shekel gain is taxed, and here it is a loss', [r2(r.flatGain), r2(r.realGain)], [600, -400]);
r = run({ ...usd, currentPrice: 9 }, [lot('2026-09-24', 10, 100, 'USD')], { USD: 5 });
check('a gain that is only the exchange rate is not taxed', [r2(r.flatGain), r2(r.realGain)], [-500, 0]);
r = run(usd, [lot('2026-12-01', 10, 100, 'USD')], { USD: 5 });
check('bought after the last rate: the newest rate, and says so', [r2(r.realGain), r.fxLate], [1000, ['USD']]);
r = run(usd, [lot('2009-01-01', 10, 100, 'USD')], { USD: 5 });
check('bought before the rates begin: dropped, not guessed', r.fxMissing, ['USD']);
r = T.calcSimulatedTax(usd, [lot('2026-09-24', 10, 100, 'USD')], cpi, new Map(), { USD: 5 });
check('rates did not load: dropped, not guessed', r.fxMissing, ['USD']);

// ---- the totals ----
const rows = [{ flatGain: 1000, realGain: 800 }, { flatGain: -400, realGain: -200 }, { flatGain: 100, realGain: 300 }];
check('losses offset gains, and the saving is the difference shown', T.totalSimulatedTax(rows), { flat: 175, real: 225, savings: -50 });
check('a net loss owes nothing', T.totalSimulatedTax([{ flatGain: -10, realGain: -10 }]), { flat: 0, real: 0, savings: 0 });

// ---- from a tax amount back to the sale ----
// Two lots at today's 15: the older cost 10 (gain 5 a unit), the newer 13 (gain 2 a unit).
const plain = { currency: 'ILS', currentPrice: 15 };
const two = run(plain, [lot('2026-01-20', 10, 100, 'ILS'), lot('2026-02-20', 13, 100, 'ILS')]).soldLots;
const inv = (lots, tax) => { const x = T.sellForTax(lots, tax); return [x.reached, r2(x.sale.units), r2(x.sale.proceeds), r2(x.sale.tax)]; };
check('inside the first lot: 100 tax is 400 gain, 80 units', inv(two, 100), [true, 80, 1200, 100]);
check('into the second lot: 150 tax is 600 gain, 100 + 50 units', inv(two, 150), [true, 150, 2250, 150]);
check('exactly the whole holding', inv(two, 175), [true, 200, 3000, 175]);
check('more than the holding can give: says so, with the most there is', inv(two, 176), [false, 200, 3000, 175]);
check('rounded down to whole units, never past the target', inv(two, 101), [true, 80, 1200, 100]);
check('less than one unit makes', inv(two, 1), [true, 0, 0, 0]);
check('fractional holdings are sold in fractions', inv(run(plain, [lot('2026-01-20', 10, 10.5, 'ILS')]).soldLots, 1), [true, 0.8, 12, 1]);
const lossFirst = run(plain, [lot('2026-01-20', 17, 100, 'ILS'), lot('2026-02-20', 10, 100, 'ILS')]).soldLots;
check('an older losing lot is offset first: -200, then 5 a unit', inv(lossFirst, 50), [true, 180, 2700, 50]);
const lossLast = run(plain, [lot('2026-01-20', 10, 100, 'ILS'), lot('2026-02-20', 17, 100, 'ILS')]).soldLots;
check('a newer losing lot lowers the tax: the highest is before it', inv(lossLast, 200), [false, 100, 1500, 125]);
check('a losing holding makes no tax', inv(run(plain, [lot('2026-01-20', 20, 100, 'ILS')]).soldLots, 100), [false, 0, 0, 0]);
const dollars = run(usd, [lot('2026-09-24', 10, 100, 'USD')], { USD: 5 }).soldLots;
check('dollars: 10 real shekels a unit, not 20 with the exchange rate', inv(dollars, 100), [true, 40, 2400, 100]);
const mixed = run(ils, [lot('2026-01-20', 9, 37, 'ILS'), lot('2026-02-20', 16, 21, 'ILS'), lot('2026-03-20', 11, 64, 'ILS')]);
const all = T.sellUnits(mixed.soldLots, 1e9);
check('selling everything matches the table', [r2(all.realGain), r2(all.flatGain), all.units], [r2(mixed.realGain), r2(mixed.flatGain), 122]);
// Against a plain search over every possible sale.
let worst = [];
for (const lots of [two, lossFirst, lossLast, mixed.soldLots]) for (let tax = 1; tax < 180; tax += 3.7) {
  const total = lots.reduce((s, l) => s + l.shares, 0);
  let first = -1;
  for (let n = 1; n <= total && first < 0; n++) if (T.sellUnits(lots, n).tax >= tax - 1e-6) first = n;
  const x = T.sellForTax(lots, tax), exact = first > 0 && Math.abs(T.sellUnits(lots, first).tax - tax) < 1e-6;
  if (x.reached !== first > 0 || (x.reached && x.sale.units !== (exact ? first : first - 1))) worst.push([tax, x.sale.units, first]);
}
check('agrees with trying every number of units', worst, []);
check('a lot with no cost is reported', run(plain, [lot('2026-01-20', 0, 5, 'ILS')]).costMissing, true);

// ---- bond funds: another list, units instead of shares ----
const fund = { id: 7, symbol: '5131784', units: 150, costBasis: 104, currentPrice: 115.5, currency: 'ILS', purchaseDate: '2026-02-20' };
const buys = [
  // as the first purchase is written: the units only in the note
  { date: '2026-02-20T12:00:00.000Z', amount: 10000, assetType: 'bonds', assetId: 7, symbol: '5131784', note: 'קנייה: 100 × ILS99.5' },
  // as added units are written
  { date: '2026-03-20T12:00:00.000Z', shares: 100, amount: 11000, currency: 'ILS', assetType: 'bonds', assetId: 7, symbol: '5131784' },
  { date: '2026-03-20', shares: 5, amount: 1, assetType: 'bonds', assetId: 8, symbol: '5131784' },
  { date: '2026-03-20', shares: 5, amount: 1, assetType: 'stocks', symbol: '5131784' },
];
const sold = [{ date: '2026-04-20', units: 50, assetType: 'bonds', assetId: 7, fundName: '5131784' }];
const lots = T.bondLots(fund, buys, sold);
check('the units left, oldest sold first, others ignored', lots.map(l => [l.remaining, l.price]), [[50, 100], [100, 110]]);
r = run(T.bondAsHolding(fund), lots);
check('taxed over the index: 50 x (115.5 - 105) + 100 x (115.5 - 110), where the index fell', [r2(r.flatGain), r2(r.realGain)], [1325, 1075]);
check('trades that do not add up to the units held are not used', T.bondLots({ ...fund, units: 151 }, buys, sold), []);
r = run(T.bondAsHolding(fund), []);
check('and then the average cost and first date: 150 x (115.5 - 104 x 1.05)', [r2(r.realGain), r.lotsFromHistory], [945, false]);

// ---- fetching ----
const key = 'cpi_data_v5', now = T.publishedCPIKey(new Date().toISOString().slice(0, 10));
const months = Array.from({ length: 60 }, (_, i) => item(2015 + Math.floor(i / 12), i % 12 + 1, 1, 100 + i, 'A'));
const saved = (last, fetchedAt) => ({ [key]: JSON.stringify({ entries: [['2020-01', 90], [last, 100]], fetchedAt, source: 'cbs' }) });
const day = 86400000;
answer = { 'cbs.gov.il': { month: [{ date: months }] } };
store = saved(now, Date.now() - 20 * day); requests = [];
await T.fetchCPIMap();
check('nothing newer is due: no request', requests.length, 0);
store = saved('2020-02', Date.now() - day); requests = [];
check('a newer index is due: it is fetched, not held for 30 days', [(await T.fetchCPIMap()).map.size, requests.length], [60, 1]);
answer = {}; store = saved('2020-02', Date.now() - day);
check('and if that fails, the saved real index beats an estimate', (await T.fetchCPIMap()).source, 'cbs');
store = {};
check('an estimate is never saved', [(await T.fetchCPIMap()).source, Object.keys(store)], ['static', []]);

// ---- the rates file ----
answer = { 'boi-exchange-rates': file };
const real = await T.fetchFXMap();
check('known rates, read as the page reads them', [T.getFXForDate('2026-09-24', real, 'USD'), T.getFXForDate('2024-12-02', real, 'EUR')],
  [{ rate: 3.047, asOf: '2026-09-24' }, { rate: 3.8209, asOf: '2024-12-02' }]);
check('a Sunday takes the last published rate', T.getFXForDate('2025-10-19', real, 'USD'), { rate: 3.324, asOf: '2025-10-17' });
const gaps = file.days.slice(1).filter((d, i) => Date.parse(d[0]) - Date.parse(file.days[i][0]) > 14 * day || d[0] <= file.days[i][0]);
check('days are in order with no gap over two weeks', gaps, []);

if (failed) { console.error(`\n✗ ${failed} failed`); process.exit(1); }
console.log('\n✓ all passed');
