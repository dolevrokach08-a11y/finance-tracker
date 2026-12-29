const { useState, useMemo, useEffect, useCallback } = React;

const CG_TAX_RATE = 0.25;
const SETTLEMENT_RATE = 0.12;
const SETTLEMENT_CEILING = 213240;

// ===== Per-year tax parameters (מדרגות מס + שווי נקודת זיכוי לפי שנה) =====
// Brackets = annual ceilings (₪) with marginal rates. The final ₪→50% step
// encodes the 3% "מס יסף" surtax on income above the top threshold (47%+3%).
// 2024–2027 are frozen at 2024 levels (חוק ההתייעלות הכלכלית — הקפאת עדכוני
// מס 2025–2027). Credit-point value = monthly value × 12.
// Sources: רשות המסים / לשכת רו"ח / Globes / PwC. Update when the freeze ends.
const TAX_RATES = [0.10, 0.14, 0.20, 0.31, 0.35, 0.47, 0.50];
const mkBrackets = (ceilings) =>
  ceilings.map((limit, i) => ({ limit, rate: TAX_RATES[i] })).concat([{ limit: Infinity, rate: TAX_RATES[6] }]);
const FROZEN_BRACKETS = [84120, 120720, 193800, 269280, 560280, 721560]; // 2024–2027
const TAX_PARAMS = {
  2022: { creditPoint: 2676, brackets: mkBrackets([77400, 110880, 178080, 247440, 514920, 660000]) }, // נק' זיכוי 223₪/חודש
  2023: { creditPoint: 2820, brackets: mkBrackets([81480, 116760, 187440, 260520, 542160, 698280]) }, // 235₪/חודש
  2024: { creditPoint: 2904, brackets: mkBrackets(FROZEN_BRACKETS) },                                  // 242₪/חודש
  2025: { creditPoint: 2904, brackets: mkBrackets(FROZEN_BRACKETS) },
  2026: { creditPoint: 2904, brackets: mkBrackets(FROZEN_BRACKETS) },
  2027: { creditPoint: 2904, brackets: mkBrackets(FROZEN_BRACKETS) },
};
const TAX_YEARS = Object.keys(TAX_PARAMS).map(Number).sort((a, b) => a - b);
const LATEST_TAX_YEAR = TAX_YEARS[TAX_YEARS.length - 1];
const CURRENT_YEAR = new Date().getFullYear();
// True once the calendar year passes the last year we have data for — a reminder
// to add the new brackets to TAX_PARAMS (no official feed exists to auto-fetch them).
const TAX_PARAMS_STALE = CURRENT_YEAR > LATEST_TAX_YEAR;
const clampTaxYear = (y) => Math.min(Math.max(y, TAX_YEARS[0]), TAX_YEARS[TAX_YEARS.length - 1]);
// Resolve params for a (possibly out-of-range or empty) year. Falls back to the
// nearest defined year (or the current year when none given) and flags `approx`.
function getTaxParams(year) {
  const y = parseInt(year, 10);
  if (TAX_PARAMS[y]) return { ...TAX_PARAMS[y], year: y, approx: false };
  const fallback = clampTaxYear(Number.isFinite(y) && y > 0 ? y : CURRENT_YEAR);
  return { ...TAX_PARAMS[fallback], year: fallback, approx: Number.isFinite(y) && y > 0 && y !== fallback };
}
// Default bracket set (current year) — used by the waterfall when no prop given.
const TAX_BRACKETS = getTaxParams(CURRENT_YEAR).brackets;

// Child credit points per parent, by the age the child reaches in the tax year.
// The law changed twice inside TAX_YEARS, so the year matters:
//   2022 (חוק ההסדרים) — ages 6–12: father 0→1, mother 1→2.
//   2024 (חוק הגדלת נקודות זיכוי להורים, התשפ"ג–2023) — birth year +1, ages 1–2 +2,
//        age 3 +1, for each parent; ages 13–17: father 0→1, mother 1→2.
// Ages 0–5 were already equal for both parents before 2024 (1.5 / 2.5).
// Only age 18 goes to the mother alone. The optional form-116ד deferral of one
// birth-year point to the following year is NOT modelled here.
function childCreditPoints(age, year) {
  const toddlerReform = year >= 2024;
  const same = (p) => ({ father: p, mother: p });
  if (!Number.isFinite(age) || age < 0) return same(0);
  if (age === 0) return same(1.5 + (toddlerReform ? 1 : 0));
  if (age <= 2) return same(2.5 + (toddlerReform ? 2 : 0));
  if (age === 3) return same(2.5 + (toddlerReform ? 1 : 0));
  if (age <= 5) return same(2.5);
  if (age <= 12) return year >= 2022 ? { father: 1, mother: 2 } : { father: 0, mother: 1 };
  if (age <= 17) return year >= 2024 ? { father: 1, mother: 2 } : { father: 0, mother: 1 };
  if (age === 18) return { father: 0, mother: 0.5 };
  return same(0);
}

// One earner's payslips for one tax year → the monthly gross the calculation uses
// (it multiplies by 12). A month counts when it has a payslip with a gross, or an
// explicit "no income" mark, which counts as 0 — maternity leave paid in one lump,
// unpaid leave, between jobs. A month with neither is not counted, so the average
// fills it in: right for a month still ahead, wrong for one that passed with no
// income. Passed months with neither are returned as `missingPast`, so the screen
// names them instead of filling them in silently. They are deliberately NOT taken
// as 0: a payslip simply not uploaded would then lower the income and inflate the
// refund, and nothing on screen would look wrong.
const NO_INCOME_SOURCE = 'no-income';
// Demo mode refuses every save on purpose; say that instead of reporting a failure.
const saveFailedMessage = () => window.__taxDemoMode ? 'מצב הדגמה — שמירה חסומה, שום דבר לא נשמר' : 'שגיאה בשמירה';
function currentMonthKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function earnerYearIncome(payslips, earner, year, todayMonth) {
  const prefix = `${year}-`;
  const byMonth = {};
  let count = 0;
  for (const p of payslips || []) {
    if (!p || p.earner !== earner || !p.month || !p.month.startsWith(prefix)) continue;
    if (p.source === NO_INCOME_SOURCE) {
      if (!(p.month in byMonth)) byMonth[p.month] = 0;
    } else if (p.gross) {
      byMonth[p.month] = (byMonth[p.month] || 0) + p.gross;
      count++;
    }
  }
  const keys = Object.keys(byMonth).sort();
  const total = keys.reduce((s, k) => s + byMonth[k], 0);
  const noIncome = keys.filter(k => byMonth[k] === 0);
  const missingPast = [];
  for (let m = 1; m <= 12; m++) {
    const k = `${prefix}${String(m).padStart(2, '0')}`;
    if (k < todayMonth && !(k in byMonth)) missingPast.push(k);
  }
  // Marks alone (no payslip at all) say nothing about the salary, so they must not
  // drive the slider to 0 over income that came from the finance data instead.
  const avg = count > 0 ? Math.round(total / keys.length) : null;
  return { avg, count, months: keys.length, total, noIncome, missingPast };
}

// Investment income of a couple is taxed on one calculation only: the spouse with the
// higher income from work (Income Tax Ordinance s.66(a)(2)). Whose name the account is in,
// or that it is joint, does not matter, and it is never split. The other spouse's unused
// points cannot reach it. Not handled: property owned a year before the marriage or
// inherited (s.66(b)). With equal incomes the law gives no answer; the father is assumed.
function householdGains(f, m, gain) {
  const owner = m.annual > f.annual ? 'mother' : 'father';
  const unused = (owner === 'mother' ? m : f).unused;
  const lost = (owner === 'mother' ? f : m).unused;
  const tax = Math.round(gain * CG_TAX_RATE);
  return { owner, unused, lost, tax, saved: Math.min(tax, unused), optimal: Math.round(unused / CG_TAX_RATE) };
}

// National Insurance + health contributions of a self-employed person (18 to retirement).
// `reduced` and `cap` are monthly incomes; the reduced rate applies up to `reduced`.
// Sources: btl.gov.il self-employed rates page (2026) and the yearly circulars (2022–2025).
// In January 2025 alone the full health rate was 5.16%, not 5.17%; ignored here.
const SE_OLD = { niLow: 0.0287, niHigh: 0.1283, healthLow: 0.031, healthHigh: 0.05 };
const SE_NEW = { niLow: 0.0447, niHigh: 0.1283, healthLow: 0.0323, healthHigh: 0.0517 };
const SE_NI_PARAMS = {
  2022: { ...SE_OLD, reduced: 6331, cap: 45075 },
  2023: { ...SE_OLD, reduced: 7122, cap: 47465 },
  2024: { ...SE_OLD, reduced: 7522, cap: 49030 },
  2025: { ...SE_NEW, reduced: 7522, cap: 50695 },
  2026: { ...SE_NEW, reduced: 7703, cap: 51910 },
};
const SE_NI_LAST_YEAR = 2026; // 2027 was not published when this was written
const SE_NI_DEDUCTIBLE = 0.52; // of the National Insurance part only, never of health

// Yearly contributions on a business profit. Salary, if any, uses up the reduced band and
// the ceiling first. 52% of the National Insurance part comes off the profit before the
// contributions themselves are computed, so the base solves
//   base = profit − 0.52 × NI(base)
// which is the closed formula the National Insurance Institute publishes.
// Not modelled: the minimum contribution on very low income, and pension deposits.
function selfEmployedNI(profit, salaryAnnual, year) {
  const p = SE_NI_PARAMS[Math.min(year, SE_NI_LAST_YEAR)];
  if (!(profit > 0)) return { ni: 0, health: 0, total: 0, deduction: 0, base: 0 };
  const lowRoom = Math.max(0, p.reduced * 12 - salaryAnnual);
  const room = Math.max(0, p.cap * 12 - salaryAnnual);
  const d = SE_NI_DEDUCTIBLE;
  let base = profit / (1 + d * p.niLow);
  if (base > lowRoom) base = (profit + d * lowRoom * (p.niHigh - p.niLow)) / (1 + d * p.niHigh);
  base = Math.min(base, room);
  const low = Math.min(base, lowRoom), high = base - low;
  const ni = low * p.niLow + high * p.niHigh;
  const health = low * p.healthLow + high * p.healthHigh;
  return { ni, health, total: Math.round(ni + health), deduction: ni * d, base };
}

// "עצמאי שאינו עונה להגדרה": too few hours and too little income to count as self-employed.
// The Institute treats the profit as income not from work: exempt up to 25% of the average
// wage, and only the excess is charged, stacked on top of any salary. 2026 figures; source:
// btl.gov.il rates page for "בעלי הכנסה שלא מעבודה".
const NOT_SE = { exempt: 3442, niLow: 0.0692, niHigh: 0.07, health: 0.0517 };
// Half the average wage a month makes a person self-employed whatever the hours.
const SE_BY_INCOME = 6885;
function notSelfEmployedNI(profit, salaryAnnual) {
  const p = SE_NI_PARAMS[SE_NI_LAST_YEAR];
  const room = Math.max(0, p.cap * 12 - salaryAnnual);
  const base = Math.min(Math.max(0, profit - NOT_SE.exempt * 12), room);
  const low = Math.min(base, Math.max(0, p.reduced * 12 - salaryAnnual));
  const ni = low * NOT_SE.niLow + (base - low) * NOT_SE.niHigh;
  const health = base * NOT_SE.health;
  return { ni, health, total: Math.round(ni + health), deduction: ni * SE_NI_DEDUCTIBLE, base };
}

// The yearly profit a business entry stands for. Switched off counts as no business, but
// what was typed is kept. Expenses above revenue give a negative profit: a loss.
// A micro business (עוסק זעיר) deducts a flat 30% of revenue instead of its expenses.
const MICRO_EXPENSES = 0.30;
const MICRO_CEILING = 122833; // yearly revenue, 2026
const EMPTY_BIZ = { on: false, revenue: 0, expenses: 0, micro: false, notSE: false };
// Business income is kept per tax year, so changing one year leaves the others as they were.
// Until 2026-12-29 there was one set for all years (`biz`). It was only ever entered for 2026.
const LEGACY_BIZ_YEAR = '2026';
const readBizByYear = (saved) => saved?.bizByYear || (saved?.biz ? { [LEGACY_BIZ_YEAR]: saved.biz } : {});
const bizForYear = (byYear, year) => ({
  father: { ...EMPTY_BIZ, ...byYear[year]?.father },
  mother: { ...EMPTY_BIZ, ...byYear[year]?.mother },
});
const patchBizYear = (byYear, year, who, patch) => {
  const current = bizForYear(byYear, year);
  return { ...byYear, [year]: { ...current, [who]: { ...current[who], ...patch } } };
};
const bizYears = (byYear) => Object.keys(byYear).filter(y => byYear[y]?.father?.on || byYear[y]?.mother?.on).sort();
// Above the ceiling the flat deduction is not available and typed expenses count again.
const isMicro = (b) => !!b.micro && (Number(b.revenue) || 0) <= MICRO_CEILING;
const bizProfit = (b) => {
  if (!b || !b.on) return 0;
  const revenue = Number(b.revenue) || 0;
  return isMicro(b) ? Math.round(revenue * (1 - MICRO_EXPENSES)) : revenue - (Number(b.expenses) || 0);
};
// What the business leaves before tax. The flat 30% is an expense for the tax calculation
// only, not money that went out, so a micro business is counted from its full revenue.
const bizCash = (b) => b && b.on && isMicro(b) ? Number(b.revenue) || 0 : bizProfit(b);
// Contributions by status. The 30% of a micro business already covers National Insurance,
// so nothing more comes off its income tax.
function bizNI(b, salaryAnnual, year) {
  const profit = bizProfit(b);
  const exemptStatus = !!b.notSE && profit < SE_BY_INCOME * 12;
  const r = exemptStatus ? notSelfEmployedNI(profit, salaryAnnual) : selfEmployedNI(profit, salaryAnnual, year);
  return isMicro(b) ? { ...r, deduction: 0 } : r;
}

function calcTax(annual, brackets = TAX_BRACKETS) {
  let tax = 0, prev = 0;
  for (const b of brackets) {
    if (annual <= prev) break;
    const t = Math.min(annual, b.limit) - prev;
    if (t > 0) tax += t * b.rate;
    prev = b.limit;
  }
  return Math.round(tax);
}

function calcGrant(monthly, nKids) {
  const min = 2390, max = nKids >= 3 ? 7910 : 7220;
  if (monthly < min || monthly > max) return { grant: 0, ok: false };
  let base = 0;
  if (nKids >= 3) {
    if (monthly <= 4340) base = Math.min(420, (monthly - min) * 0.215);
    else if (monthly <= 5410) base = 420;
    else base = Math.max(0, 420 - (monthly - 5410) * 0.168);
  } else {
    if (monthly <= 4340) base = Math.min(290, (monthly - min) * 0.149);
    else if (monthly <= 5140) base = 290;
    else base = Math.max(0, 290 - (monthly - 5140) * 0.139);
  }
  const m = base * 1.5;
  return { grant: Math.round(m * 12), ok: m > 2 };
}

function calcToddler(monthly, nToddlers, nKids) {
  if (!nToddlers) return 0;
  const max = nKids >= 3 ? 9243 : 8582;
  if (monthly < 2400 || monthly > max) return 0;
  let g = nToddlers * 500;
  if (monthly > 6000) g *= Math.max(0, 1 - (monthly - 6000) / (max - 6000));
  return Math.max(0, Math.round(g * 12));
}

function InfoTip({ text }) {
  const [s, setS] = useState(false);
  return (
    <span className="tax-info-tip" style={{ position: "relative", display: "inline-block", marginRight: 4, cursor: "pointer" }}
      onMouseEnter={() => setS(true)} onMouseLeave={() => setS(false)} onClick={() => setS(!s)}>
      <span className="tax-info-tip__icon" style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 16, height: 16, borderRadius: "50%", backgroundColor: "rgba(180,140,60,0.6)", color: "hsl(220, 18%, 10%)", fontSize: 10, fontWeight: 700 }}>?</span>
      {s && <span className="tax-info-tip__bubble" style={{ position: "absolute", bottom: "130%", right: "50%", transform: "translateX(50%)", backgroundColor: "#2a2a4a", color: "hsl(210, 20%, 92%)", padding: "10px 14px", borderRadius: 10, fontSize: 12, lineHeight: 1.6, width: 270, zIndex: 999, boxShadow: "0 6px 24px rgba(0,0,0,0.5)", border: "1px solid #3a3a5a" }}>{text}</span>}
    </span>
  );
}

function sliderCeiling(value, max, step) {
  const numericValue = Number(value);
  const numericMax = Number(max);
  const numericStep = Number(step) > 0 ? Number(step) : 1;
  if (!Number.isFinite(numericValue) || !Number.isFinite(numericMax)) return max;
  return Math.max(numericMax, Math.ceil(numericValue / numericStep) * numericStep);
}

function Sl({ label, value, onChange, min, max, step, suf, tip, wide }) {
  const effectiveMax = sliderCeiling(value, max, step);
  return (
    <div className={`tax-slider${wide ? ' tax-slider--wide' : ''}`} style={{ gridColumn: wide ? "1 / -1" : undefined }}>
      <div className="tax-slider__head" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
        <label className="tax-slider__label" style={{ fontSize: 12, color: "hsl(215, 12%, 52%)", display: "flex", alignItems: "center", gap: 4 }}>{label}{tip && <InfoTip text={tip} />}</label>
        <span className="tax-slider__value" style={{ fontSize: 13, fontWeight: 700, color: "hsl(210, 20%, 92%)" }}>{value < 0 ? "\u2014" : value.toLocaleString("he-IL")} {value >= 0 ? suf : ""}</span>
      </div>
      <input type="range" min={min} max={effectiveMax} step={step} value={value} onChange={e => onChange(+e.target.value)} />
    </div>
  );
}

function Tog({ label, active, onClick }) {
  return (
    <button className={`tax-toggle${active ? ' is-active' : ''}`} aria-pressed={active} onClick={onClick} style={{
      padding: "6px 14px", borderRadius: 20, cursor: "pointer", fontSize: 12,
      border: `1px solid ${active ? "hsl(142, 60%, 50%)" : "rgba(255,255,255,0.1)"}`,
      background: active ? "rgba(76,175,80,0.15)" : "transparent",
      color: active ? "hsl(142, 60%, 50%)" : "hsl(215, 12%, 52%)", fontWeight: active ? 600 : 400
    }}>{active ? "\u2713 " : ""}{label}</button>
  );
}

function R({ label, amount, color, bold }) {
  return (
    <div className={`tax-data-row${bold ? ' tax-data-row--total' : ''}`} style={{ display: "flex", justifyContent: "space-between", fontSize: bold ? 14 : 12, fontWeight: bold ? 700 : 400, marginBottom: bold ? 0 : 4, paddingTop: bold ? 6 : 0, borderTop: bold ? "1px solid rgba(255,255,255,0.1)" : "none" }}>
      <span className="tax-data-row__label"><i aria-hidden="true"></i>{label}</span>
      <span className="tax-data-row__amount" style={{ color: color || "hsl(210, 20%, 92%)" }}>{amount}</span>
    </div>
  );
}

// PDF parsing helper — amount pattern that handles ₪ sign and whitespace
// Negative lookahead (?![.\d]*\s*%) prevents matching percentages like "4.00%"
// e.g. "ביטוח לאומי 4.00% 68.00" → skips "4.00" (percentage), captures "68.00"
const AMT = '₪?\\s*([0-9,]+(?:\\.\\d+)?)(?![.\\d]*\\s*%)';
const QUO = '["\u05F4״\']{0,2}'; // Hebrew geresh/gershayim variants (handles '' double-apostrophe too)
// Flexible gap: allows extra words between label and amount (handles "ביטוח לאומי עובד 250")
const GAP = '[^\\n]{0,25}?';

