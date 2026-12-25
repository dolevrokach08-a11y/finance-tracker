// Whose calculation a couple's capital gains are taxed on.
//
// The screen used to split the gain in half when "joint account" was on, and counted both
// parents' unused points. That doubled the gain it called tax-free. By s.66(a)(2) of the
// Income Tax Ordinance all of it goes to the spouse with the higher income from work.
//
// Expected numbers come from the Tax Authority's own employee simulator (tax year 2025),
// run on 2026-12-25 with made-up couples: the husband is the registered spouse and earns
// 40,000, and the investment income still landed on the wife every time.
//
// The code is read out of the source because the file is a React component tree;
// tools/build-assets.mjs --check keeps the shipped bundle in step with it.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(ROOT, 'tax-optimizer.src.jsx'), 'utf8').replace(/\r/g, '');

const cut = (from, to) => {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  if (a === -1 || b === -1) {
    console.error(`✗ could not find "${from}" in tax-optimizer.src.jsx — this test is checking nothing.`);
    process.exit(1);
  }
  return src.slice(a, b);
};
const fn = name => cut(`function ${name}(`, '\n}') + '\n}\n';
const body = [
  'const CG_TAX_RATE = 0.25, SETTLEMENT_CEILING = 0, SETTLEMENT_RATE = 0, stl = false, nK = 0, nT = 0;',
  'const calcGrant = () => ({}), calcToddler = () => 0;',
  fn('childCreditPoints'), fn('householdGains'), fn('calcTax').replace(' = TAX_BRACKETS', ''),
  cut('const calc = (monthly, isMother)', 'const f = calc('),
  'return { f: calc(father / 12, false), m: calc(mother / 12, true), householdGains };',
].join('\n');

// 2025 law, written out here so an edit to the app's table cannot move the expectation.
const taxParams = {
  year: 2025, creditPoint: 2904,
  brackets: [
    { limit: 84120, rate: 0.10 }, { limit: 120720, rate: 0.14 }, { limit: 193800, rate: 0.20 },
    { limit: 269280, rate: 0.31 }, { limit: 560280, rate: 0.35 }, { limit: Infinity, rate: 0.47 },
  ],
};
const couple = (father, mother, ages, gain) => {
  const { f, m, householdGains } = new Function('father', 'mother', 'ages', 'taxParams', body)(father, mother, ages, taxParams);
  return { f, m, g: householdGains(f, m, gain) };
};

let failed = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `   got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};

// Simulator: 40,000 + 150,000, three children, 40,000 of dividend → 2,014 tax left.
{
  const { f, m, g } = couple(40000, 150000, [1, 2, 3], 40000);
  check('tax on her salary matches the simulator', Math.round(m.tax), 19392);
  check('all of the gain is on the higher earner', g.owner, 'mother');
  check('her resident and woman points are free for it', g.unused, 7986);
  check('tax left after credits matches the simulator', g.tax - g.saved, 2014);
  check('tax-free gain comes from her points alone', g.optimal, 31944);
  check('his free points are reported as lost, not added', g.lost, f.unused);
  check('and there are some', f.unused > 0, true);
}

// The rule follows income, not the parent.
{
  const { g } = couple(150000, 40000, [1, 2, 3], 40000);
  check('father earns more → his calculation', g.owner, 'father');
  check('then 2.25 points are free', g.unused, 6534);
}

// One earner only: the other parent's points are not reachable.
check('single earner', couple(0, 150000, [1, 2, 3], 0).g.owner, 'mother');

// Salary tax eats the points before any gain does.
{
  const { g } = couple(40000, 200000, [], 10000);
  check('no children, high salary → nothing left for gains', [g.unused, g.saved, g.optimal], [0, 0, 0]);
}

// Savings never exceed the tax on the gain.
check('small gain is fully covered', couple(40000, 150000, [1, 2, 3], 1000).g.saved, 250);

if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log('\nAll couple-gains checks passed.');
