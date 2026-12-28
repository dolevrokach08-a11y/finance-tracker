/**
 * How the portfolio is split between the allocation groups, against each
 * group's target. The summary tab and the AI assistant both read it from here.
 *
 * The assistant used to compute its own version. It looked the group up in a
 * field nothing writes, so every group came out at 0%, and it left pensions out
 * and counted bonds in, so fixing the field alone would still have disagreed
 * with the screen.
 *
 * What counts: holdings (at cost when there is no price yet), plus the stocks
 * portion of each pension or study fund. What does not: bonds, cash, and the
 * bonds portion of a pension. A pension without stocksPercent counts in full.
 *
 * The denominator covers every holding and pension, including one whose group no
 * longer exists. That part is returned as `unassigned`, so percentages that do
 * not add up to 100 have an explanation.
 */
(function () {
    'use strict';

    function toILS(amount, currency, rates) {
        // A missing rate gives NaN, as on the screen: better than a plausible
        // number that treated dollars as shekels.
        if (currency === 'USD') return amount * (rates || {}).USD;
        if (currency === 'EUR') return amount * (rates || {}).EUR;
        return amount;
    }

    function pensionStocksValue(pension) {
        const pct = (pension.stocksPercent != null ? pension.stocksPercent : 100) / 100;
        return (pension.currentValue || 0) * pct;
    }

    /**
     * @param {object} portfolio  { holdings, groups, pensions, rates }
     * @returns {{ total: number, unassigned: number, rows: Array<{
     *   group: object, holdingsValue: number, pensionValue: number,
     *   value: number, actualPct: number, diffPct: number }> }}
     *   Values in ILS, unrounded. diffPct is actual minus target.
     */
    function groupAllocation(portfolio) {
        const p = portfolio || {};
        const holdings = Array.isArray(p.holdings) ? p.holdings : [];
        const pensions = Array.isArray(p.pensions) ? p.pensions : [];
        const groups = Array.isArray(p.groups) ? p.groups : [];

        const holdingValue = h => toILS(h.shares * (h.currentPrice || h.costBasis), h.currency, p.rates);
        const sum = (list, valueOf) => list.reduce((s, item) => s + valueOf(item), 0);

        const total = sum(holdings, holdingValue) + sum(pensions, pensionStocksValue);
        const rows = groups.map(group => {
            const holdingsValue = sum(holdings.filter(h => parseInt(h.groupId) === group.id), holdingValue);
            const pensionValue = sum(pensions.filter(x => x.groupId === group.id), pensionStocksValue);
            const value = holdingsValue + pensionValue;
            const actualPct = total > 0 ? (value / total) * 100 : 0;
            return { group, holdingsValue, pensionValue, value, actualPct, diffPct: actualPct - group.target };
        });
        return { total, unassigned: total - sum(rows, r => r.value), rows };
    }

    window.FTAllocation = { groupAllocation, pensionStocksValue };
})();