function parsePayslipPDF(text) {
  const result = { month: null, year: null, gross: null, net: null, deductions: {}, totalDeductions: null };
  const lines = text.split('\n');
  const hebrewMonths = { 'ינואר':'01','פברואר':'02','מרץ':'03','מרס':'03','אפריל':'04','מאי':'05','יוני':'06','יולי':'07','אוגוסט':'08','ספטמבר':'09','אוקטובר':'10','נובמבר':'11','דצמבר':'12' };

  for (const line of lines) {
    // Try YYYY/MM and MM/YYYY formats
    const mmyyyy = line.match(/(\d{1,2})[\/\-.](\d{4})/) || line.match(/(\d{4})[\/\-.](\d{1,2})/);
    if (mmyyyy && !result.month) {
      let m, y;
      if (parseInt(mmyyyy[1]) > 31) { y = parseInt(mmyyyy[1]); m = parseInt(mmyyyy[2]); }
      else { m = parseInt(mmyyyy[1]); y = parseInt(mmyyyy[2]); }
      if (m >= 1 && m <= 12 && y >= 2020 && y <= 2030) {
        result.month = String(m).padStart(2, '0');
        result.year = String(y);
      }
    }
    // Try "חודש 01 שנה 2025" or "שנת 2025" patterns
    const periodMatch = line.match(/חודש\s*:?\s*(\d{1,2})\s.*?שנ[הת]\s*:?\s*(\d{4})/);
    if (periodMatch && !result.month) {
      const m = parseInt(periodMatch[1]), y = parseInt(periodMatch[2]);
      if (m >= 1 && m <= 12 && y >= 2020 && y <= 2030) {
        result.month = String(m).padStart(2, '0'); result.year = String(y);
      }
    }
    for (const [name, num] of Object.entries(hebrewMonths)) {
      if (line.includes(name)) {
        const ym = line.match(/20\d{2}/);
        if (ym && !result.month) { result.month = num; result.year = ym[0]; }
      }
    }
  }

  const tryMatch = (patterns) => {
    for (const p of patterns) {
      const m = text.match(p);
      if (m) { const v = parseFloat(m[1].replace(/,/g, '')); if (v > 500 && v < 200000) return v; }
    }
    return null;
  };

  // tryMatchDed — for deductions (lower range: 1-100,000)
  // Extra safety: skip values followed by % (percentage rates, not amounts)
  const tryMatchDed = (patterns) => {
    for (const p of patterns) {
      const m = text.match(p);
      if (!m) continue;
      const v = parseFloat(m[1].replace(/,/g, ''));
      if (v <= 0 || v >= 100000) continue;
      // Belt-and-suspenders: verify this isn't a percentage (AMT lookahead should catch it, but just in case)
      const afterPos = m.index + m[0].length;
      const after = text.substring(afterPos, afterPos + 5);
      if (/^[.\d]*\s*%/.test(after)) continue;
      return v;
    }
    return null;
  };

  const SHK = `סה${QUO}כ`;

  result.gross = tryMatch([
    // Label → Amount (Hebrew reading order)
    new RegExp(`${SHK}\\s*תשלומים${GAP}${AMT}`),
    new RegExp(`${SHK}\\s*ברוטו${GAP}${AMT}`),
    new RegExp(`שכר\\s*ברוטו${GAP}${AMT}`),
    new RegExp(`ברוטו${GAP}${AMT}`),
    new RegExp(`תשלומים${GAP}${AMT}`),
    // Amount → Label (RTL PDF text extraction order)
    new RegExp(`${AMT}\\s*${SHK}\\s*תשלומים`),
    new RegExp(`${AMT}\\s*${SHK}\\s*ברוטו`),
    new RegExp(`${AMT}\\s*שכר\\s*ברוטו`),
    new RegExp(`${AMT}\\s*ברוטו`),
  ]);

  result.net = tryMatch([
    // Label → Amount
    new RegExp(`נטו\\s*לתשלום${GAP}${AMT}`),
    new RegExp(`${SHK}\\s*נטו${GAP}${AMT}`),
    new RegExp(`שכר\\s*נטו${GAP}${AMT}`),
    new RegExp(`${SHK}\\s*לתשלום${GAP}${AMT}`),
    new RegExp(`העברה\\s*לבנק${GAP}${AMT}`),
    new RegExp(`סכום\\s*לתשלום${GAP}${AMT}`),
    new RegExp(`נטו\\s*להעברה${GAP}${AMT}`),
    new RegExp(`לתשלום${GAP}${AMT}`),
    new RegExp(`נטו${GAP}${AMT}`),
    // Amount → Label
    new RegExp(`${AMT}\\s*נטו\\s*לתשלום`),
    new RegExp(`${AMT}\\s*${SHK}\\s*נטו`),
    new RegExp(`${AMT}\\s*שכר\\s*נטו`),
    new RegExp(`${AMT}\\s*${SHK}\\s*לתשלום`),
    new RegExp(`${AMT}\\s*העברה\\s*לבנק`),
    new RegExp(`${AMT}\\s*סכום\\s*לתשלום`),
    new RegExp(`${AMT}\\s*נטו\\s*להעברה`),
    new RegExp(`${AMT}\\s*נטו`),
  ]);

  // Deduction definitions — GAP allows extra words between label and amount
  // (e.g. "ביטוח לאומי עובד 250", "מס הכנסה מצטבר 1,200")
  const A = `₪?\\s*([0-9,]+\\.?\\d*)`; // inline AMT for deductions
  const G = `[^\\n]{0,20}?`; // short gap for deductions
  const dedDefs = [
    { key:'incomeTax', label:'מס הכנסה', patterns:[
      new RegExp(`מס\\s*הכנסה${G}${A}`), new RegExp(`${A}\\s*מס\\s*הכנסה`),
      new RegExp(`ניכוי\\s*מס${G}${A}`), new RegExp(`${A}\\s*ניכוי\\s*מס`),
    ]},
    { key:'nationalInsurance', label:'ביטוח לאומי', patterns:[
      // Full name with flexible gap (handles "ביטוח לאומי עובד", "דמי ביטוח לאומי", etc.)
      new RegExp(`ביטוח\\s*לאומי${G}${A}`), new RegExp(`${A}\\s*ביטוח\\s*לאומי`),
      new RegExp(`דמי\\s*ביטוח\\s*לאומי${G}${A}`),
      // Abbreviations: בט"ל, ב.לאומי, ב"ל
      new RegExp(`בט${QUO}ל${G}${A}`), new RegExp(`${A}\\s*בט${QUO}ל`),
      new RegExp(`ב\\.\\s*לאומי${G}${A}`),
      new RegExp(`ב${QUO}ל[:\\s]*${A}`),
    ]},
    { key:'healthTax', label:'מס בריאות', patterns:[
      new RegExp(`מס\\s*בריאות${G}${A}`), new RegExp(`${A}\\s*מס\\s*בריאות`),
      new RegExp(`דמי\\s*בריאות${G}${A}`),
      new RegExp(`בריאות${G}${A}`), new RegExp(`${A}\\s*בריאות`),
    ]},
    { key:'pension', label:'פנסיה', patterns:[
      new RegExp(`פנסי[הת]${G}${A}`), new RegExp(`${A}\\s*פנסי[הת]`),
      new RegExp(`הפרשה\\s*לפנסיה${G}${A}`),
      /מנורה[^\\n]{0,15}?₪?\s*([0-9,]+\.?\d*)/,
      /מבטחים[^\\n]{0,15}?₪?\s*([0-9,]+\.?\d*)/,
      /גמל[^\\n]{0,15}?₪?\s*([0-9,]+\.?\d*)/,
      /הראל[^\\n]{0,15}?₪?\s*([0-9,]+\.?\d*)/,
      /מגדל[^\\n]{0,15}?₪?\s*([0-9,]+\.?\d*)/,
      /כלל\s*ביטוח[^\\n]{0,15}?₪?\s*([0-9,]+\.?\d*)/,
      /אלטשולר[^\\n]{0,15}?₪?\s*([0-9,]+\.?\d*)/,
    ]},
    { key:'hishtalmut', label:'קרן השתלמות', patterns:[
      new RegExp(`קר[נן]\\s*השתלמות${G}${A}`), new RegExp(`${A}\\s*קר[נן]\\s*השתלמות`),
      new RegExp(`קרה${QUO}ש${G}${A}`), new RegExp(`${A}\\s*קרה${QUO}ש`),
      new RegExp(`השתלמות${G}${A}`),
    ]}
  ];
  for (const d of dedDefs) {
    const v = tryMatchDed(d.patterns);
    if (v) result.deductions[d.key] = { label: d.label, amount: v };
  }

  // NOTE: net is taken ONLY from an explicit net label in the text (above) or
  // from OCR. We deliberately do NOT derive net = gross − Σ(deductions): on the
  // scrambled RTL text of payslips like Michpal the deduction regexes grab
  // unrelated numbers (e.g. a house number from the address), producing a
  // confident-but-wrong net. A missing net here triggers the OCR fallback.
  if (result.gross && result.net) result.totalDeductions = Math.round((result.gross - result.net) * 100) / 100;

  return result;
}

// Parse Israeli Form 106 (טופס 106) — annual tax summary from employer
function parseForm106(text) {
  // Detect if this is a 106 form (handles 106, 0106, Tax Authority portal, various Hebrew titles)
  const is106 = /טופס\s*0?106|0?106\s*לשנת|אישור\s*שנתי|ריכוז\s*שנתי|סיכום\s*שנתי|אישור\s*(?:על\s*)?(?:ניכוי|הכנסה|לעובד)|דו.?ח?\s*שנתי|ריכוז\s*נתוני\s*שכר|סעיף\s*106|ניכויים\s*מ(?:משכורת|שכר\s*עבודה)|מידע\s*על\s*הכנסות|הכנסות\s*לשנת\s*המס|הופק\s*מ(?:ה)?אזור\s*אישי/.test(text);
  if (!is106) return null;

  const result = { year: null, annualGross: null, annualNet: null, monthlyGross: null, monthlyNet: null, months: 12 };

  // Extract year: "שנת מס 2025", "לשנת המס 2024", "לשנת 2025", "שנת 2025"
  const yearMatch = text.match(/שנ[תה]\s*(?:ה?מס\s*)?:?\s*(20\d{2})/) || text.match(/לשנ[תה]\s*(?:ה?מס\s*)?:?\s*(20\d{2})/) || text.match(/הכנסות\s*לשנ[תה]\s*(?:ה?מס\s*)?(20\d{2})/) || text.match(/(20\d{2})\s*שנ[תה]\s*(?:ה?מס)/);
  if (yearMatch) result.year = yearMatch[1];

  // If no year from label, try to find a standalone year
  if (!result.year) {
    const fallbackYear = text.match(/\b(202[0-9])\b/);
    if (fallbackYear) result.year = fallbackYear[1];
  }

  const SHK = `סה${QUO}כ`;
  // Annual amounts are typically 30,000–2,000,000
  const AMT106 = '₪?\\s*([0-9,]+(?:\\.\\d+)?)';
  const GAP106 = '[^\\n]{0,30}?';

  const tryMatch106 = (patterns) => {
    for (const p of patterns) {
      const m = text.match(p);
      if (m) { const v = parseFloat(m[1].replace(/,/g, '')); if (v > 100 && v < 2000000) return v; }
    }
    return null;
  };

  // Gross patterns for 106
  const SKH = `סך\\s*(?:הכל|הכול)`;  // "סך הכל" / "סך הכול" alternative to סה"כ
  result.annualGross = tryMatch106([
    new RegExp(`${SHK}\\s*הכנס[תה]\\s*עבודה${GAP106}${AMT106}`),
    new RegExp(`${SKH}\\s*הכנס[תה]\\s*עבודה${GAP106}${AMT106}`),
    new RegExp(`הכנס[תה]\\s*עבודה${GAP106}${AMT106}`),
    new RegExp(`${SHK}\\s*שכר\\s*ברוטו${GAP106}${AMT106}`),
    new RegExp(`${SHK}\\s*תשלומים${GAP106}${AMT106}`),
    new RegExp(`${SKH}\\s*תשלומים${GAP106}${AMT106}`),
    new RegExp(`הכנסה\\s*(?:חייבת|ברוטו|ממשכורת)${GAP106}${AMT106}`),
    new RegExp(`${SHK}\\s*ברוטו${GAP106}${AMT106}`),
    new RegExp(`שכר\\s*ברוטו\\s*שנתי${GAP106}${AMT106}`),
    new RegExp(`${SHK}\\s*שכר\\s*עבודה${GAP106}${AMT106}`),
    new RegExp(`${SKH}\\s*שכר\\s*עבודה${GAP106}${AMT106}`),
    new RegExp(`שכר\\s*עבודה${GAP106}${AMT106}`),
    new RegExp(`${SKH}\\s*ברוטו${GAP106}${AMT106}`),
    // Tax Authority portal format: "משכורת ותשלומים 1,874", "סה''כ (158/172) 1,874"
    new RegExp(`משכורת\\s*ותשלומים${GAP106}${AMT106}`),
    new RegExp(`${SHK}\\s*\\(158\\/172\\)${GAP106}${AMT106}`),
    new RegExp(`${SHK}\\s*\\(158${GAP106}${AMT106}`),
    // RTL order
    new RegExp(`${AMT106}\\s*${SHK}\\s*הכנס[תה]\\s*עבודה`),
    new RegExp(`${AMT106}\\s*${SKH}\\s*הכנס[תה]\\s*עבודה`),
    new RegExp(`${AMT106}\\s*הכנס[תה]\\s*עבודה`),
    new RegExp(`${AMT106}\\s*${SHK}\\s*שכר\\s*ברוטו`),
    new RegExp(`${AMT106}\\s*${SHK}\\s*תשלומים`),
    new RegExp(`${AMT106}\\s*הכנסה\\s*(?:חייבת|ברוטו|ממשכורת)`),
    new RegExp(`${AMT106}\\s*שכר\\s*עבודה`),
    new RegExp(`${AMT106}\\s*משכורת\\s*ותשלומים`),
  ]);

  // Net patterns for 106
  result.annualNet = tryMatch106([
    new RegExp(`${SHK}\\s*נטו${GAP106}${AMT106}`),
    new RegExp(`${SKH}\\s*נטו${GAP106}${AMT106}`),
    new RegExp(`נטו\\s*לתשלום${GAP106}${AMT106}`),
    new RegExp(`${SHK}\\s*לתשלום${GAP106}${AMT106}`),
    new RegExp(`${SKH}\\s*לתשלום${GAP106}${AMT106}`),
    new RegExp(`שכר\\s*נטו\\s*שנתי${GAP106}${AMT106}`),
    new RegExp(`שכר\\s*נטו${GAP106}${AMT106}`),
    // RTL order
    new RegExp(`${AMT106}\\s*${SHK}\\s*נטו`),
    new RegExp(`${AMT106}\\s*${SKH}\\s*נטו`),
    new RegExp(`${AMT106}\\s*נטו\\s*לתשלום`),
    new RegExp(`${AMT106}\\s*שכר\\s*נטו`),
  ]);

  // Number of months worked (if specified): "מספר חודשי עבודה: 10", "חדשי עבודה בשנת המס"
  // Also count V marks from Tax Authority portal format: "V V V V 4"
  const monthsMatch = text.match(/(?:מספר\s*)?חו?דש[יה]\s*(?:עבודה)?[:\s]*(\d{1,2})/)
    || text.match(/(\d{1,2})\s*חו?דש[יה]\s*עבודה/)
    || text.match(/חו?דש[יה]\s*עבודה[^]*?(?:V\s*)+(\d{1,2})\b/);
  if (monthsMatch) {
    const mo = parseInt(monthsMatch[1]);
    if (mo >= 1 && mo <= 12) result.months = mo;
  }

  if (!result.annualGross && !result.annualNet) return null;

  // Calculate monthly averages
  if (result.annualGross) result.monthlyGross = Math.round(result.annualGross / result.months);
  if (result.annualNet) result.monthlyNet = Math.round(result.annualNet / result.months);

  return result;
}

async function extractPDFText(arrayBuffer) {
  await FTLoad.pdfjs();
  if (typeof pdfjsLib === 'undefined') throw new Error('ספריית PDF לא נטענה');
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  let ltrText = '';
  let rtlText = '';
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    const lines = {};
    content.items.forEach(item => {
      const y = Math.round(item.transform[5]);
      if (!lines[y]) lines[y] = [];
      lines[y].push({ text: item.str, x: item.transform[4] });
    });
    Object.keys(lines).map(Number).sort((a,b)=>b-a).forEach(y => {
      const sorted = lines[y].sort((a,b)=>a.x-b.x);
      ltrText += sorted.map(i=>i.text).join(' ') + '\n';
      rtlText += sorted.slice().reverse().map(i=>i.text).join(' ') + '\n';
    });
  }
  // Return both orderings — try LTR first, if parsing fails caller can try RTL
  return { ltrText, rtlText, hasText: ltrText.replace(/\s/g, '').length > 20 };
}

// ==================== OCR FALLBACK (Tesseract.js) ====================
// pdf.js's text layer drops the highlighted summary boxes on some payslips
// (Michpal's "שכר נטו", "סה"כ ניכויי חובה", and others). Rendering the page to
// a canvas and OCR'ing it recovers them because OCR reads the pixels, and it
// preserves visual adjacency so "שכר נטו 5,411" lands together.

let _ocrWorker = null;
async function getOCRWorker(onStatus) {
  if (_ocrWorker) return _ocrWorker;
  if (onStatus) onStatus('טוען ספריית OCR...');
  await FTLoad.tesseract();
  if (typeof Tesseract === 'undefined') throw new Error('ספריית OCR לא נטענה');
  if (onStatus) onStatus('טוען מנוע OCR (פעם ראשונה)...');
  _ocrWorker = await Tesseract.createWorker('heb+eng');
  return _ocrWorker;
}

// Render every PDF page to canvas and OCR it. Returns the concatenated text.
async function ocrPDF(arrayBuffer, onProgress) {
  await FTLoad.pdfjs();
  if (typeof pdfjsLib === 'undefined') throw new Error('ספריית PDF לא נטענה');
  const worker = await getOCRWorker(onProgress ? (s) => onProgress(0, 0, s) : null);
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  let text = '';
  for (let i = 1; i <= pdf.numPages; i++) {
    if (onProgress) onProgress(i, pdf.numPages);
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale: 2.5 });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    const { data } = await worker.recognize(canvas);
    text += data.text + '\n';
    canvas.width = canvas.height = 0; // free memory
  }
  return text;
}

