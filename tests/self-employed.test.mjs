// Income tax and National Insurance on self-employed income.
//
// The outside evidence is the National Insurance Institute's own worked example: 12,000 a
// month in 2026 gives 3,864 for the quarter (btl.gov.il, "hishov.dmey.bituach").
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
  'const SETTLEMENT_CEILING = 0, SETTLEMENT_RATE = 0, stl = false, nK = 3, nT = 1;',
  fn('childCreditPoints'), fn('calcTax').replace(' = TAX_BRACKETS', ''), fn('calcGrant'), fn('calcToddler'),
  cut('const SE_OLD', 'function selfEmployedNI('), fn('selfEmployedNI'),
  cut('const NOT_SE', 'function calcTax('),
  cut('const calc = (monthly, isMother', 'const f = calc('),
  'return { calc, selfEmployedNI, notSelfEmployedNI, bizNI, bizProfit, bizCash, readBizByYear, bizForYear, patchBizYear, bizYears };',
].join('\n');

const taxParams = {
  year: 2026, creditPoint: 2904,
  brackets: [
    { limit: 84120, rate: 0.10 }, { limit: 120720, rate: 0.14 }, { limit: 193800, rate: 0.20 },
    { limit: 269280, rate: 0.31 }, { limit: 560280, rate: 0.35 }, { limit: Infinity, rate: 0.47 },
  ],
};
const { calc: calcBiz, selfEmployedNI, notSelfEmployedNI, bizNI, bizProfit, bizCash, readBizByYear, bizForYear, patchBizYear, bizYears } = new Function('taxParams', 'ages', body)(taxParams, []);

// A plain business with this profit; a negative one is a loss.
const calc = (monthly, isMother, profit = 0) => calcBiz(monthly, isMother,
  profit ? { on: true, revenue: Math.max(0, profit), expenses: Math.max(0, -profit) } : null);

