import { decide, DecisionInput } from './decisions';

const base: DecisionInput = {
  currency: 'EGP', periodName: { en: 'this month', ar: 'هذا الشهر' }, net: 121100, invoiced: 900000, expenses: 475500, overdue: 0,
  debtors: [], customers: [{ id: 'a', name: 'A', invoiced: 200000 }, { id: 'b', name: 'B', invoiced: 180000 }], products: [], costs: [], previousCosts: [], next90: null,
};
const codes = (x: Partial<DecisionInput>) => decide({ ...base, ...x }).map((d) => d.code);
const product = { id: 'p', name: 'Grapes', quantity: 100, revenue: 100000, profit: 30000, marginPct: 30, stock: 500, reorderLevel: 50 };

describe('decide', () => {
  it('says nothing when the numbers show no problem', () => expect(decide(base)).toEqual([]));
  it('never says you overspent in a month that made money', () => {
    expect(codes({ net: 1 })).not.toContain('spent_more');
    expect(codes({ net: -1 })).toContain('spent_more');
  });
  it('names who to chase first and puts late money at the top', () => {
    const [d] = decide({ ...base, overdue: 300300, debtors: [{ id: 'x', name: 'Small', outstanding: 5000, oldestOverdueDays: 90 }, { id: 'y', name: 'Kuwait', outstanding: 82000, oldestOverdueDays: 41 }], products: [{ ...product, stock: 10 }] });
    expect(d).toMatchObject({ code: 'collect_overdue', amount: 300300, to: { section: 'invoices' } });
    expect(d.why.en).toContain('Kuwait');
  });
  it('works out what a fair price would add', () => {
    const d = decide({ ...base, products: [{ ...product, profit: 8000, marginPct: 8 }] })[0];
    expect(d.code).toBe('low_margin');
    expect(Math.round(d.amount)).toBe(15000); // cost 92,000 → 115,000 at 20%
  });
  it('flags best sellers with no stock, and ignores items that are not counted', () => {
    expect(codes({ products: [{ ...product, stock: 0 }] })).toEqual(['restock_seller']);
    expect(codes({ products: [{ ...product, stock: null }] })).toEqual([]);
  });
  it('does not guess profit when a cost is missing', () => expect(codes({ products: [{ ...product, profit: null, marginPct: null }] })).toEqual(['missing_cost']));
  it('sees a cost that jumped, one big customer and a cash gap', () => {
    expect(codes({ costs: [{ category: 'Freight', amount: 200000 }], previousCosts: [{ category: 'Freight', amount: 100000 }] })).toEqual(['cost_jump']);
    expect(codes({ customers: [{ id: 'a', name: 'A', invoiced: 500000 }, { id: 'b', name: 'B', invoiced: 1 }] })).toEqual(['one_customer']);
    expect(codes({ next90: { expected: 100, costs: 300 } })).toEqual(['cash_gap']);
  });
});
