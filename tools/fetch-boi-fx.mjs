// Writes the Bank of Israel's representative exchange rates to data/boi-exchange-rates.json.
//
// The real capital-gains table on the tax screen indexes a foreign-currency security's cost
// by the exchange rate (section 88 of the Income Tax Ordinance), so it needs the rate on the
// day of each purchase. It used to carry a hand-typed table of monthly averages that stopped
// at 2026-04, and every later purchase was quietly priced at April's rate.
//
// The browser cannot ask the Bank directly (no CORS), hence a file.
//
// Usage:  node tools/fetch-boi-fx.mjs [--check]
//         --check verifies the committed file is current without writing.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'boi-exchange-rates.json');
const FROM = '2010-01-01';
export const CURRENCIES = ['USD', 'EUR'];
const urlOf = cur => `https://edge.boi.gov.il/FusionEdgeServer/sdmx/v2/data/dataflow/BOI.STATISTICS/EXR/1.0/RER_${cur}_ILS?startperiod=${FROM}&format=csv`;

export function parseCsv(csv, cur) {
  const [head, ...lines] = csv.trim().split(/\r?\n/).map(l => l.split(','));
  const col = name => {
    const i = head.indexOf(name);
    if (i === -1) throw new Error(`${cur}: no ${name} column; the Bank changed the format`);
    return i;
  };
  const day = col('TIME_PERIOD'), value = col('OBS_VALUE'), base = col('BASE_CURRENCY'), unit = col('UNIT_MULT');
  const out = new Map();
  for (const l of lines) {
    const rate = Number(l[value]);
    if (l[base] !== cur || l[unit] !== '0') throw new Error(`${cur}: unexpected series ${l[base]} x10^${l[unit]}`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(l[day])) throw new Error(`${cur}: bad date ${l[day]}`);
    if (!(rate > 1 && rate < 10)) throw new Error(`${cur}: implausible rate ${l[value]} on ${l[day]}`);
    out.set(l[day], rate);
  }
  return out;
}

// One row per day, a line each, so a refresh is a readable diff.
export function build(series) {
  const days = [...new Set(series.flatMap(m => [...m.keys()]))].sort();
  // A short answer is a broken download, not a shorter history.
  if (days.length < 3500) throw new Error(`Only ${days.length} days; expected the full history since ${FROM}.`);
  const rows = days.map(d => [d, ...series.map(m => m.get(d) ?? null)]);
  return `{\n"source": "בנק ישראל, שערים יציגים",\n"generatedBy": "tools/fetch-boi-fx.mjs",\n` +
    `"currencies": ${JSON.stringify(CURRENCIES)},\n"days": [\n${rows.map(r => JSON.stringify(r)).join(',\n')}\n]\n}\n`;
}

async function main() {
  const series = await Promise.all(CURRENCIES.map(async cur => {
    const res = await fetch(urlOf(cur), { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`${cur}: ${res.status} ${res.statusText}`);
    return parseCsv(await res.text(), cur);
  }));
  const next = build(series);
  const newest = JSON.parse(next).days.at(-1)[0];
  if (process.argv.includes('--check')) {
    if (!existsSync(OUT)) throw new Error('data/boi-exchange-rates.json is missing. Run without --check.');
    const have = JSON.parse(readFileSync(OUT, 'utf8')).days.at(-1)[0];
    if (have !== newest) throw new Error(`boi-exchange-rates.json ends at ${have}; the Bank now publishes ${newest}`);
    console.log(`✓ boi-exchange-rates.json is current (${newest})`);
    return;
  }
  writeFileSync(OUT, next);
  console.log(`✓ ${JSON.parse(next).days.length} days through ${newest}, ${(next.length / 1024).toFixed(0)}KB`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(err => { console.error('✗', err.message); process.exit(1); });
}