let failed = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `   got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};
const near = (label, got, want, tolerance) => check(`${label} (${got.toFixed(1)} ~ ${want})`, Math.abs(got - want) <= tolerance, true);

// The Institute's example. Their quarter figures are rounded, hence the tolerance.
{
  const x = selfEmployedNI(144000, 0, 2026);
  near('published example: base for a quarter', x.base / 4, 34690, 1);
  near('published example: National Insurance', x.ni / 4, 1032.9 + 1485.8, 1);
  near('published example: health', x.health / 4, 746.4 + 598.7, 1);
  near('published example: total', x.total / 4, 3864, 1);
}

// Below the threshold only the reduced rate applies.
{
  const x = selfEmployedNI(60000, 0, 2026);
  near('low profit: base solves its own equation', x.base + 0.52 * 0.0447 * x.base, 60000, 0.01);
  near('low profit: 7.7% of the base', x.total, x.base * 0.077, 1);
}

// Salary uses the reduced band first, then the ceiling.
{
  const x = selfEmployedNI(50000, 120000, 2026);
  near('salary above the threshold: every shekel at 18%', x.total, x.base * 0.18, 1);
  const half = selfEmployedNI(50000, 7703 * 12 - 10000, 2026);
  near('10,000 of the reduced band left', half.ni, 10000 * 0.0447 + (half.base - 10000) * 0.1283, 0.01);
  check('salary at the ceiling: nothing more is owed', selfEmployedNI(50000, 51910 * 12, 2026).total, 0);
  near('profit far above the ceiling is capped', selfEmployedNI(5e6, 0, 2026).base, 51910 * 12, 0.01);
}

// Earlier years, and a year with no published rates.
near('2024 used 5.97%', selfEmployedNI(60000, 0, 2024).total, 60000 / (1 + 0.52 * 0.0287) * 0.0597, 1);
check('2027 falls back to 2026', selfEmployedNI(90000, 0, 2027), selfEmployedNI(90000, 0, 2026));

// Entry → profit.
check('switched off counts as nothing', bizProfit({ on: false, revenue: 90000, expenses: 0 }), 0);
check('revenue less expenses', bizProfit({ on: true, revenue: 90000, expenses: 30000 }), 60000);

// Without a business nothing moves.
{
  const d = calc(10000, false);
  check('no business: annual is the salary', [d.annual, d.earnedMonthly, d.biz], [120000, 10000, null]);
  check('no business: tax by hand', d.tax, Math.round(84120 * 0.10 + (120000 - 84120) * 0.14));
}

// Salary 120,000 + profit 50,000, no children, worked out here step by step.
{
  const d = calc(10000, false, 50000);
  const base = 50000 / (1 + 0.52 * 0.1283);           // whole profit at the full rate
  const taxable = Math.round(120000 + 50000 - 0.52 * 0.1283 * base);
  const tax = a => 84120 * 0.10 + (Math.min(a, 120720) - 84120) * 0.14 + Math.max(0, a - 120720) * 0.20;
  check('taxable income is after the 52% deduction', d.annual, taxable);
  near('extra income tax', d.biz.extraTax, tax(taxable) - tax(120000), 1);
  near('contributions', d.biz.ni, base * 0.18, 1);
}

// Credit points swallow the tax on a small profit.
check('small profit, unused points → no extra tax', calc(3000, false, 12000).biz.extraTax, 0);

// A loss lowers the tax on the salary, owes no contributions, and never goes below zero.
{
  const d = calc(20000, false, -40000);
  check('loss is set against salary', [d.annual, d.biz.ni], [200000, 0]);
  check('loss saves tax', d.biz.extraTax < 0, true);
  check('loss above the salary stops at zero', calc(1000, false, -40000).annual, 0);
}

// The work grant looks at salary and business together.
check('business income can end the grant', [calc(5000, true).wg.ok, calc(5000, true, 60000).wg.ok], [true, false]);

// "Does not meet the definition". The Institute's example: 12,000 a month of income not from
// work, no salary → 931.29 + 104.05 = 1,035 a month.
near('published example: income not from work', notSelfEmployedNI(144000, 0).total / 12, 1035.34, 0.1);
// Kol Zchut's: 20,000 of work and 10,000 on top → 6,558 × 12.17% = 798 a month.
near('published example: stacked on a salary', notSelfEmployedNI(120000, 240000).total / 12, 798.1, 0.1);
near('and capped at the ceiling', notSelfEmployedNI(480000, 240000).total / 12, 31910 * 0.1217, 0.5);

const small = { on: true, revenue: 50000, expenses: 10000, notSE: true };
check('up to 41,304 a year nothing is owed', bizNI(small, 120000, 2026).total, 0);
near('only the excess is charged', bizNI({ ...small, expenses: 0 }, 120000, 2026).total, (50000 - 41304) * 0.1217, 1);
check('half the average wage makes it self-employed anyway',
  bizNI({ on: true, revenue: 90000, expenses: 0, notSE: true }, 120000, 2026), selfEmployedNI(90000, 120000, 2026));

// Micro business: 30% flat, typed expenses ignored, no National Insurance deduction on top.
check('micro profit is 70% of revenue', bizProfit({ on: true, revenue: 50000, expenses: 9999, micro: true }), 35000);
check('but the money left is counted from full revenue', bizCash({ on: true, revenue: 8780, expenses: 0, micro: true }), 8780);
check('a regular business: from its profit', bizCash({ on: true, revenue: 50000, expenses: 10000 }), 40000);
check('switched off: nothing', bizCash({ on: false, revenue: 8780, micro: true }), 0);
check('micro above the ceiling falls back to typed expenses', bizProfit({ on: true, revenue: 130000, expenses: 30000, micro: true }), 100000);
{
  const d = calcBiz(10000, false, { on: true, revenue: 50000, expenses: 0, micro: true, notSE: true });
  check('micro and not self-employed: taxed on 35,000, no contributions', [d.annual, d.biz.ni], [155000, 0]);
  const se = calcBiz(10000, false, { on: true, revenue: 50000, expenses: 0, micro: true });
  check('micro but self-employed: contributions, not deducted again', [se.annual, se.biz.ni > 0], [155000, true]);
}

// ---- each year on its own ----
{
  const old = { father: { on: true, revenue: 8780, expenses: 0, micro: true, notSE: true }, mother: { on: false } };
  let y = readBizByYear({ fM: 1, biz: old });
  check('what was saved before years existed belongs to 2026', bizForYear(y, '2026').father, old.father);
  check('and not to 2025', [bizForYear(y, '2025').father.on, bizYears(y)], [false, ['2026']]);
  y = patchBizYear(y, '2027', 'father', { on: true, revenue: 50000 });
  y = patchBizYear(y, '2027', 'father', { micro: true });
  check('2027 is filled in', bizForYear(y, '2027').father, { on: true, revenue: 50000, expenses: 0, micro: true, notSE: false });
  check('and 2026 is as it was', bizForYear(y, '2026').father, old.father);
  const back = readBizByYear(JSON.parse(JSON.stringify({ bizByYear: y, biz: { father: { on: true, revenue: 1 } } })));
  check('saved and loaded again: both years, not the old field', [bizForYear(back, '2026').father.revenue, bizForYear(back, '2027').father.revenue], [8780, 50000]);
  check('switching a year off leaves the other', bizYears(patchBizYear(y, '2026', 'father', { on: false })), ['2027']);
  check('nothing saved', [readBizByYear(null), bizForYear({}, '2026').mother.on], [{}, false]);
}

if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log('\nAll self-employed checks passed.');
