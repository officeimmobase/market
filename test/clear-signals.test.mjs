import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, watchAfterSale } from '../js/engine/rules.js';
import { rank } from '../js/engine/ranking.js';

const today = '2026-12-30';
const rule = (id, type, params, scope = { symbols: ['A'], depotIds: ['d'] }) => ({ id, type, enabled: true, scope, params });
const pull = rule('pull', 'trend_pullback', { minPct: 10, maxPct: 20, tranche: 500 });
const stop = rule('stop', 'trailing_stop', { pct: 20 });
const gap = rule('gap', 'min_gap_days', { days: 30 }, { all: true, depotIds: ['d'] });
const pos = { depotId: 'd', symbol: 'A', currency: 'CHF', shares: 10, startPrice: 100, startDate: '2026-01-01' };
const quote = (close) => ({ close, currency: 'CHF', high52w: 100, low52w: 60, sma200: 70, sma50: 80, prevSma50: 80 });

function run({ close, rules = [pull, stop], positions = [pos], items = [], cashChf = 5000, journal = { entries: [] } }) {
  const input = { depot: { depots: [{ id: 'd', name: 'D', basis: 'start', cashChf }], positions }, watchlist: { items }, rules: { rules }, prices: { quotes: { A: quote(close) }, fx: { CHF: 1 } }, state: { highSinceBuy: { 'd/A': { high: 100 } } }, journal, today };
  const signals = evaluate(input);
  return { sig: signals.items[0].signals, ...rank({ ...input, signals }) };
}

test('Zukauf gilt mit Abstand zum Stop und ist in seiner Nähe gesperrt', () => {
  const far = run({ close: 88 });
  assert.equal(far.sig.find((s) => s.ruleId === 'pull').blockedBy, undefined);
  assert.equal(far.buy[0].clear, true);
  assert.equal(far.sell[0].clear, false);

  const near = run({ close: 83 }); // Stop-Marke 80, gesperrt bis 84
  assert.match(near.sig.find((s) => s.ruleId === 'pull').blockedBy, /nahe am Stop/);
  assert.equal(near.buy[0].clear, false);
  assert.equal(near.sell[0].clear, false);
});

test('Verkauf geht vor: nie klare Signale auf beiden Seiten', () => {
  const r = run({ close: 80 });
  assert.match(r.sig.find((s) => s.ruleId === 'pull').blockedBy, /Stop erreicht/);
  assert.equal(r.sell[0].clear, true);
  assert.equal(r.buy[0].clear, false);
  const failed = run({ close: 88, journal: { entries: [{ kind: 'thesis_check', symbol: 'A', depotId: 'd', verdict: 'failed' }] } });
  assert.equal(failed.sell[0].clear, true);
  assert.equal(failed.buy[0].clear, false);
});

test('Ohne genug freies Geld nach der Reserve kein klares Kaufsignal', () => {
  assert.equal(run({ close: 88, cashChf: 300 }).buy[0].clear, false);
  assert.equal(run({ close: 88, cashChf: 520, rules: [pull, stop, rule('res', 'cash_reserve', { pct: 5 }, { all: true })] }).buy[0].clear, false);
});

test('Verkaufter Titel: gleiche Kaufregeln auf der Watchlist, erst nach dem Mindestabstand', () => {
  const item = watchAfterSale({ position: pos, rules: { rules: [pull, stop, gap] }, journal: { entries: [] }, date: '2026-12-20' });
  assert.equal(item.depotId, 'd');
  const go = (soldAt) => run({ close: 88, rules: [pull, stop, gap], positions: [], items: [{ ...item, soldAt }] });
  assert.match(go('2026-12-20').sig[0].blockedBy, /verkauft vor 10 Tagen/);
  assert.equal(go('2026-12-20').buy[0].clear, false);
  assert.equal(go('2026-11-20').sig[0].blockedBy, undefined);
  assert.equal(go('2026-11-20').buy[0].clear, true);
  // Ohne Verkaufsdatum gelten Depot-Regeln wie bisher nicht für die Watchlist
  assert.equal(go(undefined).sig.length, 0);
});

test('Kein Eintrag ohne Kaufregel oder nach gescheiterter These', () => {
  assert.equal(watchAfterSale({ position: pos, rules: { rules: [stop] }, journal: { entries: [] }, date: today }), null);
  assert.equal(watchAfterSale({ position: pos, rules: { rules: [pull] }, journal: { entries: [{ kind: 'thesis_check', symbol: 'A', verdict: 'failed' }] }, date: today }), null);
});