// OCR a single image file (jpg/png/…). Returns the recognized text.
async function ocrImage(file, onProgress) {
  const worker = await getOCRWorker(onProgress ? (s) => onProgress(0, 0, s) : null);
  const url = URL.createObjectURL(file);
  try {
    const { data } = await worker.recognize(url);
    return data.text;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Pull the net-pay figure out of (OCR'd) text. Net is labelled — never inferred
// from deductions. Validated against the gross when we have it (net is always
// a fraction of gross), which also discards OCR noise like a missing decimal.
function extractNet(text, grossHint) {
  const N = '([0-9]{1,3}(?:,[0-9]{3})+(?:\\.[0-9]{1,2})?|[0-9]+\\.[0-9]{1,2}|[0-9]{3,6})';
  const labels = [
    `נטו\\s*לתשלום\\s*[:₪]*\\s*${N}`,
    `שכר\\s*נטו\\s*[:₪]*\\s*${N}`,
    `נטו\\s*להעברה\\s*[:₪]*\\s*${N}`,
    `סכום\\s*לתשלום\\s*[:₪]*\\s*${N}`,
    `העברה\\s*ל?בנק\\S*\\s*[:₪]*\\s*${N}`,
    `${N}\\s*נטו\\s*לתשלום`,
    `${N}\\s*שכר\\s*נטו`,
  ];
  const ok = v => v >= 800 && v <= 200000 && (!grossHint || (v <= grossHint * 1.03 && v >= grossHint * 0.30));
  for (const lab of labels) {
    const re = new RegExp(lab, 'g');
    let m;
    while ((m = re.exec(text))) {
      const v = parseFloat(m[1].replace(/,/g, ''));
      if (ok(v)) return v;
    }
  }
  return null;
}

// ==================== CPI TAX SIMULATOR HELPERS ====================

const CPI_CACHE_KEY = 'cpi_data_v5';
const CPI_RETRY_MS = 6 * 60 * 60 * 1000; // how soon to ask again for an index that is late
const CF_WORKER_BASE = window.FTData.WORKER_BASE;

// שיעורי אינפלציה שנתיים ידועים לישראל (מקור: הלמ"ס / בנק ישראל)
// ניתן לעדכן את הערכים הבאים מדי שנה
const IL_ANNUAL_INFLATION = {
  2008: 3.8, 2009: 3.3, 2010: 2.7, 2011: 3.4, 2012: 1.7,
  2013: 1.6, 2014: 0.5, 2015: -0.6, 2016: -0.5, 2017: 0.2,
  2018: 0.9, 2019: 0.8, 2020: 0.5, 2021: 2.0, 2022: 5.3,
  2023: 3.6, 2024: 3.2, 2025: 3.5
};

// בונה Map של מדד חודשי מאינטרפולציה ליניארית של שיעורי האינפלציה השנתיים
// בסיס: ינואר 2010 = 100.00
function buildStaticCPIMap() {
  const map = new Map();
  let value = 100.0;
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1; // 1-indexed
  for (let year = 2010; year <= currentYear; year++) {
    const rate = IL_ANNUAL_INFLATION[year] ?? 3.0;
    const monthly = Math.pow(1 + rate / 100, 1 / 12);
    const maxMonth = (year === currentYear) ? currentMonth : 12;
    for (let month = 1; month <= maxMonth; month++) {
      map.set(`${year}-${String(month).padStart(2, '0')}`, parseFloat(value.toFixed(3)));
      value *= monthly;
    }
  }
  return map;
}

// The month whose index was the last one published before the given day. CBS publishes a
// month's index on the 15th of the next one, in the evening, so it counts from the 16th.
function publishedCPIKey(day) {
  const [y, m, d] = day.split('-').map(Number);
  const back = d > 15 ? 1 : 2;
  const t = new Date(Date.UTC(y, m - 1 - back, 1));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}`;
}

// Returns { map, source }. The cache lives until the next index is due, not for a fixed
// 30 days: that hid a new index for weeks. The estimate at the bottom is never cached, so
// one failed request no longer turns into a month of estimated figures.
async function fetchCPIMap() {
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem(CPI_CACHE_KEY)); } catch(e) {}
  const cachedResult = () => ({ map: new Map(cached.entries), source: cached.source });
  if (cached?.entries?.length) {
    const newest = cached.entries[cached.entries.length - 1][0];
    if (newest >= publishedCPIKey(new Date().toISOString().slice(0, 10))) return cachedResult();
    if (Date.now() - cached.fetchedAt < CPI_RETRY_MS) return cachedResult();
  }
  const keep = (map, source) => {
    try { localStorage.setItem(CPI_CACHE_KEY, JSON.stringify({ entries: [...map], fetchedAt: Date.now(), source })); } catch(e) {}
    return { map, source };
  };

  // 1. ישירות מהלמ"ס (CORS פתוח לדפדפן). 300 חודשים, מאז 2001
  try {
    const resp = await fetch('https://api.cbs.gov.il/index/data/price?id=120010&format=json&lang=en&PageSize=300',
      { signal: AbortSignal.timeout(8000) });
    if (resp.ok) {
      const map = parseCBSCPIData(await resp.json());
      if (map.size > 50) return keep(map, 'cbs');
    }
  } catch(e) { /* נפל — נסה דרך Worker */ }

  // 2. גיבוי דרך Worker (ייתכן שייכשל - CBS חוסם את CF)
  try {
    const resp = await fetch(`${CF_WORKER_BASE}/cpi`, { signal: AbortSignal.timeout(8000) });
    if (resp.ok) {
      const data = await resp.json();
      const map = data?.error ? new Map() : parseCBSCPIData(data);
      if (map.size > 50) return keep(map, 'cbs-worker');
    }
  } catch(e) {}

  // 3. מדד אמיתי שמור, גם אם חסר בו החודש האחרון, עדיף על הערכה
  if (cached?.entries?.length) return cachedResult();
  return { map: buildStaticCPIMap(), source: 'static' };
}

// Parses the CBS API response into one continuous index. CBS re-bases every two years, so
// the published values are used within a base, where they are exact, and the published
// monthly percent only to step across a re-base. Chaining the percent for every month, as
// this did before, accumulates its rounding.
function parseCBSCPIData(data) {
  const map = new Map();
  // Modern shape: { month: [{ date: [{year, month, percent, currBase: { baseDesc, value }}, ...] }] }
  const rawDates = data?.month?.[0]?.date;
  if (Array.isArray(rawDates) && rawDates.length > 0) {
    const sorted = [...rawDates].sort((a,b) => (a.year - b.year) || (a.month - b.month));
    let value = 100;  // anchor; only the ratio between months matters
    let prev = null;
    for (const item of sorted) {
      const now = item.currBase, was = prev?.currBase;
      if (prev) {
        value *= now?.value > 0 && was?.value > 0 && now.baseDesc === was.baseDesc
          ? now.value / was.value
          : 1 + Number(item.percent ?? 0) / 100;
      }
      map.set(`${item.year}-${String(item.month).padStart(2,'0')}`, parseFloat(value.toFixed(4)));
      prev = item;
    }
    return map;
  }

  // Legacy shape (X0/X1) — fallback
  const rows = data?.Data?.Row ?? data?.data?.Row ?? data?.rows ?? data ?? [];
  const arr = Array.isArray(rows) ? rows : [];
  for (const item of arr) {
    const rawPeriod = item.X0 ?? item.period ?? item.Period ?? item.date ?? '';
    const rawValue  = item.X1 ?? item.value ?? item.Value ?? item.indexValue ?? '';
    const value = parseFloat(String(rawValue).replace(',', '.'));
    if (!rawPeriod || isNaN(value)) continue;
    const p = String(rawPeriod);
    let key = '';
    if (p.includes('M')) {
      const [yr, mo] = p.split('M');
      key = `${yr}-${String(mo).padStart(2, '0')}`;
    } else if (/^\d{4}-\d{2}/.test(p)) {
      key = p.substring(0, 7);
    }
    if (key) map.set(key, value);
  }
  return map;
}

// Section 88: the index that counts on a day is the last one published before it.
// A day newer than the data gets the newest index; one older than the data gets null.
function getCPIForDate(day, cpiMap) {
  if (!day || !cpiMap?.size) return null;
  const key = publishedCPIKey(day);
  const latest = getLatestCPI(cpiMap);
  return key > latest.key ? latest.value : (cpiMap.get(key) ?? null);
}

function getLatestCPI(cpiMap) {
  if (!cpiMap || cpiMap.size === 0) return null;
  const keys = [...cpiMap.keys()].sort();
  return { key: keys[keys.length - 1], value: cpiMap.get(keys[keys.length - 1]) };
}

// ==================== FX (Currency) HISTORY HELPERS ====================
// The Bank of Israel's representative rate for every day, from data/boi-exchange-rates.json
// (tools/fetch-boi-fx.mjs, refreshed by a workflow). For a security priced in foreign
// currency the exchange rate takes the index's place under section 88.

async function fetchFXMap() {
  const load = async () => {
    const resp = await fetch('data/boi-exchange-rates.json', { signal: AbortSignal.timeout(15000) });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const { currencies, days } = await resp.json();
    return new Map(days.map(([day, ...rates]) => [day, Object.fromEntries(currencies.map((c, i) => [c, rates[i]]))]));
  };
  try { return await load(); }
  catch (e) {
    // No rates means no foreign holdings in the result, and the screen says which.
    console.warn('Exchange rates did not load:', e?.message);
    return new Map();
  }
}

const addDays = (day, n) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);

// The representative rate on a day, or the last one before it (weekends, holidays).
// Returns { rate, asOf }, or null when the series does not reach that far back.
function getFXForDate(day, fxMap, currency) {
  if (!fxMap?.size) return null;
  for (let i = 0; i <= 14; i++) {
    const asOf = addDays(day, -i), rate = Number(fxMap.get(asOf)?.[currency]);
    if (rate > 0) return { rate, asOf };
  }
  const newest = [...fxMap.keys()].sort().pop();
  const rate = Number(fxMap.get(newest)?.[currency]);
  return day > newest && rate > 0 ? { rate, asOf: newest } : null;
}

// Today's rate for a currency, and where it came from.
//
// This used to fall back to a hardcoded 3.6 for the dollar and 3.9 for everything else.
// 3.9 was never a rate for anything — it is a number that was roughly the euro once, and
// it was being applied to any currency that was not the dollar. Every figure on this
// screen is in shekels, so the rate scales the whole comparison, and a wrong one moved
// the tax silently: there is no way to tell a made-up rate from a real one by looking.
//
// fxMap is already fetched for the historical cost basis, so a real dated rate for the
// same currencies is available at no extra cost. It can lag by a few days, which is why
// the day it came from is returned with it and shown on screen. When there is
// no rate at all the answer is null and the caller drops the holding — a tax figure
// nobody can check is worse than an admitted gap.
function currentFX(currency, currentRates, fxMap) {
  if (!currency || currency === 'ILS') return { rate: 1, source: 'ils' };
  const live = Number(currentRates?.[currency]);
  if (live > 0) return { rate: live, source: 'live' };
  const keys = [...(fxMap?.keys() || [])].sort();
  for (let i = keys.length - 1; i >= 0; i--) {
    const v = Number(fxMap.get(keys[i])?.[currency]);
    if (v > 0) return { rate: v, source: keys[i] };
  }
  return { rate: null, source: null };
}

// ====================================================================

function getRemainingLots(purchases, sales, symbol) {
  const sym = (symbol || '').toUpperCase();
  const lots = (purchases || [])
    .filter(p => (p.symbol || '').toUpperCase() === sym)
    .sort((a, b) => new Date(a.date) - new Date(b.date))
    .map(p => {
      const shares = Number(p.shares || 0);
      const fee = Number(p.fee || 0);
      const lotCurrency = p.currency || 'ILS';
      // Resolve actual per-share cost IN THE LOT'S NATIVE CURRENCY (including fee — per Israeli
      // tax law, cost basis includes commissions).
      //
      // CRITICAL: for non-ILS lots, `p.amount` is stored in NIS (the actual NIS spent at the
      // historical FX), NOT in the lot's currency. Must use `originalAmount` (with fee) or
      // `original_amount` (without fee) for foreign-currency lots.
      let perShareCost = 0;
      if (lotCurrency === 'ILS') {
        if (Number(p.amount) > 0 && shares > 0) {
          perShareCost = Number(p.amount) / shares;
        } else if (Number(p.price) > 0 && shares > 0) {
          perShareCost = Number(p.price) + (fee / shares);
        } else if (Number(p.original_price) > 0 && shares > 0) {
          perShareCost = Number(p.original_price) + (fee / shares);
        }
      } else {
        // Foreign currency: prefer originalAmount (FCY total inc. fee) → original_amount + fee → original_price + fee
        if (Number(p.originalAmount) > 0 && shares > 0) {
          perShareCost = Number(p.originalAmount) / shares;
        } else if (Number(p.original_amount) > 0 && shares > 0) {
          const feeFCY = (p.fee_currency || 'ILS') === lotCurrency ? fee : 0;
          perShareCost = (Number(p.original_amount) + feeFCY) / shares;
        } else if (Number(p.original_price) > 0 && shares > 0) {
          const feeFCY = (p.fee_currency || 'ILS') === lotCurrency ? fee : 0;
          perShareCost = Number(p.original_price) + (feeFCY / shares);
        } else if (Number(p.price) > 0 && shares > 0) {
          perShareCost = Number(p.price);
        }
      }
      return { date: p.date, price: perShareCost, shares, currency: lotCurrency, remaining: shares };
    });

  for (const sale of (sales || []).filter(s => (s.symbol || '').toUpperCase() === sym).sort((a, b) => new Date(a.date) - new Date(b.date))) {
    let toSell = Number(sale.shares || 0);
    for (const lot of lots) {
      if (toSell <= 0 || lot.remaining <= 0) continue;
      const used = Math.min(toSell, lot.remaining);
      lot.remaining -= used;
      toSell -= used;
    }
  }
  return lots.filter(l => l.remaining > 0.0001);
}

// The bonds list holds mutual funds, kept apart from the stocks and in units rather than
// shares. An Israeli fund's units are taxed at 25% of the gain over the index, the same rule
// as an indexed shekel holding, so it is read as one.
function bondAsHolding(bond) {
  return { symbol: bond.symbol || bond.name || '', name: bond.name, shares: Number(bond.units || 0),
    costBasis: Number(bond.costBasis || 0), currentPrice: Number(bond.currentPrice || 0),
    currency: bond.currency || 'ILS', purchaseDate: bond.purchaseDate, isCPIIndexed: true, isBond: true };
}

// A fund's own trades, in the shape getRemainingLots reads. The first purchase is recorded
// without a unit count of its own, only in its note ("קנייה: 250 × ..."). When the trades do
// not add up to the units held, there is no telling which lots are left, and the answer is
// none: the caller then uses the average cost.
function bondLots(bond, purchases, sales) {
  const h = bondAsHolding(bond);
  const mine = t => t.assetType === 'bonds' && (t.assetId != null && bond.id != null
    ? t.assetId === bond.id : (t.symbol || t.fundName) === h.symbol);
  const units = t => Number(t.shares || t.units) || Number(/^קנייה: ([\d.]+) ×/.exec(t.note || '')?.[1]) || 0;
  const read = t => ({ ...t, symbol: h.symbol, shares: units(t), currency: h.currency });
  const lots = getRemainingLots((purchases || []).filter(mine).map(read), (sales || []).filter(mine).map(read), h.symbol);
  const known = lots.reduce((sum, l) => sum + l.remaining, 0);
  return Math.abs(known - h.shares) < 0.001 ? lots : [];
}

// Section 88: the real gain is the gain less its inflationary part, which is how much the
// index raised the cost. A falling index raises nothing, and indexing never creates or
// deepens a loss.
function realGain(proceeds, cost, indexRatio) {
  const gain = proceeds - cost;
  return gain <= 0 ? gain : Math.max(0, gain - Math.max(0, cost * (indexRatio - 1)));
}

function calcSimulatedTax(holding, remainingLots, cpiMap, fxMap, currentRates) {
  const currentPrice = Number(holding.currentPrice || 0);
  const currency = holding.currency || 'ILS';
  const latest = getLatestCPI(cpiMap);

  // Which rate each currency here was priced with, so the caller can say so, and which
  // had none at all, so the caller can drop the holding instead of showing a number.
  const fxUsed = new Map(), fxMissing = new Set();
  // Purchases the data does not cover: newer than the last rate, or older than the index.
  const fxLate = new Set(); let cpiMissing = false;
  const fxAt = cur => {
    const { rate, source } = currentFX(cur, currentRates, fxMap);
    if (rate === null) { fxMissing.add(cur); return null; }
    // Shekels are not converted, so there is no rate here to report the age of.
    if (source !== 'ils') fxUsed.set(cur, source);
    return rate;
  };

  let totalGainFlat = 0, totalGainReal = 0;
  const soldLots = []; let costMissing = false;  // lot by lot, oldest first, for sellForTax
  const adjustmentType = currency === 'ILS' ? (holding.isCPIIndexed ? 'cpi' : 'none') : 'fx';

  const fallbackCost = Number(holding.costBasis || 0);  // עלות ממוצעת ללוטים חסרי price

  const lotsToUse = remainingLots.length > 0
    ? remainingLots
    : [{ date: holding.purchaseDate, price: fallbackCost, shares: Number(holding.shares || 0), currency, remaining: Number(holding.shares || 0) }];

  for (const lot of lotsToUse) {
    const lotCurrency = lot.currency || currency;
    const lotPrice = Number(lot.price) > 0 ? Number(lot.price) : fallbackCost;
    const sharesUsed = lot.remaining;
    if (lotPrice === 0 && sharesUsed > 0) costMissing = true;
    if (lotPrice === 0 || sharesUsed <= 0) continue;
    const day = /^\d{4}-\d{2}-\d{2}/.test(lot.date) ? String(lot.date).slice(0, 10) : null;

    const fxSell = fxAt(lotCurrency);
    if (fxSell === null) continue;  // the caller drops the whole holding; see fxMissing
    const proceeds = currentPrice * fxSell * sharesUsed;

    // The broker-style gain, as the portfolio page shows it: today's rate on both sides.
    const lotFlat = (currentPrice - lotPrice) * fxSell * sharesUsed;
    totalGainFlat += lotFlat;

    // A lot with no date cannot be indexed, so its cost stays as it is.
    let fxBuy = fxSell, indexRatio = 1;
    if (day && lotCurrency !== 'ILS') {
      const bought = getFXForDate(day, fxMap, lotCurrency);
      if (!bought) { fxMissing.add(lotCurrency); continue; }
      if (addDays(bought.asOf, 5) < day) fxLate.add(lotCurrency);
      fxBuy = bought.rate;
      indexRatio = fxSell / fxBuy;
    } else if (day && holding.isCPIIndexed) {
      const bought = getCPIForDate(day, cpiMap);
      if (bought) indexRatio = latest.value / bought;
      else cpiMissing = true;
    }
    const lotReal = realGain(proceeds, lotPrice * fxBuy * sharesUsed, indexRatio);
    totalGainReal += lotReal;
    soldLots.push({ shares: sharesUsed, proceeds, flatGain: lotFlat, realGain: lotReal });
  }

  return {
    // Signed and unrounded: a loss here offsets gains elsewhere, so the totals are the
    // caller's to take.
    flatGain: totalGainFlat,
    realGain: totalGainReal,
    soldLots, costMissing,
    adjustmentType,                  // 'cpi' | 'fx' | 'none' — for UI badge
    lotsFromHistory: remainingLots.length > 0,
    cpiMissing,
    fxMissing: [...fxMissing],
    fxLate: [...fxLate],
    fxSources: [...fxUsed.entries()]
  };
}

// 25% on the net of everything sold. Losses offset gains (section 92), and a net loss owes
// nothing. Each row carries its signed share, so the column adds up to the total.
const CAPITAL_GAINS_RATE = 0.25;
function totalSimulatedTax(rows) {
  const net = key => Math.max(0, rows.reduce((sum, r) => sum + r[key], 0)) * CAPITAL_GAINS_RATE;
  const flat = Math.round(net('flatGain')), real = Math.round(net('realGain'));
  return { flat, real, savings: flat - real };
}

// What selling this many units gives, oldest lots first, as the tax law orders them.
function sellUnits(lots, units) {
  const sum = { units: 0, proceeds: 0, flatGain: 0, realGain: 0 };
  for (const lot of lots) {
    const used = Math.min(units - sum.units, lot.shares);
    if (used <= 0) break;
    const part = used / lot.shares;
    sum.units += used;
    sum.proceeds += lot.proceeds * part;
    sum.flatGain += lot.flatGain * part;
    sum.realGain += lot.realGain * part;
  }
  return { ...sum, tax: Math.max(0, sum.realGain) * CAPITAL_GAINS_RATE, flatTax: Math.max(0, sum.flatGain) * CAPITAL_GAINS_RATE };
}

// The other direction: the smallest sale whose real tax comes to a given amount. Lots have
// different costs, so the gain per unit changes along the way and there is no single ratio.
// Units are rounded down, so the tax never passes the target. When no sale gets that far,
// `sale` is the one with the highest tax there is.
function sellForTax(lots, targetTax) {
  const need = targetTax / CAPITAL_GAINS_RATE;
  const whole = lots.every(l => Number.isInteger(l.shares));
  const step = whole ? 1 : 10000;
  let units = 0, gain = 0, peakGain = 0, peakUnits = 0;
  for (const lot of lots) {
    if (lot.realGain > 0 && gain + lot.realGain >= need - 1e-6) {
      const exact = units + Math.min(1, (need - gain) / lot.realGain) * lot.shares;
      const rounded = Math.floor(exact * step + 1e-6) / step;
      return { reached: true, whole, sale: sellUnits(lots, rounded) };
    }
    units += lot.shares;
    gain += lot.realGain;
    if (gain > peakGain) { peakGain = gain; peakUnits = units; }
  }
  return { reached: false, whole, sale: sellUnits(lots, peakUnits) };
}

// ====================================================================

function TaxBracketWaterfall({ fatherAnnual, motherAnnual, brackets = TAX_BRACKETS }) {
  const colors = ['#22c55e','#84cc16','#eab308','#f97316','#ef4444','#dc2626','#991b1b'];
  const labels = ['10%','14%','20%','31%','35%','47%','50%'];
  const fmNum = v => v.toLocaleString('he-IL');

  function computeBreakdown(annual) {
    const result = [];
    let prev = 0;
    for (let i = 0; i < brackets.length; i++) {
      const b = brackets[i];
      const taxable = Math.max(0, Math.min(annual, b.limit) - prev);
      const tax = Math.round(taxable * b.rate);
      result.push({ from: prev, to: b.limit === Infinity ? prev + taxable : b.limit, rate: b.rate, taxable, tax, color: colors[i], label: labels[i] });
      prev = b.limit;
      if (annual <= b.limit) break;
    }
    return result;
  }

  const fBreak = computeBreakdown(fatherAnnual);
  const mBreak = computeBreakdown(motherAnnual);
  const fTotalTax = fBreak.reduce((s, b) => s + b.tax, 0);
  const mTotalTax = mBreak.reduce((s, b) => s + b.tax, 0);
  const maxIncome = Math.max(fatherAnnual, motherAnnual, 84120);

  function renderBar(breakdown, annual, totalTax, label, clr) {
    if (annual <= 0) return null;
    return (
      <div className="tax-waterfall__person" style={{ marginBottom: 16 }}>
        <div className="tax-waterfall__person-head" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <span className="tax-waterfall__person-label" style={{ fontSize: 13, fontWeight: 600, color: clr }}>{label} — הכנסה חייבת ₪{fmNum(annual)} לשנה</span>
          <span className="tax-waterfall__tax" style={{ fontSize: 13, fontWeight: 700, color: '#ef4444' }}>מס: ₪{fmNum(totalTax)} ({annual > 0 ? (totalTax / annual * 100).toFixed(1) : 0}%)</span>
        </div>
        <div className="tax-waterfall__track" style={{ display: 'flex', height: 36, borderRadius: 8, overflow: 'hidden', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)' }}>
          {breakdown.filter(b => b.taxable > 0).map(b => {
            const widthPct = (b.taxable / maxIncome) * 100;
            return (
              <div className="tax-waterfall__segment" key={b.label} style={{
                width: widthPct + '%', minWidth: widthPct > 3 ? '28px' : '0',
                background: b.color, display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 10, fontWeight: 700, color: '#000', transition: 'all 0.3s ease',
                cursor: 'default', position: 'relative'
              }} title={`מדרגה ${b.label}: ₪${fmNum(b.taxable)} × ${b.label} = ₪${fmNum(b.tax)} מס`}>
                {widthPct > 6 ? b.label : ''}
              </div>);
          })}
        </div>
        <div className="tax-waterfall__chips" style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
          {breakdown.filter(b => b.taxable > 0).map(b => (
            <span className="tax-waterfall__chip" key={b.label} style={{ fontSize: 10, color: 'hsl(215,12%,52%)', background: 'rgba(0,0,0,0.3)', padding: '2px 6px', borderRadius: 4, borderRight: '3px solid ' + b.color }}>
              {b.label}: ₪{fmNum(b.tax)}
            </span>
          ))}
        </div>
      </div>);
  }

  return (
    <div className="tax-panel tax-view tax-view--credits tax-waterfall" style={{ background: 'rgba(255,255,255,0.035)', borderRadius: 14, border: '1px solid rgba(255,255,255,0.07)', padding: 18, marginBottom: 16 }}>
      <h2 className="tax-panel__title" style={{ fontSize: 15, fontWeight: 700, color: 'hsl(142, 60%, 50%)', margin: '0 0 14px' }}>📊 ויזואליזציית מדרגות מס</h2>
      <div className="tax-waterfall__legend" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
        {colors.map((c, i) => (
          <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'hsl(215,12%,58%)' }}>
            <span className="tax-waterfall__swatch" style={{ width: 12, height: 12, borderRadius: 3, background: c, display: 'inline-block' }}></span>
            {labels[i]}
          </span>
        ))}
      </div>
      {renderBar(fBreak, fatherAnnual, fTotalTax, '👨 האב', '#7ab8e0')}
      {renderBar(mBreak, motherAnnual, mTotalTax, '👩 האם', '#d898c8')}
      <div className="tax-waterfall__total" style={{ marginTop: 12, padding: '12px 16px', background: 'rgba(76,175,80,0.08)', borderRadius: 10, textAlign: 'center' }}>
        <div style={{ fontSize: 12, color: 'hsl(215, 12%, 52%)' }}>סה״כ מס הכנסה משק הבית (לפני זיכויים)</div>
        <div style={{ fontSize: 26, fontWeight: 800, color: '#ef4444' }}>₪{fmNum(fTotalTax + mTotalTax)}</div>
        <div style={{ fontSize: 11, color: 'hsl(215, 12%, 52%)' }}>שיעור מס ממוצע: {(fatherAnnual + motherAnnual) > 0 ? ((fTotalTax + mTotalTax) / (fatherAnnual + motherAnnual) * 100).toFixed(1) : 0}%</div>
      </div>
    </div>);
}

function App() {
  const taxData = window.__taxData || { loaded: false, years: {}, availableYears: [] };
  const saved = window.__taxSettings;

  const [selectedYear, setSelectedYear] = useState('');
  const [autoApplied, setAutoApplied] = useState(!!saved);
  const [payslips, setPayslips] = useState((window.__payslipData || {}).payslips || []);
  const [pendingPayslip, setPendingPayslip] = useState(null);
  const [payslipEarner, setPayslipEarner] = useState('');
  const [payslipStatus, setPayslipStatus] = useState('');
  const [fM, setFM] = useState(saved?.fM ?? 6000);
  const [mM, setMM] = useState(saved?.mM ?? 5000);
  const [children, setChildren] = useState(saved?.children ?? [
    { id: 1, age: 3 },
    { id: 2, age: 2 },
    { id: 3, age: 0 },
  ]);
  const [nextId, setNextId] = useState(saved?.nextId ?? 4);
  const [stl, setStl] = useState(saved?.stl ?? true);
  const [cg, setCg] = useState(saved?.cg ?? 80000);
  const [fRatio, setFRatio] = useState(saved?.fRatio ?? 1.0);
  const [mRatio, setMRatio] = useState(saved?.mRatio ?? 1.0);
  const [bizByYear, setBizByYear] = useState(() => readBizByYear(saved));
  // The year as selected, not the nearest one with known tax rates, so 2028 is not saved over 2027.
  const bizYear = String(selectedYear || CURRENT_YEAR);
  const biz = useMemo(() => bizForYear(bizByYear, bizYear), [bizByYear, bizYear]);
  const updateBiz = (who, patch) => setBizByYear(prev => patchBizYear(prev, bizYear, who, patch));
  const [det, setDet] = useState(false);
  const [workspace, setWorkspace] = useState('household');

  const payslipSyncMessage = useCallback((status) => {
    if (!status) return '';
    if (status.state === 'stored-local') return 'נשמר במכשיר';
    if (status.state === 'pending') return `נשמר במכשיר — ${status.pendingCount || 1} ממתינים לסנכרון`;
    if (status.state === 'syncing') return 'מסנכרן את התלושים לענן...';
    if (status.state === 'cloud') return 'נשמר בענן';
    if (status.state === 'conflict') return 'נשמר במכשיר — נדרשת הכרעה בהתנגשות';
    if (status.state === 'error') return 'נשמר במכשיר — הסנכרון נכשל וינוסה שוב';
    return '';
  }, []);

  useEffect(() => {
    const handler = event => {
      const status = event.detail;
      const message = payslipSyncMessage(status);
      if (message) setPayslipStatus(message);
    };
    document.addEventListener('payslipSyncStatusChanged', handler);
    if (window.__payslipSyncState) handler({ detail: window.__payslipSyncState });
    return () => document.removeEventListener('payslipSyncStatusChanged', handler);
  }, [payslipSyncMessage]);

  // CPI Tax Simulator state
  const [cpiSim, setCpiSim] = useState(null);
  const [cpiLoading, setCpiLoading] = useState(false);
  const [cpiError, setCpiError] = useState('');
  const [cpiExpanded, setCpiExpanded] = useState(false);
  const [sellSymbol, setSellSymbol] = useState('');
  const [sellTax, setSellTax] = useState('');

  const runCPISim = useCallback(async () => {
    setCpiLoading(true);
    setCpiError('');
    try {
      const [{ map: cpiMap, source: dataSource }, fxMap] = await Promise.all([fetchCPIMap(), fetchFXMap()]);

      // Firebase נטען? אם לא — fallback ל-localStorage (מקור האמת המקומי)
      let holdings  = window.__portfolioHoldings;
      let bonds     = window.__portfolioBonds;
      let purchases = window.__portfolioPurchases;
      let sales     = window.__portfolioSales;
      let splits    = window.__portfolioSplits;
      let rates     = window.__portfolioRates;
      if (!holdings?.length && !bonds?.length) {
        try {
          const raw = localStorage.getItem('portfolio');
          if (raw) {
            const p = JSON.parse(raw);
            holdings  = p.holdings  || [];
            bonds     = Array.isArray(p.bonds) ? p.bonds : [];
            purchases = p.purchases || [];
            sales     = p.sales     || [];
            splits    = p.splits    || [];
            // No invented rates. An empty object means currentFX falls through to the
            // real monthly series, and if that has nothing either it says so.
            rates     = p.rates     || {};
          }
        } catch(e) {}
      }
      holdings  = holdings  || [];
      bonds     = (bonds || []).filter(b => Number(b.units) > 0);
      purchases = purchases || [];
      sales     = sales     || [];
      splits    = splits    || [];
      rates     = rates     || {};

      // A split restates older lots in today's units (shared/splits.js). Without it a
      // reverse split leaves three old units priced at today's price — triple the gain.
      if (splits.length > 0) {
        if (!window.FTSplits) throw new Error('shared/splits.js did not load; lots cannot be split-adjusted');
        purchases = window.FTSplits.adjustTrades(purchases, splits);
        sales     = window.FTSplits.adjustTrades(sales, splits);
      }

      const stockOnly = trades => trades.filter(t => t.assetType !== 'bonds');
      const priced = [
        ...holdings.map(h => [h, getRemainingLots(stockOnly(purchases), stockOnly(sales), h.symbol)]),
        ...bonds.map(b => [bondAsHolding(b), bondLots(b, purchases, sales)]),
      ]
        .map(([h, lots]) => {
          const { flatGain, realGain, soldLots, costMissing, lotsFromHistory, adjustmentType, cpiMissing, fxMissing, fxLate, fxSources } =
            calcSimulatedTax(h, lots, cpiMap, fxMap, rates);
          const own = currentFX(h.currency, rates, fxMap);
          const totalValueILS = own.rate === null ? 0
            : Number(h.currentPrice || 0) * Number(h.shares || 0) * own.rate;
          const missing = [...new Set([...(fxMissing || []), ...(own.rate === null ? [h.currency] : [])])];
          const sources = [...(fxSources || []), ...(own.source && own.source !== 'ils' ? [[h.currency, own.source]] : [])];
          return { key: (h.isBond ? 'bond:' : '') + h.symbol, isBond: !!h.isBond, symbol: h.symbol, soldLots, costMissing, price: Number(h.currentPrice || 0), shares: Number(h.shares || 0), isCPIIndexed: !!h.isCPIIndexed, currency: h.currency,
            adjustmentType: adjustmentType || 'none',
            flatGain, realGain, cpiMissing, fxLate, totalValueILS: Math.round(totalValueILS), lotsFromHistory,
            fxMissing: missing, fxSources: sources };
        });

      // Collected before the filters, because a holding dropped for want of a rate is
      // exactly the one the screen must not stay quiet about.
      const fxMissing = [...new Set(priced.flatMap(r => r.fxMissing))];
      const fxStale = [...new Map(priced.flatMap(r => r.fxSources).filter(([, src]) => src !== 'live')).entries()]
        .map(([currency, asOf]) => ({ currency, asOf }));

      const rows = priced
        .filter(r => r.fxMissing.length === 0)
        .filter(r => Math.round(r.flatGain) !== 0 || Math.round(r.realGain) !== 0);

      const latest = getLatestCPI(cpiMap);
      const fxKeys = [...fxMap.keys()].sort();
      const latestFXKey = fxKeys[fxKeys.length - 1] || '';
      setCpiSim({
        rows,
        totals: totalSimulatedTax(rows),
        latestCPIDate: latest?.key || '',
        latestFXDate:  latestFXKey,
        fxMissing,
        fxStale,
        fxLate: [...new Set(rows.flatMap(r => r.fxLate))],
        cpiMissing: rows.filter(r => r.cpiMissing).map(r => r.symbol),
        dataSource
      });
    } catch(e) {
      setCpiError(e.message || 'שגיאה לא ידועה');
    } finally {
      setCpiLoading(false);
    }
  }, []);

  // Sync payslips from Firebase when data loads after component mount
  useEffect(() => {
    const handler = () => {
      const loaded = window.__payslipData?.payslips || [];
      if (loaded.length > 0) setPayslips([...loaded]);
    };
    if (window.__payslipData?.loaded) handler();
    document.addEventListener('payslipDataLoaded', handler);
    return () => document.removeEventListener('payslipDataLoaded', handler);
  }, []);

  // Auto-save settings on change (debounced)
  const saveTimerRef = React.useRef(null);
  useEffect(() => {
    if (!window.__saveTaxSettings) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      window.__saveTaxSettings({ fM, mM, children, nextId, stl, cg, fRatio, mRatio, bizByYear });
    }, 1500);
    return () => { if (saveTimerRef.current) clearTimeout(saveTimerRef.current); };
  }, [fM, mM, children, nextId, stl, cg, fRatio, mRatio, bizByYear]);

  // Auto-select best year on load
  useEffect(() => {
    if (taxData.loaded && taxData.availableYears.length > 0 && !selectedYear) {
      // Prefer most recent complete year, otherwise most recent
      const complete = taxData.availableYears.find(y => taxData.years[y]?.isComplete);
      setSelectedYear(complete || taxData.availableYears[0]);
    }
  }, [taxData.loaded, taxData.availableYears]);

  // Apply year data to sliders (net from finance × ratio = estimated gross)
  const applyYearData = useCallback((year) => {
    const info = taxData.years[year];
    if (!info) return;
    const fatherGross = Math.round(info.fatherMonthly * fRatio);
    const motherGross = Math.round(info.motherMonthly * mRatio);

    // Round to nearest 250 for slider steps
    if (fatherGross > 0) setFM(Math.round(fatherGross / 250) * 250);
    if (motherGross > 0) setMM(Math.round(motherGross / 250) * 250);
    setAutoApplied(true);
  }, [taxData.years, fRatio, mRatio]);

  // Auto-apply on first year selection
  useEffect(() => {
    if (selectedYear && taxData.loaded && !autoApplied) {
      applyYearData(selectedYear);
    }
  }, [selectedYear, taxData.loaded, autoApplied]);

  const yearInfo = selectedYear ? taxData.years[selectedYear] : null;

  // --- Payslip handlers ---
  const fileInputRef = React.useRef(null);

  const handlePayslipFile = useCallback(async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const isPDF = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    const isImage = file.type.startsWith('image/') || /\.(jpg|jpeg|png|webp|heic)$/i.test(file.name);

    if (!isPDF && !isImage) {
      setPayslipStatus('יש להעלות קובץ PDF או תמונה (JPG/PNG)');
      setTimeout(() => setPayslipStatus(''), 4000);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    if (isImage) {
      // Image payslip — OCR it directly.
      try {
        const ocrText = await ocrImage(file, (i, t, s) => setPayslipStatus(s || 'סורק תמונה (OCR)... ⏳'));
        console.log('OCR text (image):', ocrText);
        const parsed = parsePayslipPDF(ocrText);            // month / gross / deductions
        const ocrNet = extractNet(ocrText, parsed.gross);   // validated net
        if (ocrNet) { parsed.net = ocrNet; }
        if (parsed.gross && parsed.net) parsed.totalDeductions = Math.round((parsed.gross - parsed.net) * 100) / 100;
        parsed.deductions = {}; // per-line breakdown from OCR isn't reliable enough to show
        if (parsed.net || parsed.gross) {
          parsed.earner = payslipEarner;
          parsed.fileName = file.name;
          parsed._netSource = 'ocr';
          setPendingPayslip(parsed);
        } else {
          setPendingPayslip({ _manualEntry: true, fileName: file.name, _parseHint: true });
        }
      } catch (err) {
        console.warn('Image OCR failed:', err);
        setPendingPayslip({ _manualEntry: true, fileName: file.name, _scanned: true });
      }
      setPayslipStatus('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    setPayslipStatus('קורא תלוש...');
    try {
      const ab = await file.arrayBuffer();
      const extracted = await extractPDFText(ab);
      console.log('PDF text (LTR):', extracted.ltrText);
      console.log('PDF text (RTL):', extracted.rtlText);

      if (!extracted.hasText) {
        // PDF is likely a scanned image — offer manual entry
        setPendingPayslip({ _manualEntry: true, fileName: file.name, _scanned: true });
        setPayslipStatus('');
        if (fileInputRef.current) fileInputRef.current.value = '';
        return;
      }

      // Try Form 106 detection first (annual tax summary)
      const form106 = parseForm106(extracted.ltrText) || parseForm106(extracted.rtlText);
      if (form106 && form106.year) {
        form106.earner = payslipEarner;
        form106.fileName = file.name;
        form106._isForm106 = true;
        setPendingPayslip(form106);
        setPayslipStatus('');
        if (fileInputRef.current) fileInputRef.current.value = '';
        return;
      }

      // Try LTR text first, then RTL
      let parsed = parsePayslipPDF(extracted.ltrText);
      if (!parsed.net && !parsed.gross) {
        parsed = parsePayslipPDF(extracted.rtlText);
      }

      // The net figure is frequently missing from the PDF text layer (Michpal &
      // co. render it in a box pdf.js can't read). When it's absent — or present
      // but implausible vs the gross — fall back to OCR'ing the rendered page.
      const netReliable = parsed.net && (!parsed.gross || (parsed.net <= parsed.gross * 1.03 && parsed.net >= parsed.gross * 0.30));
      if (!netReliable) {
        try {
          const ab2 = await file.arrayBuffer(); // pdf.js detaches the first buffer
          const ocrText = await ocrPDF(ab2, (i, t, s) => setPayslipStatus(s || `סורק תמונה (OCR)... עמוד ${i}/${t}`));
          console.log('OCR text:', ocrText);
          const ocrParsed = parsePayslipPDF(ocrText);
          if (!parsed.gross && ocrParsed.gross) parsed.gross = ocrParsed.gross;
          if (!parsed.month && ocrParsed.month) { parsed.month = ocrParsed.month; parsed.year = ocrParsed.year; }
          const ocrNet = extractNet(ocrText, parsed.gross);
          if (ocrNet) {
            parsed.net = ocrNet;
            parsed._netSource = 'ocr';
            parsed.deductions = {}; // text-layer per-line breakdown is unreliable on these
          }
        } catch (ocrErr) {
          console.warn('OCR fallback failed:', ocrErr);
        }
      }
      if (parsed.gross && parsed.net) parsed.totalDeductions = Math.round((parsed.gross - parsed.net) * 100) / 100;

      if (!parsed.net && !parsed.gross) {
        // Couldn't auto-parse — offer manual entry
        setPendingPayslip({ _manualEntry: true, fileName: file.name, _parseHint: true });
        setPayslipStatus('');
        if (fileInputRef.current) fileInputRef.current.value = '';
        return;
      }
      parsed.earner = payslipEarner;
      parsed.fileName = file.name;
      setPendingPayslip(parsed);
      setPayslipStatus('');
    } catch (err) {
      console.error('PDF error:', err);
      setPayslipStatus('שגיאה בקריאת הקובץ: ' + err.message);
      setTimeout(() => setPayslipStatus(''), 4000);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [payslipEarner]);

  // The gross slider stands for a monthly average, so after any save it has to be
  // recomputed from every payslip of that earner in that year: several employers in
  // one month sum into that month, and the average is across months — not across
  // payslips. Reading a single payslip's gross into the slider understated a month
  // that has more than one.
  const applyEarnerAverage = useCallback((earner, year) => {
    const { avg } = earnerYearIncome(window.__payslipData?.payslips || [], earner, year, currentMonthKey());
    if (avg == null) return;
    const rounded = Math.round(avg / 250) * 250;
    if (earner === 'father') setFM(rounded);
    else if (earner === 'mother') setMM(rounded);
  }, []);

  const confirmForm106Upload = useCallback(async () => {
    if (!pendingPayslip || !pendingPayslip._isForm106) return;
    const earner = pendingPayslip.earner || payslipEarner;
    if (!earner) { setPayslipStatus('יש לבחור בן זוג'); setTimeout(() => setPayslipStatus(''), 3000); return; }
    const year = pendingPayslip.year;
    const months = pendingPayslip.months || 12;
    const monthlyGross = pendingPayslip.monthlyGross;
    const monthlyNet = pendingPayslip.monthlyNet;
    if (!monthlyGross && !monthlyNet) { setPayslipStatus('לא זוהו נתוני הכנסה בטופס'); setTimeout(() => setPayslipStatus(''), 3000); return; }

    setPayslipStatus('שומר נתוני 106...');
    let savedCount = 0;
    for (let m = 1; m <= months; m++) {
      const monthKey = `${year}-${String(m).padStart(2, '0')}`;
      const payslip = {
        id: Date.now() + m,
        month: monthKey,
        gross: monthlyGross,
        net: monthlyNet,
        totalDeductions: monthlyGross && monthlyNet ? Math.round((monthlyGross - monthlyNet) * 100) / 100 : 0,
        deductions: {},
        earner,
        fileName: pendingPayslip.fileName,
        source: 'form106',
        time: new Date().toISOString()
      };
      const ok = await window.__savePayslip(payslip);
      if (ok) savedCount++;
    }
    if (savedCount > 0) {
      setPayslips([...window.__payslipData.payslips]);
      setPendingPayslip(null);
      const syncText = payslipSyncMessage(window.__payslipSyncState);
      setPayslipStatus(`${syncText || 'נשמר במכשיר'} — ${savedCount} חודשים מטופס 106`);
      applyEarnerAverage(earner, year);
      setTimeout(() => setPayslipStatus(''), 3000);
    } else {
      setPayslipStatus(saveFailedMessage());
      setTimeout(() => setPayslipStatus(''), 3000);
    }
  }, [pendingPayslip, payslipEarner, applyEarnerAverage, payslipSyncMessage]);

  // A month the earner really had no income in — not a payslip with a made-up 0.
  // The fixed source + file name make it one record per earner and month: marking
  // the same month twice replaces it (see samePayslip in shared/payslip-sync.js).
  const markNoIncome = useCallback(async (earner, monthKey) => {
    if (!earner) { setPayslipStatus('יש לבחור בן זוג'); setTimeout(() => setPayslipStatus(''), 3000); return false; }
    setPayslipStatus('שומר...');
    const ok = await window.__savePayslip({
      id: Date.now(),
      month: monthKey,
      gross: 0,
      net: 0,
      totalDeductions: 0,
      deductions: {},
      earner,
      fileName: 'ללא הכנסה',
      source: NO_INCOME_SOURCE,
      time: new Date().toISOString()
    });
    if (ok) {
      setPayslips([...window.__payslipData.payslips]);
      setPayslipStatus(`${payslipSyncMessage(window.__payslipSyncState) || 'נשמר במכשיר'} — ${monthKey} ללא הכנסה`);
      applyEarnerAverage(earner, monthKey.slice(0, 4));
    } else {
      setPayslipStatus(saveFailedMessage());
    }
    setTimeout(() => setPayslipStatus(''), 3000);
    return ok;
  }, [applyEarnerAverage, payslipSyncMessage]);

  const confirmPayslipUpload = useCallback(async () => {
    if (!pendingPayslip) return;
    if (pendingPayslip._noIncome) {
      if (!pendingPayslip.month || !pendingPayslip.year) { setPayslipStatus('יש לבחור חודש'); setTimeout(() => setPayslipStatus(''), 3000); return; }
      const ok = await markNoIncome(pendingPayslip.earner || payslipEarner, `${pendingPayslip.year}-${pendingPayslip.month}`);
      if (ok) setPendingPayslip(null);
      return;
    }
    if (!pendingPayslip.gross && !pendingPayslip.net) { setPayslipStatus('יש להזין ברוטו או נטו'); return; }
    const monthKey = pendingPayslip.month && pendingPayslip.year
      ? `${pendingPayslip.year}-${pendingPayslip.month}`
      : null;
    if (!monthKey) { setPayslipStatus('יש לבחור חודש'); setTimeout(() => setPayslipStatus(''), 3000); return; }

    // Compute totalDeductions for manual entries
    const gross = pendingPayslip.gross || 0;
    const net = pendingPayslip.net || 0;
    const totalDed = gross && net ? Math.round((gross - net) * 100) / 100 : (pendingPayslip.totalDeductions || 0);

    const payslip = {
      id: Date.now(),
      month: monthKey,
      gross: pendingPayslip.gross,
      net: pendingPayslip.net,
      totalDeductions: totalDed,
      deductions: pendingPayslip.deductions || {},
      earner: pendingPayslip.earner || payslipEarner || '',
      fileName: pendingPayslip.fileName,
      // A hand-typed entry has no file behind it, so it must not replace an existing
      // payslip for the same month — see the identity rule in __savePayslip.
      ...(pendingPayslip._typedByHand ? { source: 'manual' } : {}),
      time: new Date().toISOString()
    };

    setPayslipStatus('שומר...');
    const ok = await window.__savePayslip(payslip);
    if (ok) {
      const saved = window.__payslipData.payslips;
      const sameMonth = saved.filter(p => p.month === payslip.month && p.earner === payslip.earner);
      setPayslips([...saved]);
      setPendingPayslip(null);
      const syncText = payslipSyncMessage(window.__payslipSyncState) || 'נשמר במכשיר';
      setPayslipStatus(sameMonth.length > 1 ? `${syncText} — ${sameMonth.length} תלושים לחודש ${monthKey}` : syncText);
      if (payslip.gross && payslip.earner) applyEarnerAverage(payslip.earner, monthKey.slice(0, 4));
      setTimeout(() => setPayslipStatus(''), 2500);
    } else {
      setPayslipStatus(saveFailedMessage());
      setTimeout(() => setPayslipStatus(''), 3000);
    }
  }, [pendingPayslip, payslipEarner, applyEarnerAverage, payslipSyncMessage, markNoIncome]);

  const handleDeletePayslip = useCallback(async (id) => {
    if (!confirm('למחוק את התלוש?')) return;
    const ok = await window.__deletePayslip(id);
    if (ok) setPayslips([...window.__payslipData.payslips]);
  }, []);

  // Compute average gross from payslips per earner for the selected year
  // Groups by month first (sums multiple employers per month), then averages across months
  const payslipAverages = useMemo(() => {
    const yearPayslips = payslips.filter(p => p.month && p.month.startsWith(selectedYear + '-'));

    const today = currentMonthKey();
    const f = earnerYearIncome(yearPayslips, 'father', selectedYear, today);
    const m = earnerYearIncome(yearPayslips, 'mother', selectedYear, today);
    return {
      fatherAvg: f.avg, motherAvg: m.avg,
      fatherCount: f.count, motherCount: m.count,
      fatherMonths: f.months, motherMonths: m.months,
      fatherNoIncome: f.noIncome.length, motherNoIncome: m.noIncome.length,
      fatherMissing: f.avg == null ? [] : f.missingPast,
      motherMissing: m.avg == null ? [] : m.missingPast,
    };
  }, [payslips, selectedYear]);

  const addChild = () => {
    setChildren(prev => [...prev, { id: nextId, age: 0 }]);
    setNextId(prev => prev + 1);
  };
  const removeChild = (id) => setChildren(prev => prev.filter(c => c.id !== id));
  const updateChildAge = (id, age) => setChildren(prev => prev.map(c => c.id === id ? { ...c, age } : c));

  // Tax law follows the selected income year (defaults to the current year).
  const taxParams = useMemo(() => getTaxParams(selectedYear), [selectedYear]);

  const r = useMemo(() => {
    const ages = children.map(c => c.age);
    const nK = ages.length, nT = ages.filter(a => a >= 0 && a < 3).length;

    const calc = (monthly, isMother, business = null) => {
      const salary = monthly * 12;
      const profit = business ? bizProfit(business) : 0;
      const se = profit > 0 ? bizNI(business, salary, taxParams.year) : { total: 0, deduction: 0 };
      // Taxable earned income. A business loss of this year is set against the salary (s.28).
      const annual = Math.max(0, Math.round(salary + profit - se.deduction));
      const baseP = isMother ? 2.75 : 2.25;
      const childP = ages.reduce((s, a) => s + childCreditPoints(a, taxParams.year)[isMother ? 'mother' : 'father'], 0);
      const totalP = baseP + childP;
      // הפרדה לפי החוק:
      // • נק' תושב/אישה (בסיס) — מקזזות כל הכנסה חייבת, כולל מס רווחי הון (סע' 34, 36א)
      // • נק' ילדים (סע' 40) + זיכוי יישוב מזכה (סע' 11) — מקזזות רק מס על הכנסה מיגיעה אישית
      const baseCr = Math.round(baseP * taxParams.creditPoint);      // CG-eligible
      const childCr = Math.round(childP * taxParams.creditPoint);    // work-only
      const sCredit = stl ? Math.round(Math.min(annual, SETTLEMENT_CEILING) * SETTLEMENT_RATE) : 0; // work-only
      const workOnlyCr = childCr + sCredit;
      const pVal = baseCr + childCr;        // נשמר לתאימות תצוגה
      const totalCr = pVal + sCredit;       // נשמר לתאימות תצוגה
      const tax = calcTax(annual, taxParams.brackets);
      // קיזוז אופטימלי: קודם מנצלים את זיכויי יגיעה-אישית-בלבד מול מס העבודה
      // (אין להם שימוש אחר), ואז זיכויי הבסיס מכסים את היתרה. הנותר זמין לרווחי הון.
      const workTaxAfterWorkOnly = Math.max(0, tax - workOnlyCr);
      const workOnlyLost = Math.max(0, workOnlyCr - tax);  // נקודות ילדים/יישוב שמתאדות
      const unused = Math.max(0, baseCr - workTaxAfterWorkOnly);  // זמין לקיזוז מס רווח הון
      const earnedMonthly = Math.max(0, monthly + profit / 12); // the grant looks at salary and business together
      const wg = calcGrant(earnedMonthly, nK);
      const tg = calcToddler(earnedMonthly, nT, nK);
      const taxDue = Math.max(0, tax - totalCr);
      // What the business itself adds: this calculation against the same one without it.
      const biz = profit ? { profit, ni: se.total, extraTax: taxDue - calc(monthly, isMother).taxDue } : null;
      return { taxDue, biz, earnedMonthly, annual, baseP, childP, totalP, baseCr, childCr, sCredit, workOnlyCr, workOnlyLost, pVal, totalCr, tax, unused, wg, tg };
    };

    const f = calc(fM, false, biz.father), m = calc(mM, true, biz.mother);
    const gains = householdGains(f, m, cg);
    const hGrant = f.wg.grant + m.wg.grant + f.tg + m.tg;

    return { f, m, gains, hGrant, nK, nT, ages };
  }, [fM, mM, biz, children, stl, cg, taxParams]);

  const fm = n => n.toLocaleString("he-IL");
  const gainsOwnerLabel = r.gains.owner === 'mother' ? 'האם' : 'האב';
  const gainsOtherLabel = r.gains.owner === 'mother' ? 'האב' : 'האם';
  // Isolated left-to-right, so a minus or plus stays in front of its number.
  const shekels = (n, signed) => {
    const v = Math.round(n) || 0;
    return <bdi dir="ltr">{(v < 0 ? '-' : signed && v > 0 ? '+' : '') + Math.abs(v).toLocaleString('en-US')} ₪</bdi>;
  };
  const savingColor = n => Math.round(n) > 0 ? "#5ab85a" : Math.round(n) < 0 ? "#e07070" : "hsl(215, 12%, 52%)";

  return (
    <div className="tax-os" data-tax-workspace={workspace} style={{ minHeight: "100vh", color: "hsl(210, 20%, 92%)", padding: 0 }}>
      <header className="tax-hero" style={{ background: "var(--bg-surface, hsl(220, 18%, 10%))", borderBottom: "1px solid var(--border, rgba(255,255,255,0.1))", padding: "24px 20px 20px", textAlign: "center" }}>
        <div className="tax-hero__signal" aria-hidden="true"><i></i><i></i><i></i><b>25%</b></div>
        <div className="tax-hero__eyebrow" style={{ fontSize: 12, color: "hsl(142, 60%, 50%)", letterSpacing: 3, marginBottom: 4, fontWeight: 600 }}>TAX OPTIMIZATION / LIVE MODEL</div>
        <h1 style={{ fontSize: 22, fontWeight: 800, margin: "0 0 6px", color: "var(--text-primary, hsl(210, 20%, 92%))" }}>
          מעבדת המס של משק הבית
        </h1>
        <p style={{ fontSize: 12, color: "hsl(215, 12%, 52%)", margin: 0 }}>נקודות זיכוי, מענקי עבודה ורווחי הון מתחברים לתוכנית פעולה אחת — לשני בני הזוג.</p>
        <span className="tax-hero__code">MODULE 03 / TAX LAB</span>
      </header>

      <nav className="tax-workspace-tabs" aria-label="אזורי מחשבון המס">
        {[
          ['household', '01', 'משק הבית', 'הכנסות, תלושים וילדים'],
          ['credits', '02', 'מס וזיכויים', 'מדרגות, נקודות ומענקים'],
          ['capital', '03', 'רווחי הון', 'מימוש, קיזוז ומדד'],
          ['plan', '04', 'פירוט ותוכנית', 'טבלאות וצעדים לביצוע']
        ].map(([id, n, title, sub]) => (
          <button key={id} className={workspace === id ? 'is-active' : ''} aria-current={workspace === id ? 'page' : undefined} onClick={() => setWorkspace(id)}>
            <span>{n}</span><strong>{title}</strong><small>{sub}</small>
          </button>
        ))}
      </nav>

      <section className="tax-kpi-strip" aria-label="תמונת מצב שנתית">
        <article><span>הכנסה שנתית</span><strong>{fm((fM + mM) * 12 + bizProfit(biz.father) + bizProfit(biz.mother))} ₪</strong><small>{r.f.biz || r.m.biz ? "שכר ורווח מעסק, שני בני הזוג" : "שני בני הזוג"}</small></article>
        <article><span>זיכוי זמין</span><strong>{fm(r.gains.unused)} ₪</strong><small>לקיזוז רווחי הון</small></article>
        <article><span>מענקים משוערים</span><strong>{fm(r.hGrant)} ₪</strong><small>לשנה</small></article>
        <article><span>מימוש אופטימלי</span><strong>{fm(r.gains.optimal)} ₪</strong><small>לניצול מלוא הזיכוי</small></article>
      </section>

      {/* Tax-params staleness reminder — no official feed exists, so brackets are added manually */}
      {TAX_PARAMS_STALE && (
        <div className="tax-system-alert tax-system-alert--danger" style={{ margin: "12px 14px", padding: "12px 16px", background: "rgba(224,112,112,0.1)", border: "1px solid rgba(224,112,112,0.3)", borderRadius: 12, fontSize: 12, color: "#e07070", lineHeight: 1.5 }}>
          <span style={{ fontSize: 16 }}>⚠️</span> מדרגות המס בטבלה מעודכנות עד שנת {LATEST_TAX_YEAR}. חישובים לשנת {CURRENT_YEAR} משתמשים בנתוני {LATEST_TAX_YEAR} — כדאי לעדכן את <code>TAX_PARAMS</code> מול רשות המסים.
        </div>
      )}

      {/* Data Integration Banner */}
      {taxData.loaded && taxData.availableYears.length > 0 && (
        <div className="tax-system-alert tax-system-alert--data" style={{ margin: "12px 14px", padding: "14px 16px", background: "rgba(77,171,247,0.08)", border: "1px solid rgba(77,171,247,0.25)", borderRadius: 12 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 16 }}>📊</span>
              <span style={{ fontSize: 13, fontWeight: 600, color: "#7ab8e0" }}>נתונים מהמערכת הפיננסית</span>
            </div>
            <div className="year-selector" style={{ display: "inline-flex", alignItems: "center", gap: 8, background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 10, padding: "4px 10px" }}>
              <label style={{ fontSize: 11, color: "hsl(215, 12%, 52%)" }}>שנה:</label>
              <select value={selectedYear} onChange={e => { setSelectedYear(e.target.value); setAutoApplied(false); }}
                style={{ background: "rgba(0,0,0,0.3)", border: "1px solid rgba(255,255,255,0.15)", color: "hsl(210, 20%, 92%)", borderRadius: 6, padding: "4px 8px", fontSize: 13, fontFamily: "inherit", cursor: "pointer" }}>
                {taxData.availableYears.map(y => (
                  <option key={y} value={y} style={{ background: "hsl(220, 18%, 10%)" }}>
                    {y} {taxData.years[y]?.isComplete ? "(12 חודשים)" : `(${taxData.years[y]?.monthCount} חודשים)`}
                  </option>
                ))}
              </select>
              <button onClick={() => applyYearData(selectedYear)} style={{
                padding: "4px 10px", borderRadius: 6, cursor: "pointer", fontSize: 11, fontWeight: 600,
                border: "1px solid rgba(76,175,80,0.4)", background: "rgba(76,175,80,0.15)", color: "hsl(142, 60%, 50%)", fontFamily: "inherit"
              }}>החל</button>
            </div>
          </div>

          {yearInfo && (
            <div style={{ marginTop: 10, display: "flex", flexWrap: "wrap", gap: 8, fontSize: 11 }}>
              {yearInfo.fatherMonthly > 0 && (
                <span style={{ background: "rgba(122,184,224,0.1)", border: "1px solid rgba(122,184,224,0.25)", padding: "3px 10px", borderRadius: 6, color: "#7ab8e0" }}>
                  👨 אב: {fm(yearInfo.fatherMonthly)} נטו
                  {fRatio > 1.0 && <span style={{ color: "#5ab85a" }}> → {fm(Math.round(yearInfo.fatherMonthly * fRatio))} ברוטו</span>}
                  {fRatio === 1.0 && " ₪/חודש"}
                </span>
              )}
              {yearInfo.motherMonthly > 0 && (
                <span style={{ background: "rgba(216,152,200,0.1)", border: "1px solid rgba(216,152,200,0.25)", padding: "3px 10px", borderRadius: 6, color: "#d898c8" }}>
                  👩 אם: {fm(yearInfo.motherMonthly)} נטו
                  {mRatio > 1.0 && <span style={{ color: "#5ab85a" }}> → {fm(Math.round(yearInfo.motherMonthly * mRatio))} ברוטו</span>}
                  {mRatio === 1.0 && " ₪/חודש"}
                </span>
              )}
              {yearInfo.untaggedMonthly > 0 && (
                <span style={{ background: "rgba(76,175,80,0.1)", border: "1px solid rgba(76,175,80,0.25)", padding: "3px 10px", borderRadius: 6, color: "hsl(142, 60%, 50%)" }}>
                  ⚠️ לא משויך: {fm(yearInfo.untaggedMonthly)} ₪/חודש
                </span>
              )}
              {!yearInfo.isComplete && (
                <span style={{ background: "rgba(224,112,112,0.1)", border: "1px solid rgba(224,112,112,0.25)", padding: "3px 10px", borderRadius: 6, color: "#e07070" }}>
                  חלקי — {yearInfo.monthCount}/12 חודשים (ממוצע מותאם)
                </span>
              )}
            </div>
          )}

          {yearInfo && yearInfo.untaggedMonthly > 0 && (
            <div style={{ marginTop: 8, fontSize: 11, color: "hsl(142, 60%, 50%)", lineHeight: 1.5 }}>
              💡 יש הכנסות שלא שויכו לאב/אם. <a href="finance.html" style={{ color: "hsl(142, 60%, 50%)", textDecoration: "underline" }}>שייך אותן במערכת הפיננסית</a> לחישוב מדויק יותר.
            </div>
          )}
          <div style={{ marginTop: 8, fontSize: 10, color: "#6a6a8a", lineHeight: 1.5 }}>
            📅 היסט חודש: המשכורת במעקב (15-15) מוסטת חודש אחורה לשנת מס (למשל: "ינואר" במעקב = דצמבר לצורך מס)
          </div>
        </div>
      )}

      {taxData.loaded && taxData.availableYears.length === 0 && (
        <div className="tax-system-alert tax-system-alert--empty" style={{ margin: "12px 14px", padding: "14px 16px", background: "rgba(76,175,80,0.08)", border: "1px solid rgba(76,175,80,0.25)", borderRadius: 12, fontSize: 12, color: "hsl(142, 60%, 50%)" }}>
          <span style={{ fontSize: 16 }}>💡</span> אין נתוני הכנסה במערכת. <a href="finance.html" style={{ color: "hsl(142, 60%, 50%)", textDecoration: "underline" }}>הוסף הכנסות</a> כדי למלא את הסליידרים אוטומטית.
        </div>
      )}

      <div className="tax-system-alert tax-system-alert--insight tax-view tax-view--capital" style={{ margin: "16px 14px", padding: "14px 16px", background: "rgba(30,120,30,0.1)", border: "1px solid rgba(30,120,30,0.35)", borderRadius: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          <span style={{ fontSize: 20 }}>✅</span>
          <span style={{ fontSize: 14, fontWeight: 700, color: "#5ab85a" }}>אין קונפליקט — רווחי הון לא פוגעים במענק</span>
        </div>
        <p style={{ fontSize: 12, lineHeight: 1.7, margin: 0, color: "#a8cca8" }}>
          החוק מגדיר "הכנסה חייבת" <strong>למעט רווח הון</strong>. מימוש רווחי הון לא משנה את ההכנסה לצורך זכאות למענק עבודה.
        </p>
      </div>

      <main className="tax-workspace" style={{ padding: "0 14px 32px", maxWidth: 720, margin: "0 auto" }}>
        {/* INPUTS */}
        <section className="tax-panel tax-view tax-view--household tax-household" style={{ background: "rgba(255,255,255,0.035)", borderRadius: 14, border: "1px solid rgba(255,255,255,0.07)", padding: "18px", marginBottom: 16 }}>
          <h2 className="tax-panel__title" style={{ fontSize: 15, fontWeight: 700, color: "hsl(142, 60%, 50%)", margin: "0 0 14px" }}>⚙️ נתוני משק הבית</h2>
          <div className="tax-person-grid" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div>
              <Sl label="הכנסת האב (חודשי ברוטו)" value={fM} onChange={v => { setFM(v); }} min={0} max={15000} step={250} suf="₪" tip="הכנסת עבודה ברוטו בלבד" />
              {payslipAverages.fatherAvg && fM !== Math.round(payslipAverages.fatherAvg / 250) * 250 && (
                <div style={{ display: "flex", alignItems: "center", gap: 4, marginTop: 2 }}>
                  <span style={{ fontSize: 10, color: "#c0a0d8" }}>תלושים: ₪{payslipAverages.fatherAvg.toLocaleString()}</span>
                  <button onClick={() => setFM(Math.round(payslipAverages.fatherAvg / 250) * 250)} style={{
                    padding: "1px 8px", borderRadius: 4, cursor: "pointer", fontSize: 10, fontWeight: 600,
                    border: "1px solid rgba(140,80,200,0.4)", background: "rgba(140,80,200,0.12)", color: "#c0a0d8"
                  }}>החזר לתלושים</button>
                </div>
              )}
            </div>
            <div>
              <Sl label="הכנסת האם (חודשי ברוטו)" value={mM} onChange={v => { setMM(v); }} min={0} max={15000} step={250} suf="₪" />
              {payslipAverages.motherAvg && mM !== Math.round(payslipAverages.motherAvg / 250) * 250 && (
                <div style={{ display: "flex", alignItems: "center", gap: 4, marginTop: 2 }}>
                  <span style={{ fontSize: 10, color: "#c0a0d8" }}>תלושים: ₪{payslipAverages.motherAvg.toLocaleString()}</span>
                  <button onClick={() => setMM(Math.round(payslipAverages.motherAvg / 250) * 250)} style={{
                    padding: "1px 8px", borderRadius: 4, cursor: "pointer", fontSize: 10, fontWeight: 600,
                    border: "1px solid rgba(140,80,200,0.4)", background: "rgba(140,80,200,0.12)", color: "#c0a0d8"
                  }}>החזר לתלושים</button>
                </div>
              )}
            </div>
          </div>

          {/* Self-employed income */}
          <div className="tax-subpanel tax-self-employed" style={{ marginTop: 10, padding: "12px 14px", background: "rgba(140,80,200,0.08)", borderRadius: 10, border: "1px solid rgba(140,80,200,0.2)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 10 }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: "#c0a0d8" }}>הכנסה כעצמאי/ת בשנת {bizYear}</span>
              <InfoTip text="סכומים לשנה שלמה, בלי מע״מ. ההכנסות נשמרות בנפרד לכל שנה, לפי השנה שנבחרה למעלה. הרווח מתווסף לשכר, ומחושבים עליו מס הכנסה, ביטוח לאומי וביטוח בריאות." />
            </div>
            <div className="tax-person-grid" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              {[['father', '👨 אב', r.f], ['mother', '👩 אם', r.m]].map(([who, lbl, d]) => (
                <div key={who}>
                  <Tog label={`${lbl} עצמאי/ת`} active={biz[who].on} onClick={() => updateBiz(who, { on: !biz[who].on })} />
                  {biz[who].on && (
                    <div style={{ marginTop: 10 }}>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
                        <Tog label="עוסק זעיר" active={biz[who].micro} onClick={() => updateBiz(who, { micro: !biz[who].micro })} />
                        <Tog label="לא עונה להגדרת עצמאי" active={biz[who].notSE} onClick={() => updateBiz(who, { notSE: !biz[who].notSE })} />
                      </div>
                      {[['revenue', 'הכנסות לשנה'], ...(isMicro(biz[who]) ? [] : [['expenses', 'הוצאות מוכרות לשנה']])].map(([field, name]) => (
                        <label key={field} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12, color: "hsl(215, 12%, 52%)", marginBottom: 6 }}>
                          {name}
                          <input type="number" dir="ltr" inputMode="numeric" min="0" step="1000" placeholder="0" value={biz[who][field] || ''}
                            onChange={e => updateBiz(who, { [field]: Math.max(0, Number(e.target.value) || 0) })}
                            style={{ width: 110, background: "rgba(0,0,0,0.3)", border: "1px solid rgba(255,255,255,0.15)", color: "hsl(210, 20%, 92%)", borderRadius: 6, padding: "5px 8px", fontSize: 13, fontFamily: "inherit" }} />
                        </label>
                      ))}
                      {biz[who].micro && (
                        <div style={{ fontSize: 11, color: "hsl(215, 12%, 52%)", lineHeight: 1.6 }}>
                          {!isMicro(biz[who])
                            ? `ההכנסות מעל התקרה לעוסק זעיר, ${fm(MICRO_CEILING)} ₪ לשנה, ולכן הניכוי הקבוע לא חל ויש להזין הוצאות.`
                            : "ההוצאות מחושבות כ-30% מההכנסות, במקום הוצאות בפועל."}
                        </div>
                      )}
                      {biz[who].notSE && (
                        <div style={{ fontSize: 11, color: "hsl(215, 12%, 52%)", lineHeight: 1.6 }}>
                          {bizProfit(biz[who]) >= SE_BY_INCOME * 12
                            ? `ברווח של ${fm(SE_BY_INCOME)} ₪ לחודש ומעלה עונים להגדרת עצמאי, ולכן חושבו דמי ביטוח רגילים.`
                            : `רווח עד ${fm(NOT_SE.exempt * 12)} ₪ לשנה פטור מדמי ביטוח. רק מה שמעליו מחויב.`}
                        </div>
                      )}
                      {d.biz && (
                        <div style={{ marginTop: 10 }}>
                          <R label={d.biz.profit < 0 ? "הפסד" : isMicro(biz[who]) ? "רווח לצורך מס" : "רווח לפני מס"} color="var(--product-text)" amount={shekels(d.biz.profit)} />
                          <R label="ביטוח לאומי ובריאות לשנה" color="var(--product-text)" amount={shekels(-d.biz.ni)} />
                          <R label={d.biz.extraTax < 0 ? "חיסכון במס הכנסה" : "תוספת מס הכנסה"} color="var(--product-text)" amount={shekels(-d.biz.extraTax)} />
                          <R label={isMicro(biz[who]) ? "נשאר אחרי מס, לפני הוצאות בפועל" : "נשאר אחרי מס"} color="var(--product-text)" amount={shekels(bizCash(biz[who]) - d.biz.ni - d.biz.extraTax)} bold />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
            {!biz.father.on && !biz.mother.on && bizYears(bizByYear).length > 0 && (
              <div style={{ fontSize: 11, color: "hsl(215, 12%, 52%)", marginTop: 10, lineHeight: 1.6 }}>
                לא הוזנו הכנסות מעסק לשנת {bizYear}. יש נתונים שמורים לשנת {bizYears(bizByYear).join(', ')}.
              </div>
            )}
            {(biz.father.on || biz.mother.on) && (
              <div style={{ fontSize: 11, color: "hsl(215, 12%, 52%)", marginTop: 10, lineHeight: 1.6 }}>
                אם ההכנסה מהעסק כבר נכללת בסכום החודשי למעלה, הורידו אותה משם כדי שלא תיספר פעמיים.
                לא נכללו כאן הפקדות לפנסיה ולקרן השתלמות, ודמי הביטוח המינימליים כשההכנסה נמוכה מאוד.
                {' '}דמי הביטוח הם החיוב הסופי לפי הרווח בפועל. במהלך השנה משלמים מקדמות, וההפרש מוחזר או מושלם אחרי השומה.
                {taxParams.year > SE_NI_LAST_YEAR && ` שיעורי הביטוח הלאומי הם של ${SE_NI_LAST_YEAR}.`}
                {taxParams.year < 2026 && (biz.father.micro || biz.mother.micro || biz.father.notSE || biz.mother.notSE) && " הסכומים לעוסק זעיר ולמי שלא עונה להגדרה הם של 2026."}
              </div>
            )}
          </div>

          {/* Payslip Upload */}
          <div className="tax-subpanel tax-payslip-uploader" style={{ marginTop: 10, padding: "12px 14px", background: "rgba(140,80,200,0.08)", borderRadius: 10, border: "1px solid rgba(140,80,200,0.2)" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span style={{ fontSize: 14 }}>📄</span>
                <span style={{ fontSize: 12, fontWeight: 600, color: "#c0a0d8" }}>העלאת תלוש משכורת</span>
                <InfoTip text={"העלה תלוש משכורת (PDF או תמונה).\nהמערכת תנסה לחלץ אוטומטית: ברוטו, נטו, ניכויים וחודש.\nאם לא מצליחה — ניתן להזין ידנית.\nהברוטו יעדכן את הסליידר אוטומטית."} />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <select value={payslipEarner} onChange={e => setPayslipEarner(e.target.value)}
                  style={{ background: "rgba(0,0,0,0.3)", border: "1px solid rgba(255,255,255,0.15)", color: "hsl(210, 20%, 92%)", borderRadius: 6, padding: "4px 8px", fontSize: 11, fontFamily: "inherit" }}>
                  <option value="">בעל/ת הכנסה</option>
                  <option value="father">אב</option>
                  <option value="mother">אם</option>
                </select>
                <label style={{
                  padding: "5px 14px", borderRadius: 8, cursor: "pointer", fontSize: 11, fontWeight: 600,
                  border: "1px solid rgba(140,80,200,0.4)", background: "rgba(140,80,200,0.2)", color: "#c0a0d8"
                }}>
                  העלה קובץ
                  <input ref={fileInputRef} type="file" accept=".pdf,.jpg,.jpeg,.png,.webp,.heic" onChange={handlePayslipFile} style={{ display: "none" }} />
                </label>
                <button onClick={() => setPendingPayslip({ _manualEntry: true, _typedByHand: true, fileName: 'הזנה ידנית', deductions: {} })} style={{
                  padding: "5px 10px", borderRadius: 8, cursor: "pointer", fontSize: 11, fontWeight: 600,
                  border: "1px solid rgba(255,255,255,0.12)", background: "rgba(255,255,255,0.05)", color: "hsl(215, 12%, 52%)"
                }}>הזנה ידנית</button>
                <button onClick={() => setPendingPayslip({ _manualEntry: true, _noIncome: true, fileName: 'ללא הכנסה', deductions: {} })}
                  title="חודש שבו לא הייתה הכנסה — למשל חופשת לידה שדמי הלידה עליה שולמו בחודש אחר"
                  style={{
                  padding: "5px 10px", borderRadius: 8, cursor: "pointer", fontSize: 11, fontWeight: 600,
                  border: "1px solid rgba(255,255,255,0.12)", background: "rgba(255,255,255,0.05)", color: "hsl(215, 12%, 52%)"
                }}>חודש ללא הכנסה</button>
              </div>
            </div>

            {payslipStatus && (
              <div style={{ fontSize: 11, color: "#c0a0d8", marginBottom: 8 }}>{payslipStatus}</div>
            )}

            {/* Preview — auto-parsed or manual entry */}
            {pendingPayslip && (
              <div style={{ background: pendingPayslip._isForm106 ? "rgba(76,175,80,0.08)" : "rgba(77,171,247,0.08)", border: `1px solid ${pendingPayslip._isForm106 ? "rgba(76,175,80,0.25)" : "rgba(77,171,247,0.2)"}`, borderRadius: 8, padding: "10px 12px", marginBottom: 8 }}>
                {pendingPayslip._isForm106 ? (
                  <>
                    <div style={{ fontSize: 12, fontWeight: 700, color: "hsl(142, 60%, 50%)", marginBottom: 8, display: "flex", alignItems: "center", gap: 6 }}>
                      <span>טופס 106 זוהה — סיכום שנתי</span>
                      <input type="number" min="2020" max="2030" value={pendingPayslip.year || ''}
                        onChange={e => setPendingPayslip(p => ({...p, year: e.target.value || null}))}
                        style={{ width: 60, background: "rgba(0,0,0,0.3)", border: "1px solid rgba(76,175,80,0.4)", color: "hsl(142, 60%, 50%)", borderRadius: 4, padding: "2px 4px", fontSize: 12, fontWeight: 700, fontFamily: "inherit", textAlign: "center" }}
                      />
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, fontSize: 11 }}>
                      <div style={{ background: "rgba(0,0,0,0.15)", borderRadius: 6, padding: "8px 10px" }}>
                        <div style={{ color: "hsl(215, 12%, 52%)", marginBottom: 4 }}>נתונים שנתיים</div>
                        {pendingPayslip.annualGross && <div><span style={{ color: "hsl(215, 12%, 52%)" }}>ברוטו שנתי: </span><strong style={{ color: "#5ab85a" }}>₪{pendingPayslip.annualGross.toLocaleString()}</strong></div>}
                        {pendingPayslip.annualNet && <div><span style={{ color: "hsl(215, 12%, 52%)" }}>נטו שנתי: </span><strong style={{ color: "#5ab85a" }}>₪{pendingPayslip.annualNet.toLocaleString()}</strong></div>}
                        <div style={{ color: "hsl(215, 12%, 52%)", marginTop: 2 }}>חודשי עבודה: {pendingPayslip.months}</div>
                      </div>
                      <div style={{ background: "rgba(0,0,0,0.15)", borderRadius: 6, padding: "8px 10px" }}>
                        <div style={{ color: "hsl(215, 12%, 52%)", marginBottom: 4 }}>ממוצע חודשי (חישוב)</div>
                        {pendingPayslip.monthlyGross && <div><span style={{ color: "hsl(215, 12%, 52%)" }}>ברוטו: </span><strong style={{ color: "hsl(142, 60%, 50%)" }}>₪{pendingPayslip.monthlyGross.toLocaleString()}</strong></div>}
                        {pendingPayslip.monthlyNet && <div><span style={{ color: "hsl(215, 12%, 52%)" }}>נטו: </span><strong style={{ color: "hsl(142, 60%, 50%)" }}>₪{pendingPayslip.monthlyNet.toLocaleString()}</strong></div>}
                      </div>
                    </div>
                    {!pendingPayslip.earner && !payslipEarner && (
                      <div style={{ color: "#e07070", fontSize: 10, marginTop: 6 }}>יש לבחור בן זוג (אב/אם) למעלה לפני האישור</div>
                    )}
                    <div style={{ fontSize: 10, color: "hsl(215, 12%, 52%)", marginTop: 6 }}>
                      ייווצרו {pendingPayslip.months} רשומות חודשיות עבור שנת {pendingPayslip.year}
                    </div>
                    <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                      <button onClick={confirmForm106Upload}
                        disabled={!pendingPayslip.earner && !payslipEarner}
                        style={{
                          padding: "5px 16px", borderRadius: 6, cursor: (!pendingPayslip.earner && !payslipEarner) ? "default" : "pointer", fontSize: 11, fontWeight: 600,
                          border: "1px solid rgba(76,175,80,0.4)", background: "rgba(76,175,80,0.15)", color: "hsl(142, 60%, 50%)",
                          opacity: (!pendingPayslip.earner && !payslipEarner) ? 0.4 : 1
                      }}>אשר טופס 106</button>
                      <button onClick={() => setPendingPayslip(null)} style={{
                        padding: "5px 12px", borderRadius: 6, cursor: "pointer", fontSize: 11,
                        border: "1px solid rgba(255,255,255,0.1)", background: "transparent", color: "hsl(215, 12%, 52%)"
                      }}>בטל</button>
                    </div>
                  </>
                ) : pendingPayslip._noIncome ? (
                  <>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "#7ab8e0", marginBottom: 6 }}>חודש ללא הכנסה:</div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 11 }}>
                      <input type="month" value={pendingPayslip.year && pendingPayslip.month ? `${pendingPayslip.year}-${pendingPayslip.month}` : ''}
                        onChange={e => { const [y,m]=(e.target.value||'').split('-'); setPendingPayslip(p=>({...p,month:m||null,year:y||null})); }}
                        style={{ background:"rgba(0,0,0,0.3)",border:"1px solid rgba(255,255,255,0.15)",color:"hsl(210, 20%, 92%)",borderRadius:4,padding:"4px 6px",fontSize:11,fontFamily:"inherit" }}
                      />
                      {!payslipEarner && <span style={{ color: "#e07070", fontSize: 10 }}>יש לבחור בן זוג (אב/אם) למעלה</span>}
                    </div>
                    <div style={{ fontSize: 10, color: "hsl(215, 12%, 52%)", marginTop: 6, lineHeight: 1.5 }}>
                      החודש ייספר כ-0 בממוצע, במקום שיושלם לפי שאר החודשים. למשל חודשי חופשת לידה כשדמי הלידה הוזנו בחודש שבו שולמו.
                    </div>
                  </>
                ) : pendingPayslip._manualEntry ? (
                  <>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "#7ab8e0", marginBottom: 6 }}>
                      {pendingPayslip._scanned ? 'התלוש נראה כתמונה סרוקה — יש להזין ידנית:'
                        : pendingPayslip._parseHint ? 'לא הצלחתי לזהות אוטומטית — הזן ידנית:'
                        : 'הזנה ידנית:'}
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, fontSize: 11 }}>
                      <div>
                        <label style={{ color: "hsl(215, 12%, 52%)", display: "block", marginBottom: 2 }}>חודש</label>
                        <input type="month" value={pendingPayslip.year && pendingPayslip.month ? `${pendingPayslip.year}-${pendingPayslip.month}` : ''}
                          onChange={e => { const [y,m]=(e.target.value||'').split('-'); setPendingPayslip(p=>({...p,month:m||null,year:y||null})); }}
                          style={{ background:"rgba(0,0,0,0.3)",border:"1px solid rgba(255,255,255,0.15)",color:"hsl(210, 20%, 92%)",borderRadius:4,padding:"4px 6px",fontSize:11,fontFamily:"inherit",width:"100%" }}
                        />
                      </div>
                      <div>
                        <label style={{ color: "hsl(215, 12%, 52%)", display: "block", marginBottom: 2 }}>ברוטו (₪)</label>
                        <input type="number" placeholder="15,000" value={pendingPayslip.gross||''}
                          onChange={e => setPendingPayslip(p=>({...p,gross:e.target.value?parseFloat(e.target.value):null}))}
                          style={{ background:"rgba(0,0,0,0.3)",border:"1px solid rgba(255,255,255,0.15)",color:"hsl(210, 20%, 92%)",borderRadius:4,padding:"4px 6px",fontSize:11,fontFamily:"inherit",width:"100%" }}
                        />
                      </div>
                      <div>
                        <label style={{ color: "hsl(215, 12%, 52%)", display: "block", marginBottom: 2 }}>נטו (₪)</label>
                        <input type="number" placeholder="11,000" value={pendingPayslip.net||''}
                          onChange={e => setPendingPayslip(p=>({...p,net:e.target.value?parseFloat(e.target.value):null}))}
                          style={{ background:"rgba(0,0,0,0.3)",border:"1px solid rgba(255,255,255,0.15)",color:"hsl(210, 20%, 92%)",borderRadius:4,padding:"4px 6px",fontSize:11,fontFamily:"inherit",width:"100%" }}
                        />
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "#7ab8e0", marginBottom: 6 }}>נתונים שחולצו:</div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 6, fontSize: 11, alignItems: "center" }}>
                      <div>
                        <span style={{ color: "hsl(215, 12%, 52%)" }}>חודש: </span>
                        <input type="month" value={pendingPayslip.year && pendingPayslip.month ? `${pendingPayslip.year}-${pendingPayslip.month}` : ''}
                          onChange={e => {
                            const [y, m] = (e.target.value || '').split('-');
                            setPendingPayslip(prev => ({ ...prev, month: m || null, year: y || null }));
                          }}
                          style={{ background: "rgba(0,0,0,0.3)", border: "1px solid rgba(255,255,255,0.15)", color: "hsl(210, 20%, 92%)", borderRadius: 4, padding: "2px 4px", fontSize: 11, fontFamily: "inherit", width: 110 }}
                        />
                        {!pendingPayslip.month && <div style={{ color: "#e07070", fontSize: 10, marginTop: 2 }}>בחר חודש</div>}
                      </div>
                      <div>
                        <label style={{ color: "hsl(215, 12%, 52%)", display: "block", marginBottom: 2 }}>ברוטו (₪)</label>
                        <input type="number" placeholder="?" value={pendingPayslip.gross || ''}
                          onChange={e => setPendingPayslip(p => ({ ...p, gross: e.target.value ? parseFloat(e.target.value) : null, totalDeductions: null }))}
                          style={{ background: "rgba(0,0,0,0.3)", border: "1px solid rgba(255,255,255,0.15)", color: "#5ab85a", fontWeight: 700, borderRadius: 4, padding: "3px 6px", fontSize: 11, fontFamily: "inherit", width: "100%" }}
                        />
                      </div>
                      <div>
                        <label style={{ color: "hsl(215, 12%, 52%)", display: "block", marginBottom: 2 }}>
                          נטו (₪){pendingPayslip._netSource === 'ocr' && <span title="נקרא בסריקת OCR — מומלץ לאמת" style={{ color: "#c0a0d8", marginRight: 3 }}>🔍</span>}
                        </label>
                        <input type="number" placeholder="?" value={pendingPayslip.net || ''}
                          onChange={e => setPendingPayslip(p => ({ ...p, net: e.target.value ? parseFloat(e.target.value) : null, _netSource: 'manual', totalDeductions: null }))}
                          style={{ background: "rgba(0,0,0,0.3)", border: `1px solid ${pendingPayslip._netSource === 'ocr' ? "rgba(192,160,216,0.5)" : "rgba(255,255,255,0.15)"}`, color: "#5ab85a", fontWeight: 700, borderRadius: 4, padding: "3px 6px", fontSize: 11, fontFamily: "inherit", width: "100%" }}
                        />
                      </div>
                      <div>
                        <span style={{ color: "hsl(215, 12%, 52%)" }}>ניכויים: </span>
                        <strong style={{ color: "#e07070" }}>{(pendingPayslip.gross && pendingPayslip.net) ? `₪${(Math.round((pendingPayslip.gross - pendingPayslip.net) * 100) / 100).toLocaleString()}` : '?'}</strong>
                      </div>
                    </div>
                    {pendingPayslip._netSource === 'ocr' && (
                      <div style={{ fontSize: 10, color: "#c0a0d8", marginTop: 4 }}>🔍 הנטו נקרא בסריקת OCR (לא היה זמין בשכבת הטקסט) — כדאי לאמת מול התלוש.</div>
                    )}
                    {Object.keys(pendingPayslip.deductions || {}).length > 0 && (
                      <div style={{ fontSize: 10, color: "hsl(215, 12%, 52%)", marginTop: 4 }}>
                        {Object.values(pendingPayslip.deductions).map(d => `${d.label}: ₪${d.amount.toLocaleString()}`).join(' | ')}
                      </div>
                    )}
                  </>
                )}
                {!pendingPayslip._isForm106 && (
                  <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                    {(() => {
                      const blocked = pendingPayslip._noIncome
                        ? !(pendingPayslip.month && pendingPayslip.year && payslipEarner)
                        : (!pendingPayslip.gross && !pendingPayslip.net);
                      return (
                    <button onClick={confirmPayslipUpload}
                      disabled={blocked}
                      style={{
                        padding: "5px 16px", borderRadius: 6, cursor: blocked ? "default" : "pointer", fontSize: 11, fontWeight: 600,
                        border: "1px solid rgba(90,184,90,0.4)", background: "rgba(90,184,90,0.15)", color: "#5ab85a",
                        opacity: blocked ? 0.4 : 1
                    }}>אשר ושמור</button>
                      );
                    })()}
                    <button onClick={() => setPendingPayslip(null)} style={{
                      padding: "5px 12px", borderRadius: 6, cursor: "pointer", fontSize: 11,
                      border: "1px solid rgba(255,255,255,0.1)", background: "transparent", color: "hsl(215, 12%, 52%)"
                    }}>בטל</button>
                  </div>
                )}
              </div>
            )}

            {/* Payslip averages for selected year */}
            {(payslipAverages.fatherAvg || payslipAverages.motherAvg) && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, fontSize: 11, marginBottom: 8 }}>
                {payslipAverages.fatherAvg && (
                  <span style={{ background: "rgba(122,184,224,0.1)", border: "1px solid rgba(122,184,224,0.2)", padding: "3px 8px", borderRadius: 6, color: "#7ab8e0" }}>
                    👨 ברוטו ממוצע: ₪{payslipAverages.fatherAvg.toLocaleString()} ({payslipAverages.fatherMonths} חודשים{payslipAverages.fatherNoIncome ? `, ${payslipAverages.fatherNoIncome} ללא הכנסה` : ''}{payslipAverages.fatherCount > payslipAverages.fatherMonths - payslipAverages.fatherNoIncome ? `, ${payslipAverages.fatherCount} תלושים` : ''})
                    <button onClick={() => setFM(Math.round(payslipAverages.fatherAvg / 250) * 250)} style={{
                      marginRight: 4, padding: "1px 6px", borderRadius: 4, cursor: "pointer", fontSize: 10, fontWeight: 600,
                      border: "1px solid rgba(90,184,90,0.4)", background: "rgba(90,184,90,0.1)", color: "#5ab85a"
                    }}>החל</button>
                  </span>
                )}
                {payslipAverages.motherAvg && (
                  <span style={{ background: "rgba(216,152,200,0.1)", border: "1px solid rgba(216,152,200,0.2)", padding: "3px 8px", borderRadius: 6, color: "#d898c8" }}>
                    👩 ברוטו ממוצע: ₪{payslipAverages.motherAvg.toLocaleString()} ({payslipAverages.motherMonths} חודשים{payslipAverages.motherNoIncome ? `, ${payslipAverages.motherNoIncome} ללא הכנסה` : ''}{payslipAverages.motherCount > payslipAverages.motherMonths - payslipAverages.motherNoIncome ? `, ${payslipAverages.motherCount} תלושים` : ''})
                    <button onClick={() => setMM(Math.round(payslipAverages.motherAvg / 250) * 250)} style={{
                      marginRight: 4, padding: "1px 6px", borderRadius: 4, cursor: "pointer", fontSize: 10, fontWeight: 600,
                      border: "1px solid rgba(90,184,90,0.4)", background: "rgba(90,184,90,0.1)", color: "#5ab85a"
                    }}>החל</button>
                  </span>
                )}
              </div>
            )}

            {/* Passed months with no payslip and no "no income" mark. The average fills
                them in; say so by name rather than let a missing payslip pass for a salary. */}
            {[['father', '👨', payslipAverages.fatherMissing], ['mother', '👩', payslipAverages.motherMissing]]
              .filter(([, , missing]) => missing.length > 0)
              .map(([earner, icon, missing]) => (
                <div key={earner} className="tax-payslip-missing" style={{ fontSize: 11, color: "#d0a060", background: "rgba(200,140,80,0.06)", border: "1px solid rgba(200,140,80,0.18)", borderRadius: 6, padding: "6px 8px", marginBottom: 8, lineHeight: 1.7 }}>
                  ⚠️ {icon} {missing.length === 1
                    ? 'אין נתון לחודש שכבר עבר, והוא מושלם לפי ממוצע שאר החודשים. אם לא הייתה בו הכנסה, לחץ עליו:'
                    : `אין נתון ל-${missing.length} חודשים שכבר עברו, והם מושלמים לפי ממוצע שאר החודשים. אם לא הייתה בהם הכנסה, לחץ על החודש:`}{' '}
                  {missing.map(k => (
                    <button key={k} onClick={() => markNoIncome(earner, k)} title={`סמן ${k} כחודש ללא הכנסה`} style={{
                      margin: "0 2px", padding: "0 6px", borderRadius: 4, cursor: "pointer", fontSize: 10, fontWeight: 600,
                      border: "1px solid rgba(200,140,80,0.35)", background: "rgba(200,140,80,0.1)", color: "#d0a060"
                    }}><span dir="ltr">{k.slice(5)}/{k.slice(0, 4)}</span></button>
                  ))}
                </div>
              ))}

            {/* Payslip History */}
            {payslips.length > 0 && (
              <div className="tax-payslip-history">
                <div style={{ fontSize: 11, fontWeight: 600, color: "hsl(215, 12%, 52%)", marginBottom: 4 }}>תלושים ({payslips.length}):</div>
                <div className="tax-payslip-list" style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 150, overflowY: "auto" }}>
                  {[...payslips].sort((a,b) => (b.month||'').localeCompare(a.month||'') || (a.fileName||'').localeCompare(b.fileName||'')).map(p => (
                    <div className="tax-payslip-row" key={p.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: "rgba(0,0,0,0.15)", borderRadius: 6, padding: "4px 10px", fontSize: 11 }}>
                      {/* The file name is what tells two payslips of the same month apart
                          (two employers), so it is part of the row, not a tooltip. */}
                      <span style={{ color: "hsl(215, 12%, 52%)", display: "flex", flexDirection: "column", minWidth: 0 }}>
                        <span>{p.month} {p.earner === 'father' ? '👨' : p.earner === 'mother' ? '👩' : ''}</span>
                        {p.fileName && (
                          <span title={p.fileName} style={{ fontSize: 9, opacity: 0.6, maxWidth: 130, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.fileName}</span>
                        )}
                      </span>
                      {p.source === NO_INCOME_SOURCE ? (
                        <span style={{ color: "hsl(215, 12%, 52%)" }}>ללא הכנסה — נספר כ-0</span>
                      ) : (
                      <span>
                        <span style={{ color: "hsl(215, 12%, 52%)" }}>ברוטו: </span><strong style={{ color: "#5ab85a" }}>₪{p.gross?.toLocaleString() || '?'}</strong>
                        <span style={{ color: "hsl(215, 12%, 52%)", marginRight: 8 }}> נטו: </span><strong>₪{p.net?.toLocaleString() || '?'}</strong>
                      </span>
                      )}
                      <button onClick={() => handleDeletePayslip(p.id)} style={{
                        width: 18, height: 18, borderRadius: "50%", cursor: "pointer", fontSize: 11,
                        border: "1px solid rgba(224,112,112,0.3)", background: "rgba(224,112,112,0.1)",
                        color: "#e07070", display: "flex", alignItems: "center", justifyContent: "center",
                        lineHeight: 1, padding: 0
                      }}>×</button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Gross/Net Ratio (fallback when no payslips) */}
          {payslips.length === 0 && (
          <div style={{ marginTop: 10, padding: "10px 14px", background: "rgba(0,0,0,0.15)", borderRadius: 10, border: "1px solid rgba(255,255,255,0.05)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: "hsl(215, 12%, 52%)" }}>יחס ברוטו/נטו</span>
              <InfoTip text={"הנתונים מ-ALLMON הם נטו (מה שנכנס לחשבון). יחס זה מכפיל את הנטו לברוטו משוער.\n\nלחלופין — העלה תלושי משכורת למעלה לחישוב מדויק.\n\n• 1.00 = כבר ברוטו\n• 1.07 = ללא מס (רק ביטוח לאומי+בריאות)\n• 1.20 = מדרגת 10%\n• 1.26 = מדרגת 14%"} />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                  <label style={{ fontSize: 11, color: "#7ab8e0" }}>👨 אב</label>
                  <span style={{ fontSize: 12, fontWeight: 700, color: "hsl(210, 20%, 92%)" }}>×{fRatio.toFixed(2)}</span>
                </div>
                <input type="range" min={1.0} max={1.5} step={0.01} value={fRatio} onChange={e => setFRatio(+e.target.value)} />
              </div>
              <div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                  <label style={{ fontSize: 11, color: "#d898c8" }}>👩 אם</label>
                  <span style={{ fontSize: 12, fontWeight: 700, color: "hsl(210, 20%, 92%)" }}>×{mRatio.toFixed(2)}</span>
                </div>
                <input type="range" min={1.0} max={1.5} step={0.01} value={mRatio} onChange={e => setMRatio(+e.target.value)} />
              </div>
            </div>
          </div>
          )}

          {/* CHILDREN */}
          <div className="tax-children" style={{ marginTop: 14 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
              <label style={{ fontSize: 13, fontWeight: 700, color: "hsl(215, 12%, 52%)" }}>👶 ילדים ({children.length})</label>
              <button onClick={addChild} style={{
                padding: "5px 14px", borderRadius: 20, cursor: "pointer", fontSize: 12, fontWeight: 600,
                border: "1px solid rgba(76,175,80,0.4)", background: "rgba(76,175,80,0.1)", color: "hsl(142, 60%, 50%)"
              }}>+ הוסף ילד</button>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {children.map((child, i) => (
                <div className="tax-child-row" key={child.id} style={{ display: "flex", alignItems: "center", gap: 10, background: "rgba(0,0,0,0.15)", borderRadius: 10, padding: "8px 12px" }}>
                  <span style={{ fontSize: 12, color: "hsl(215, 12%, 52%)", minWidth: 50 }}>ילד {i + 1}</span>
                  <input type="range" min={0} max={18} step={1} value={child.age}
                    onChange={e => updateChildAge(child.id, +e.target.value)}
                    style={{ flex: 1 }} />
                  <span style={{ fontSize: 13, fontWeight: 700, color: "hsl(210, 20%, 92%)", minWidth: 55, textAlign: "center" }}>
                    {child.age === 0 ? "לידה" : `${child.age} ${child.age === 1 ? "שנה" : "שנים"}`}
                  </span>
                  <button onClick={() => removeChild(child.id)} style={{
                    width: 24, height: 24, borderRadius: "50%", cursor: "pointer", fontSize: 14,
                    border: "1px solid rgba(224,112,112,0.3)", background: "rgba(224,112,112,0.1)",
                    color: "#e07070", display: "flex", alignItems: "center", justifyContent: "center",
                    lineHeight: 1, padding: 0
                  }}>×</button>
                </div>
              ))}
              {children.length === 0 && (
                <div style={{ fontSize: 12, color: "#6a6a8a", textAlign: "center", padding: 10 }}>
                  אין ילדים. לחץ "הוסף ילד" כדי להתחיל.
                </div>
              )}
            </div>
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginTop: 12 }}>
            <Tog label="ישוב מזכה" active={stl} onClick={() => setStl(!stl)} />
          </div>
          <div style={{ marginTop: 12 }}>
            <Sl label="רווחי הון צבורים לממש" value={cg} onChange={setCg} min={0} max={500000} step={5000} suf="₪" tip="נרשם כולו אצל מי שהכנסתו מעבודה או מעסק גבוהה יותר, גם בחשבון משותף" wide />
          </div>
        </section>

        {/* TAX BRACKET WATERFALL */}
        <TaxBracketWaterfall fatherAnnual={r.f.annual} motherAnnual={r.m.annual} brackets={taxParams.brackets} />

        {/* CREDIT POINTS */}
        <section className="tax-panel tax-view tax-view--credits tax-credits" style={{ background: "rgba(255,255,255,0.035)", borderRadius: 14, border: "1px solid rgba(255,255,255,0.07)", padding: "18px", marginBottom: 16 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8, margin: "0 0 6px" }}>
            <h2 className="tax-panel__title" style={{ fontSize: 15, fontWeight: 700, color: "hsl(142, 60%, 50%)", margin: 0 }}>📊 נקודות זיכוי</h2>
            <span title={`מדרגות מס ושווי נק' זיכוי (${taxParams.creditPoint.toLocaleString()} ₪) של שנת ${taxParams.year}`}
              style={{ fontSize: 11, fontWeight: 600, background: "rgba(122,184,224,0.12)", border: "1px solid rgba(122,184,224,0.3)", color: "#7ab8e0", padding: "3px 10px", borderRadius: 6 }}>
              🗓️ דיני מס {taxParams.year}{taxParams.approx ? " (הקרובה ביותר)" : ""}
            </span>
          </div>
          <div style={{ fontSize: 11, color: "hsl(215, 12%, 52%)", marginBottom: 12, lineHeight: 1.5 }}>
            לפי הפקודה (סע' 11, 40) — נקודות ילדים וזיכוי יישוב מזכה מקזזים <strong>רק מס על הכנסה מיגיעה אישית</strong>. רק נק' תושב/אישה מקזזות גם רווחי הון, ורק אצל בן הזוג שהכנסתו מעבודה או מעסק גבוהה יותר: אצלו נרשמים כל רווחי ההון של הזוג (סע' 66).
          </div>
          <div className="tax-person-grid" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            {[{ d: r.f, who: "father", icon: "👨", clr: "#7ab8e0", lbl: "האב", base: "2.25 (תושב)" },
              { d: r.m, who: "mother", icon: "👩", clr: "#d898c8", lbl: "האם", base: "2.75 (תושבת+אישה)" }].map(({ d, who, icon, clr, lbl, base }) => (
              <div className="tax-person-card" key={lbl} style={{ background: "rgba(0,0,0,0.2)", borderRadius: 10, padding: 14 }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: clr, marginBottom: 8 }}>{icon} {lbl}</div>

                {/* CG-eligible bucket */}
                <div style={{ fontSize: 10, color: "hsl(142, 60%, 50%)", letterSpacing: 0.5, marginBottom: 4, fontWeight: 600 }}>
                  ◆ מקזז כל הכנסה (כולל ר״ה)
                </div>
                <R label={`בסיס ${base}`} amount={`${fm(d.baseCr)} ₪`} />

                {/* Work-only bucket */}
                <div style={{ fontSize: 10, color: "#e0a878", letterSpacing: 0.5, margin: "10px 0 4px", fontWeight: 600 }}>
                  ◆ מקזז רק מס על יגיעה אישית
                </div>
                <R label={`ילדים (${d.childP.toFixed(1)} נק')`} amount={`${fm(d.childCr)} ₪`} />
                {stl && <R label="זיכוי יישוב מזכה" amount={`${fm(d.sCredit)} ₪`} />}

                {/* Cascade */}
                <div style={{ marginTop: 10, paddingTop: 8, borderTop: "1px dashed rgba(255,255,255,0.08)" }}>
                  <R label="מס על יגיעה אישית" amount={`${fm(d.tax)} ₪`} color="#e07070" />
                  {d.workOnlyLost > 0 && (
                    <R label="נק' ילדים/יישוב שמתאדות" amount={`-${fm(d.workOnlyLost)} ₪`} color="#a0808a" />
                  )}
                  {who === r.gains.owner
                    ? <R label="זמין לקיזוז ר״ה" amount={`${fm(d.unused)} ₪`} color="hsl(142, 60%, 50%)" bold />
                    : <R label="פנוי, אבל לא מקזז ר״ה" amount={`${fm(d.unused)} ₪`} color="#a0808a" bold />}
                </div>
              </div>
            ))}
          </div>
          <div className="tax-result-callout tax-result-callout--credit" style={{ marginTop: 12, padding: "12px 16px", background: "rgba(76,175,80,0.08)", borderRadius: 10, textAlign: "center" }}>
            <div style={{ fontSize: 12, color: "hsl(215, 12%, 52%)" }}>סה״כ זמין לקיזוז מס רווחי הון</div>
            <div style={{ fontSize: 26, fontWeight: 800, color: "hsl(142, 60%, 50%)" }}>{fm(r.gains.unused)} ₪</div>
            <div style={{ fontSize: 11, color: "hsl(215, 12%, 52%)" }}>הולך לאיבוד — אלא אם מממשים רווחי הון</div>
          </div>
        </section>

        {/* WORK GRANT */}
        <section className="tax-panel tax-view tax-view--credits tax-grants" style={{ background: "rgba(255,255,255,0.035)", borderRadius: 14, border: "1px solid rgba(255,255,255,0.07)", padding: "18px", marginBottom: 16 }}>
          <h2 className="tax-panel__title" style={{ fontSize: 15, fontWeight: 700, color: "hsl(142, 60%, 50%)", margin: "0 0 12px" }}>🎁 מענק עבודה</h2>
          <div className="tax-person-grid" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            {[{ d: r.f, m: r.f.earnedMonthly, icon: "👨", clr: "#7ab8e0", lbl: "האב" },
              { d: r.m, m: r.m.earnedMonthly, icon: "👩", clr: "#d898c8", lbl: "האם" }].map(({ d, m: mo, icon, clr, lbl }) => (
              <div className="tax-person-card" key={lbl} style={{ background: "rgba(0,0,0,0.2)", borderRadius: 10, padding: 14 }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: clr, marginBottom: 8 }}>{icon} {lbl}</div>
                {d.wg.ok ? (
                  <>
                    <R label="מענק כללי" amount={`${fm(d.wg.grant)} ₪`} />
                    <R label="מענק פעוטות" amount={`${fm(d.tg)} ₪`} />
                    <R label="סה״כ" amount={`${fm(d.wg.grant + d.tg)} ₪`} color="#5ab85a" bold />
                  </>
                ) : (
                  <div style={{ fontSize: 12, color: "#c08080" }}>
                    ⚠️ הכנסה {mo < 2390 ? "מתחת" : "מעל"} לטווח
                    {d.tg > 0 && <div style={{ color: "#a8cca8", marginTop: 4 }}>✓ מענק פעוטות: {fm(d.tg)} ₪</div>}
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="tax-result-callout tax-result-callout--grant" style={{ marginTop: 10, padding: "8px 14px", background: "rgba(30,120,30,0.08)", borderRadius: 8, fontSize: 12, color: "#a8cca8" }}>
            סה״כ מענקים: <strong>{fm(r.hGrant)} ₪/שנה</strong> (הערכה. <a href="https://www.misim.gov.il/gmmhszakaut/" target="_blank">סימולטור</a> לחישוב מדויק)
          </div>
        </section>

        {/* CAPITAL GAINS */}
        <section className="tax-panel tax-view tax-view--capital tax-capital-gains" style={{ background: "rgba(255,255,255,0.035)", borderRadius: 14, border: "1px solid rgba(76,175,80,0.3)", padding: "18px", marginBottom: 16 }}>
          <h2 className="tax-panel__title" style={{ fontSize: 15, fontWeight: 700, color: "hsl(142, 60%, 50%)", margin: "0 0 12px" }}>🎯 מימוש רווחי הון</h2>
          <div className="tax-person-grid tax-capital-grid" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 14 }}>
            {[{ who: "father", lbl: "👨 האב", clr: "#7ab8e0" },
              { who: "mother", lbl: "👩 האם", clr: "#d898c8" }].map(x => x.who === r.gains.owner
              ? { ...x, sh: cg, tx: r.gains.tax, sv: r.gains.saved }
              : { ...x, sh: 0, tx: 0, sv: 0 }).map(x => (
              <div className="tax-person-card" key={x.lbl} style={{ background: "rgba(0,0,0,0.2)", borderRadius: 10, padding: 14 }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: x.clr, marginBottom: 8 }}>{x.lbl}</div>
                <R label="רווח הון" amount={`${fm(x.sh)} ₪`} />
                <R label="מס 25%" amount={`${fm(x.tx)} ₪`} color="#e07070" />
                <R label="קיזוז מזיכויים" amount={`${x.sv > 0 ? "-" : ""}${fm(x.sv)} ₪`} color="#5ab85a" />
                <R label="מס נותר" amount={`${fm(x.tx - x.sv)} ₪`} bold />
                <div className="tax-offset-meter" title={`נוצלו ${x.tx > 0 ? Math.min(100, x.sv / x.tx * 100).toFixed(0) : 0}% מהמס באמצעות זיכויים`}>
                  <span><i style={{ width: `${x.tx > 0 ? Math.min(100, x.sv / x.tx * 100) : 0}%` }}></i></span>
                  <small>קיזוז אפקטיבי <b>{x.tx > 0 ? Math.min(100, x.sv / x.tx * 100).toFixed(0) : 0}%</b></small>
                </div>
              </div>
            ))}
          </div>
          <p style={{ fontSize: 12, color: "hsl(215, 12%, 52%)", lineHeight: 1.6, margin: "0 0 14px" }}>
            {r.f.annual === r.m.annual
              ? "כל רווח ההון של הזוג נרשם אצל מי שהכנסתו מעבודה או מעסק גבוהה יותר (סע' 66). כאן ההכנסות זהות, והחישוב מניח שזה האב."
              : `כל רווח ההון נרשם אצל ${gainsOwnerLabel}, כי ההכנסה השנתית מעבודה ומעסק שם גבוהה יותר (סע' 66). זה לא תלוי בשאלה על שם מי החשבון.`}
            {r.gains.lost > 0 && <> זיכוי של {fm(r.gains.lost)} ₪ אצל {gainsOtherLabel} נשאר פנוי ואי אפשר להעביר אותו.</>}
          </p>
          <div className="tax-optimal-callout" style={{ padding: "14px 16px", borderRadius: 10, background: "linear-gradient(135deg,rgba(76,175,80,0.1),rgba(76,175,80,0.03))", border: "1px solid rgba(76,175,80,0.25)" }}>
            <div className="tax-optimal-callout__orbit" aria-hidden="true"><i></i><i></i></div>
            <div className="tax-optimal-callout__copy">
              <span>סכום מימוש אופטימלי</span>
              <strong>{fm(r.gains.optimal)} ₪</strong>
              <small>מנקודות הזיכוי של {gainsOwnerLabel} · כולל רווח שכבר מומש השנה</small>
            </div>
            <div className="tax-optimal-callout__refund"><span>החזר מס צפוי</span><strong>{fm(r.gains.unused)} ₪</strong></div>
          </div>
          <p style={{ fontSize: 11, color: "hsl(215, 12%, 52%)", lineHeight: 1.6, margin: "10px 0 0" }}>
            לא נכלל כאן: זיכוי על הפקדות לפנסיה ועל תרומות מגדיל את הסכום, ומס על דיבידנד וריבית מקטין אותו.
          </p>
        </section>

        {/* BOTTOM LINE */}
        <section className="tax-panel tax-view tax-view--capital tax-bottom-line" style={{ background: "linear-gradient(135deg,rgba(76,175,80,0.06),rgba(76,175,80,0.02))", borderRadius: 14, border: "1px solid rgba(76,175,80,0.2)", padding: "18px", marginBottom: 16 }}>
          <h2 className="tax-panel__title" style={{ fontSize: 15, fontWeight: 700, color: "hsl(142, 60%, 50%)", margin: "0 0 14px" }}>⚖️ שורה תחתונה — שנתי</h2>
          <div className="tax-scenario-grid" style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 12 }}>
            <div className="tax-scenario-card" style={{ padding: 14, borderRadius: 10, background: "rgba(0,0,0,0.2)", border: "1px solid rgba(255,255,255,0.05)" }}>
              <div style={{ fontSize: 12, color: "#8a8aaa", marginBottom: 6 }}>ללא מימוש</div>
              <R label="מענקים" amount={`${fm(r.hGrant)} ₪`} />
              <R label="חיסכון מס" amount="0 ₪" />
              <R label="סה״כ" amount={`${fm(r.hGrant)} ₪`} bold />
            </div>
            <div className="tax-scenario-card tax-scenario-card--actual" style={{ padding: 14, borderRadius: 10, background: "rgba(77,171,247,0.06)", border: "1px solid rgba(77,171,247,0.25)" }}>
              <div style={{ fontSize: 12, color: "#7ab8e0", marginBottom: 6, fontWeight: 600 }}>📌 מימוש בפועל ({fm(cg)} ₪)</div>
              <R label="מענקים" amount={`${fm(r.hGrant)} ₪`} />
              <R label="חיסכון מס" amount={`${fm(r.gains.saved)} ₪`} color="#5ab85a" />
              <R label="סה״כ" amount={`${fm(r.hGrant + r.gains.saved)} ₪`} color="#7ab8e0" bold />
            </div>
            <div className="tax-scenario-card tax-scenario-card--optimal" style={{ padding: 14, borderRadius: 10, background: "rgba(30,120,30,0.06)", border: "1px solid rgba(30,120,30,0.25)" }}>
              <div style={{ fontSize: 12, color: "#5ab85a", marginBottom: 6, fontWeight: 600 }}>✨ מימוש אופטימלי ({fm(r.gains.optimal)} ₪)</div>
              <R label="מענקים" amount={`${fm(r.hGrant)} ₪`} />
              <R label="חיסכון מס" amount={`${fm(r.gains.unused)} ₪`} color="#5ab85a" />
              <R label="סה״כ" amount={`${fm(r.hGrant + r.gains.unused)} ₪`} color="#5ab85a" bold />
            </div>
          </div>
          <div className="tax-result-callout tax-result-callout--saving" style={{ marginTop: 14, padding: "14px", borderRadius: 10, background: "rgba(76,175,80,0.1)", textAlign: "center" }}>
            <div style={{ fontSize: 12, color: "hsl(215, 12%, 52%)" }}>רווח נוסף ממימוש בפועל</div>
            <div style={{ fontSize: 30, fontWeight: 800, color: "hsl(142, 60%, 50%)" }}>+{fm(r.gains.saved)} ₪</div>
            <div style={{ fontSize: 12, color: "hsl(215, 12%, 52%)" }}>
              {r.gains.saved < r.gains.unused
                ? `ניתן לחסוך עוד ${fm(r.gains.unused - r.gains.saved)} ₪ ע״י מימוש ${fm(r.gains.optimal - cg)} ₪ נוספים`
                : r.gains.tax > r.gains.saved
                  ? `הזיכוי נוצל במלואו. על ${fm(cg - r.gains.optimal)} ₪ שמעבר לו נשאר מס של ${fm(r.gains.tax - r.gains.saved)} ₪`
                  : "ניצול מלוא הזיכויים! 🎯"}
            </div>
          </div>
        </section>

        {/* CPI TAX SIMULATOR */}
        <section className="tax-panel tax-view tax-view--capital tax-cpi-simulator" style={{ background: "rgba(255,255,255,0.035)", borderRadius: 14, border: "1px solid rgba(100,180,255,0.25)", padding: "18px", marginBottom: 16 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
            <h2 className="tax-panel__title" style={{ fontSize: 15, fontWeight: 700, color: "hsl(210, 70%, 65%)", margin: 0 }}>📊 מס רווחי הון ריאלי (מדד / שער חליפין)</h2>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              {cpiSim?.latestCPIDate && (
                <span style={{ fontSize: 11, color: cpiSim.dataSource !== 'static' ? "#5ab85a" : "hsl(215, 12%, 52%)", title: cpiSim.dataSource !== 'static' ? 'נתוני הלמ"ס בזמן אמת' : 'הערכה על בסיס אינפלציה שנתית' }}>
                  {cpiSim.dataSource !== 'static' ? '✓ מדד הלמ"ס' : '~מדד משוער'} עד {cpiSim.latestCPIDate}
                </span>
              )}
              {cpiSim?.latestFXDate && (
                <span style={{ fontSize: 11, color: "hsl(215, 12%, 52%)", title: "שערים יציגים, בנק ישראל" }}>
                  💱 שער יציג עד <bdi dir="ltr">{cpiSim.latestFXDate}</bdi>
                </span>
              )}
              <button
                onClick={runCPISim}
                disabled={cpiLoading}
                style={{ padding: "7px 14px", borderRadius: 8, cursor: cpiLoading ? "wait" : "pointer", fontSize: 12, fontWeight: 700,
                  background: cpiLoading ? "rgba(100,150,255,0.1)" : "rgba(100,150,255,0.18)",
                  border: "1px solid rgba(100,180,255,0.35)", color: "hsl(210, 70%, 72%)" }}>
                {cpiLoading ? "⏳ טוען מדד..." : cpiSim ? "🔄 חשב מחדש" : "▶ חשב"}
              </button>
            </div>
          </div>

          <p style={{ fontSize: 12, color: "hsl(215, 12%, 52%)", margin: "0 0 12px", lineHeight: 1.6 }}>
            מחשב את מס רווחי ההון הריאלי בהשוואה לחישוב הפשוט של 25% (כגון אקסלנס). הסימולציה מניחה מכירה של כל התיק במחיר הנוכחי, והפסדים מקוזזים מהרווחים.
            <br/>
            <span style={{ color: "#5ab85a" }}>● ניירות בש"ח</span> — סמן "מוצמד למדד" <a href="portfolio.html" style={{ color: "hsl(210,70%,65%)" }}>בדף הפורטפוליו</a> כדי לנכות את עליית המדד מהרווח: מניות, קרנות ואג"ח צמודות.
            <br/>
            <span style={{ color: "#5ab85a" }}>● קרנות אג"ח</span> — ניירות מרשימת האג"ח מחושבים כקרן נאמנות: 25% על הרווח אחרי עליית המדד, בלי צורך בסימון. אג"ח ישירה שאינה צמודה ממוסה ב-15% על כל הרווח, וזה לא מחושב כאן.
            <br/>
            <span style={{ color: "hsl(210,70%,65%)" }}>● ניירות במט"ח (USD/EUR)</span> — מקבלים אוטומטית הצמדה לשער החליפין לפי סעיף 88 לפקודה, לפי השער היציג של יום הקנייה. אין צורך בסימון.
          </p>

          {cpiError && (
            <div style={{ padding: "10px 14px", borderRadius: 8, background: "rgba(200,80,80,0.1)", border: "1px solid rgba(200,80,80,0.3)", color: "#e07070", fontSize: 12, marginBottom: 12 }}>
              ❌ {cpiError}
            </div>
          )}

          {cpiSim?.fxMissing?.length > 0 && (
            <div style={{ padding: "10px 14px", borderRadius: 8, background: "rgba(200,80,80,0.1)", border: "1px solid rgba(200,80,80,0.3)", color: "#e07070", fontSize: 12, marginBottom: 12 }}>
              ⚠ אין שער חליפין ל-{cpiSim.fxMissing.join(', ')} — ניירות במטבעות האלה הושמטו מהחישוב. הסימולציה כאן חלקית.
            </div>
          )}

          {cpiSim?.fxStale?.length > 0 && (
            <div style={{ padding: "10px 14px", borderRadius: 8, background: "rgba(200,160,80,0.1)", border: "1px solid rgba(200,160,80,0.25)", color: "#c8a060", fontSize: 12, marginBottom: 12 }}>
              💱 אין שער עדכני; חושב לפי השער היציג האחרון — {cpiSim.fxStale.map(f => `${f.currency} מ-${f.asOf}`).join(', ')}.
            </div>
          )}

          {(cpiSim?.fxLate?.length > 0 || cpiSim?.cpiMissing?.length > 0) && (
            <div style={{ padding: "10px 14px", borderRadius: 8, background: "rgba(200,160,80,0.1)", border: "1px solid rgba(200,160,80,0.25)", color: "#c8a060", fontSize: 12, marginBottom: 12 }}>
              {cpiSim.fxLate.length > 0 && <div>יש קניות ב-{cpiSim.fxLate.join(', ')} שחדשות מהשער היציג השמור. הן חושבו לפי השער האחרון שיש.</div>}
              {cpiSim.cpiMissing.length > 0 && <div>יש קניות ישנות מנתוני המדד, והן חושבו בלי הצמדה: {cpiSim.cpiMissing.join(', ')}.</div>}
            </div>
          )}

          {cpiSim && cpiSim.rows.length === 0 && (
            <div style={{ padding: "10px 14px", borderRadius: 8, background: "rgba(200,160,80,0.1)", border: "1px solid rgba(200,160,80,0.25)", color: "#c8a060", fontSize: 12 }}>
              אין רווחים או הפסדים להצגה. ייתכן שמחירי הניירות לא עודכנו.
            </div>
          )}

          {cpiSim && cpiSim.rows.length > 0 && (
            <>
              {/* Summary cards */}
              <div className="tax-cpi-summary" style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10, marginBottom: 14 }}>
                <div className="tax-cpi-metric tax-cpi-metric--flat" style={{ padding: 12, borderRadius: 10, background: "rgba(200,80,80,0.08)", border: "1px solid rgba(200,80,80,0.2)", textAlign: "center" }}>
                  <div style={{ fontSize: 11, color: "#8a8aaa", marginBottom: 4 }}>מס לפי אקסלנס (25%)</div>
                  <div style={{ fontSize: 20, fontWeight: 800, color: "#e07070" }}>{shekels(cpiSim.totals.flat)}</div>
                </div>
                <div className="tax-cpi-metric tax-cpi-metric--real" style={{ padding: 12, borderRadius: 10, background: "rgba(100,180,255,0.06)", border: "1px solid rgba(100,180,255,0.2)", textAlign: "center" }}>
                  <div style={{ fontSize: 11, color: "#8a8aaa", marginBottom: 4 }}>מס ריאלי (מדד + FX)</div>
                  <div style={{ fontSize: 20, fontWeight: 800, color: "hsl(210,70%,65%)" }}>{shekels(cpiSim.totals.real)}</div>
                </div>
                <div className="tax-cpi-metric tax-cpi-metric--saving" style={{ padding: 12, borderRadius: 10, background: "rgba(76,175,80,0.08)", border: "1px solid rgba(76,175,80,0.25)", textAlign: "center" }}>
                  <div style={{ fontSize: 11, color: "#8a8aaa", marginBottom: 4 }}>חיסכון פוטנציאלי</div>
                  <div style={{ fontSize: 20, fontWeight: 800, color: savingColor(cpiSim.totals.savings) }}>{shekels(cpiSim.totals.savings, true)}</div>
                </div>
              </div>

              {/* From a tax amount back to the sale */}
              {(() => {
                const row = cpiSim.rows.find(x => x.key === sellSymbol);
                const target = Number(sellTax) || 0;
                const res = row && target > 0 && !row.costMissing ? sellForTax(row.soldLots, target) : null;
                const units = n => <bdi dir="ltr">{n.toLocaleString('en-US', { maximumFractionDigits: 4 })}</bdi>;
                const known = row ? row.soldLots.reduce((sum, l) => sum + l.shares, 0) : 0;
                const field = { width: 150, maxWidth: "100%", background: "rgba(0,0,0,0.3)", border: "1px solid rgba(255,255,255,0.15)", color: "hsl(210, 20%, 92%)", borderRadius: 6, padding: "5px 8px", fontSize: 13, fontFamily: "inherit" };
                const line = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12, color: "hsl(215, 12%, 52%)", marginBottom: 6 };
                const note = { fontSize: 12, color: "hsl(215, 12%, 52%)", marginTop: 10, lineHeight: 1.6 };
                return (
                  <div className="tax-subpanel tax-sell-for-tax" style={{ marginBottom: 14, padding: "12px 14px", background: "rgba(100,180,255,0.06)", borderRadius: 10, border: "1px solid rgba(100,180,255,0.2)" }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: "hsl(210,70%,65%)", marginBottom: 10 }}>כמה למכור לפי סכום מס</div>
                    <label style={line}>
                      נייר ערך
                      <select value={row ? sellSymbol : ''} onChange={e => setSellSymbol(e.target.value)} style={field}>
                        <option value="">בחירה</option>
                        {cpiSim.rows.map(x => <option key={x.key} value={x.key}>{x.isBond ? `${x.symbol} (אג"ח)` : x.symbol}</option>)}
                      </select>
                    </label>
                    <label style={line}>
                      מס ריאלי רצוי, ב-₪
                      <input type="number" dir="ltr" inputMode="numeric" min="0" step="100" placeholder="0" value={sellTax}
                        onChange={e => setSellTax(e.target.value)} style={field} />
                    </label>
                    {row?.costMissing && <div style={note}>אין מחיר קנייה לחלק מהיחידות של הנייר הזה, ולכן אי אפשר לחשב.</div>}
                    {res && res.sale.tax === 0 && !res.reached && <div style={note}>במחיר הנוכחי אין בנייר הזה רווח ריאלי, ולכן מכירה שלו לא תיצור מס.</div>}
                    {res && res.reached && res.sale.units === 0 && <div style={note}>מכירה של יחידה אחת כבר יוצרת מס של {shekels(sellUnits(row.soldLots, 1).tax)}, יותר מהסכום שביקשת.</div>}
                    {res && res.sale.units > 0 && (
                      <div style={{ marginTop: 10 }}>
                        {!res.reached && <div style={{ ...note, marginTop: 0, marginBottom: 8 }}>אי אפשר להגיע לסכום הזה בנייר הזה. המס הגבוה ביותר האפשרי הוא {shekels(res.sale.tax)}, במכירה הבאה:</div>}
                        <R label="סכום המימוש" color="var(--product-text)" amount={shekels(res.sale.proceeds)} />
                        {row.currency && row.currency !== 'ILS' && <R label={`סכום המימוש ב-${row.currency}`} color="var(--product-text)" amount={<bdi dir="ltr">{(res.sale.units * row.price).toLocaleString('en-US', { maximumFractionDigits: 0 })}</bdi>} />}
                        <R label="יחידות למכירה" color="var(--product-text)" amount={<>{units(res.sale.units)} מתוך {units(row.shares)}</>} />
                        <R label="רווח ריאלי חייב" color="var(--product-text)" amount={shekels(res.sale.realGain)} />
                        <R label="מס ריאלי" color="var(--product-text)" amount={shekels(res.sale.tax)} />
                        <R label="מס לפי 25% פשוט" color="var(--product-text)" amount={shekels(res.sale.flatTax)} />
                        <R label="נשאר אחרי מס ריאלי" color="var(--product-text)" amount={shekels(res.sale.proceeds - res.sale.tax)} bold />
                        <div style={{ ...note, fontSize: 11 }}>
                          {row.lotsFromHistory ? "היחידות שנקנו ראשונות נמכרות ראשונות, ולכן הסכום אינו יחסי לכל ההחזקה." : "אין היסטוריית קניות מלאה לנייר הזה, ולכן החישוב לפי עלות ממוצעת."}
                          {res.whole && res.reached && " מספר היחידות מעוגל כלפי מטה, ולכן המס יכול לצאת מעט נמוך מהמבוקש."}
                          {" "}לא נכללו עמלת מכירה, מס יסף, זיכויים וקיזוז הפסדים ממכירות אחרות.
                          {Math.abs(known - row.shares) > 0.01 && <> בהיסטוריית הקניות רשומות {units(known)} יחידות ובתיק {units(row.shares)}, ולכן התוצאה עלולה להיות לא מדויקת.</>}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Per-holding table */}
              <button onClick={() => setCpiExpanded(!cpiExpanded)} style={{ width: "100%", padding: "8px", borderRadius: 8, cursor: "pointer", fontSize: 12, background: "rgba(255,255,255,0.02)", border: "1px solid rgba(255,255,255,0.07)", color: "hsl(215, 12%, 52%)", fontWeight: 600, marginBottom: 10 }}>
                {cpiExpanded ? "▲ הסתר פירוט" : "▼ הצג פירוט לפי נייר ערך"}
              </button>
              {cpiExpanded && (
                <div className="tax-table-wrap" style={{ overflowX: "auto" }}>
                  <table className="tax-data-table" style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                    <thead>
                      <tr style={{ borderBottom: "1px solid rgba(255,255,255,0.12)" }}>
                        {["נייר ערך", "מטבע", "הצמדה", "רווח לא ממומש", "מס 25%", "מס ריאלי", "חיסכון"].map(h => (
                          <th key={h} style={{ padding: "8px 6px", textAlign: "center", color: "hsl(215, 12%, 52%)", fontSize: 11, whiteSpace: "nowrap" }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {cpiSim.rows.map(row => (
                        <tr key={row.key} style={{ borderBottom: "1px solid rgba(255,255,255,0.05)" }}>
                          <td style={{ padding: "7px 6px", fontWeight: 700, color: "#c8d8f0", textAlign: "center" }}>{row.symbol}{row.isBond && <span style={{ fontWeight: 400, color: "hsl(215, 12%, 52%)" }}> (אג"ח)</span>}</td>
                          <td style={{ padding: "7px 6px", textAlign: "center", color: "hsl(215, 12%, 52%)" }}>{row.currency}</td>
                          <td style={{ padding: "7px 6px", textAlign: "center" }}>
                            {row.adjustmentType === 'cpi'
                              ? <span style={{ color: "#5ab85a", fontWeight: 700, padding: "2px 6px", borderRadius: 4, background: "rgba(90,184,90,0.12)", fontSize: 10 }}>מדד</span>
                              : row.adjustmentType === 'fx'
                                ? <span style={{ color: "hsl(210,70%,65%)", fontWeight: 700, padding: "2px 6px", borderRadius: 4, background: "rgba(100,180,255,0.12)", fontSize: 10 }}>FX</span>
                                : <span style={{ color: "#5a5a7a" }}>—</span>}
                          </td>
                          <td style={{ padding: "7px 6px", textAlign: "center", color: row.flatGain >= 0 ? "#5ab85a" : "#e07070" }}>{shekels(row.flatGain, true)}</td>
                          <td style={{ padding: "7px 6px", textAlign: "center", color: "#e07070" }}>{shekels(row.flatGain * CAPITAL_GAINS_RATE)}</td>
                          <td style={{ padding: "7px 6px", textAlign: "center", color: "hsl(210,70%,65%)" }}>{shekels(row.realGain * CAPITAL_GAINS_RATE)}</td>
                          <td style={{ padding: "7px 6px", textAlign: "center", fontWeight: 700, color: savingColor((row.flatGain - row.realGain) * CAPITAL_GAINS_RATE) }}>
                            {shekels((row.flatGain - row.realGain) * CAPITAL_GAINS_RATE, true)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p style={{ fontSize: 11, color: "#5a5a7a", margin: "10px 0 0", lineHeight: 1.6 }}>
                    * מס במינוס הוא הפסד שמקוזז מרווחים של ניירות אחרים. המדד הוא האחרון שפורסם לפני יום הקנייה (הלמ"ס, 120010), והשער הוא היציג של אותו יום (בנק ישראל). מס יסף לא נכלל. עדכן מחירים בדף הפורטפוליו לפני החישוב.
                    {cpiSim.rows.some(r => !r.lotsFromHistory) && " חלק מהניירות מחושבים לפי costBasis ממוצע (אין היסטוריית קניות מלאה)."}
                  </p>
                </div>
              )}
            </>
          )}
        </section>

        {/* DETAIL TABLE */}
        <button className="tax-view tax-view--plan tax-detail-toggle" onClick={() => setDet(!det)} style={{ width: "100%", padding: "12px", borderRadius: 10, cursor: "pointer", fontSize: 13, background: "rgba(255,255,255,0.035)", border: "1px solid rgba(255,255,255,0.07)", color: "hsl(215, 12%, 52%)", fontWeight: 600, marginBottom: 16 }}>
          {det ? "▲ הסתר" : "▼ הצג"} טבלת נקודות זיכוי לפי גיל — שנת המס {taxParams.year}
        </button>
        {det && (() => {
          // Values come from childCreditPoints — the same function the calculation uses —
          // so the table cannot drift from the numbers above it.
          const y = taxParams.year;
          const reform = y >= 2024;
          const rows = [
            ["birth", "שנת הלידה", 0, reform ? "1.5 בסיס ועוד 1 מרפורמת 2024" : "לפני רפורמת 2024. מ-2024: 2.5"],
            ["1-2", "1–2", 1, reform ? "2.5 בסיס ועוד 2 מרפורמת 2024" : "לפני רפורמת 2024. מ-2024: 4.5"],
            ["3", "3", 3, reform ? "2.5 בסיס ועוד 1 מרפורמת 2024" : "לפני רפורמת 2024. מ-2024: 3.5"],
            ["4-5", "4–5", 4, "אין שינוי"],
            ["6-12", "6–12", 6, "הוגדל ב-2022. לפני כן היו 0 לאב ו-1 לאם"],
            ["13-17", "13–17", 13, reform ? "הוגדל ב-2024. לפני כן היו 0 לאב ו-1 לאם" : "מ-2024: 1 לאב ו-2 לאם"],
            ["18", "18", 18, "אין שינוי"],
          ];
          const birth = childCreditPoints(0, y).mother, nextYear = childCreditPoints(1, y).mother;
          return (
          <div className="tax-panel tax-view tax-view--plan tax-table-wrap" style={{ background: "rgba(255,255,255,0.035)", borderRadius: 14, border: "1px solid rgba(255,255,255,0.07)", padding: "18px", marginBottom: 16, overflowX: "auto" }}>
            <table className="tax-data-table" style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr style={{ borderBottom: "1px solid rgba(255,255,255,0.15)" }}>
                  {["גיל הילד בשנת המס", "אב", "אם", "הערה"].map((h, i) => (
                    <th key={h} style={{ padding: "8px 6px", textAlign: i === 1 || i === 2 ? "center" : "start", color: "hsl(215, 12%, 52%)", fontSize: 11 }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map(([key, label, age, note]) => {
                  const p = childCreditPoints(age, y);
                  return (
                    <tr key={key} style={{ borderBottom: "1px solid rgba(255,255,255,0.05)" }}>
                      <td style={{ padding: "7px 6px", fontWeight: 600, textAlign: "start" }}>{age === 0 ? label : <span dir="ltr">{label}</span>}</td>
                      <td style={{ textAlign: "center", color: "#7ab8e0", fontWeight: 700 }}><span dir="ltr">{p.father}</span></td>
                      <td style={{ textAlign: "center", color: "#d898c8", fontWeight: 700 }}><span dir="ltr">{p.mother}</span></td>
                      <td style={{ padding: "7px 6px", textAlign: "start", color: "hsl(215, 12%, 52%)", fontSize: 11 }}>{note}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p style={{ fontSize: 11, color: "#6a6a8a", marginTop: 10, marginBottom: 0, lineHeight: 1.6 }}>
              * כל הורה מקבל את הנקודות שלו לפי הטבלה. רק בגיל 18 האם לבדה מקבלת.
              <br />
              * האם יכולה לדחות נקודה אחת משנת הלידה לשנה שאחריה (טופס 116ד), ואז מקבלת {birth - 1} בשנת הלידה ו-{nextYear + 1} בשנה שאחריה. המחשבון אינו מניח דחייה.
            </p>
          </div>
          );
        })()}

        {/* STEPS */}
        <section className="tax-panel tax-view tax-view--plan tax-steps" style={{ background: "rgba(255,255,255,0.035)", borderRadius: 14, border: "1px solid rgba(255,255,255,0.07)", padding: "18px", marginBottom: 16 }}>
          <h2 className="tax-panel__title" style={{ fontSize: 15, fontWeight: 700, color: "hsl(142, 60%, 50%)", margin: "0 0 12px" }}>🗂️ צעדים</h2>
          {[
            ["1", "הגשת בקשה למענק עבודה", "שני בני הזוג בנפרד, לשנת 2024 (עד 31.12.26) ו-2025 (עד 31.12.27)"],
            ["2", "בדיקת רווחים צבורים", "בקש טופס 867 מהבנק/ברוקר"],
            ["3", `מימוש עד ${fm(r.gains.optimal)} ₪`, "לפני 30.12 (אירופה) / 31.12 (ארה״ב) — קנה מחדש מיד"],
            ["4", "הגשת דוח שנתי", "עם רו״ח, כלול 867 + כל ההכנסות → החזר מס"],
            ["5", "עדכון טופס 101", "פרטי ילדים + ישוב מזכה"],
          ].map(([n, t, d]) => (
            <div className="tax-step-row" key={n} style={{ display: "flex", gap: 10, marginBottom: 10 }}>
              <div className="tax-step-row__index" style={{ width: 24, height: 24, borderRadius: "50%", background: "hsl(142, 60%, 50%)", color: "hsl(220, 18%, 10%)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 800, flexShrink: 0 }}>{n}</div>
              <div><div style={{ fontSize: 13, fontWeight: 700 }}>{t}</div><div style={{ fontSize: 11, color: "hsl(215, 12%, 52%)" }}>{d}</div></div>
            </div>
          ))}
        </section>

        <div className="tax-view tax-view--plan tax-disclaimer" style={{ padding: "12px", borderRadius: 10, background: "rgba(200,140,80,0.05)", border: "1px solid rgba(200,140,80,0.12)", fontSize: 11, color: "#908070", lineHeight: 1.7 }}>
          <strong>⚠️</strong> סכומי המענק הם הערכה. הכנסת בן/בת הזוג משפיעה על המענק. נקודות הזיכוי לילדים לפי החוק בשנת המס הנבחרת.
          מדרגות המס ושווי נקודת זיכוי עשויים להשתנות משנה לשנה — עדכן בהתאם. אין לראות בזה ייעוץ מס — התייעצו עם רו״ח.
        </div>
      </main>
    </div>
  );
}

// Render function that can be called after auth
window.__renderApp = () => {
  ReactDOM.render(<App />, document.getElementById('root'));
};

// No initial render here on purpose: #root is display:none until the auth block
// unhides it, so mounting now would build the whole component tree into a hidden
// div and immediately throw it away. Both real branches (demo and authenticated)

// This file is now a deferred external script, where the old inline babel block
// ran during parse. That reversed the ordering: the auth module can finish and
// call window.__renderApp() before this file has evaluated, and its
// `if (window.__renderApp)` guard would swallow the call — a blank page with no
// console error. So whichever of the two arrives second performs the mount.
if (window.__appReady) window.__renderApp();
