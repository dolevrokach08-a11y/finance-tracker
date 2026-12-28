/**
 * The assistant and the summary tab quote the same group allocation.
 *
 * The assistant used to look groups up in a field nothing writes, so it was told
 * every group sat at 0%, and it was never told about pensions or study funds.
 *
 *   node tests/ai-group-allocation.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const repoDir = fileURLToPath(new URL('../', import.meta.url));
const read = rel => readFileSync(path.join(repoDir, rel), 'utf8');

const sandbox = { console, localStorage: { getItem: () => null } };
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(read('shared/group-allocation.js'), sandbox);
vm.runInContext(read('ai-assistant.js'), sandbox);
const { groupAllocation } = sandbox.FTAllocation;
const analytics = p => sandbox.FinancialAIAssistant.prototype._buildPortfolioAnalytics
    .call(sandbox.FinancialAIAssistant.prototype, p);

// Worked by hand:
//   World:  100 × $10 × 4 = 4,000 + pension 10,000 × 40% = 4,000 → 8,000 (80%)
//   Small:  10 × ₪100 (no price yet, so cost) = 1,000 + study fund 1,000 → 2,000 (20%)
//   Total:  10,000. The bond, the cash and the pension's other 6,000 are out.
const portfolio = {
    rates: { USD: 4, EUR: 5 },
    groups: [{ id: 1, name: 'עולמי', target: 70 }, { id: 2, name: 'קטנות', target: 30 }],
    holdings: [
        { symbol: 'AAA', shares: 100, currentPrice: 10, costBasis: 8, currency: 'USD', groupId: 1 },
        { symbol: 'BBB', shares: 10, currentPrice: 0, costBasis: 100, currency: 'ILS', groupId: '2' }
    ],
    bonds: [{ symbol: 'BOND', units: 1, currentPrice: 50000, costBasis: 50000 }],
    cash: { ILS: 7000 },
    pensions: [
        { id: 1, name: 'פנסיה א', owner: 'self', currentValue: 10000, stocksPercent: 40, groupId: 1 },
        { id: 2, name: 'השתלמות ב', owner: 'wife', currentValue: 1000, groupId: 2 }
    ]
};

{
    const a = groupAllocation(portfolio);
    assert.equal(a.total, 10000);
    assert.equal(a.unassigned, 0);
    assert.deepEqual(Array.from(a.rows, r => [r.value, r.pensionValue, r.actualPct]), [[8000, 4000, 80], [2000, 1000, 20]]);
}

// What the model is sent.
{
    const text = analytics(portfolio);
    assert.ok(text.includes('עולמי: נוכחי 80.0% vs יעד 70% (סטייה +10.0%) — ₪8,000, מזה פנסיות והשתלמות ₪4,000'), text);
    assert.ok(text.includes('קטנות: נוכחי 20.0% vs יעד 30% (סטייה -10.0%) — ₪2,000, מזה פנסיות והשתלמות ₪1,000'));
    assert.ok(text.includes('פנסיה א (המשתמש): ₪10,000 | 40% מניות | קבוצה: עולמי'));
    assert.ok(text.includes('השתלמות ב (אשתו): ₪1,000 | 100% מניות | קבוצה: קטנות'));
    assert.ok(text.includes('פנסיות וקרנות השתלמות: ₪11,000'), 'the full value, not the stocks portion');
    assert.ok(!text.includes('לא משויך'), 'no unassigned line when everything has a group');
}

// A pension left in a deleted group stays in the denominator and is named.
{
    const p = { ...portfolio, pensions: [{ id: 3, name: 'יתומה', owner: 'self', currentValue: 5000, groupId: 99 }] };
    const a = groupAllocation(p);
    assert.equal(a.total, 10000);
    assert.equal(a.unassigned, 5000);
    assert.equal(a.rows[0].actualPct, 40);
    assert.ok(analytics(p).includes('לא משויך לאף קבוצה: ₪5,000'));
}

// Empty portfolio: 0%, not NaN. stocksPercent 0 is zero, not the default 100.
assert.equal(groupAllocation({ groups: portfolio.groups }).rows[0].actualPct, 0);
assert.equal(sandbox.FTAllocation.pensionStocksValue({ currentValue: 100, stocksPercent: 0 }), 0);

// Both pages that hand the assistant a portfolio load the module, and the
// summary tab uses it.
for (const page of ['portfolio.html', 'app.html']) {
    assert.ok(read(page).includes('src="shared/group-allocation.js"'), page);
}
const tab = read('portfolio.html').split('function renderAllocationComparison()')[1].slice(0, 400);
assert.ok(tab.includes('FTAllocation.groupAllocation(portfolio)'));

console.log('ai-group-allocation: ok');
