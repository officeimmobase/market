import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bookIncome, bookExpected, skippedEntry, correctIncome, dividendTax, estimatedPayDate, incomeByType, nextCoupon, withIncome } from '../js/engine/income.js';
import { normalizeDepot, valuate, dividendStats } from '../js/engine/portfolio.js';

const pos = (o) => ({ depotId: 'a', type: 'Aktie', currency: 'CHF', shares: 10, startDate: '2026-12-11', startPrice: 100, startChf: 1000, openedAt: null, ...o });
const depot = (positions, d = {}) => normalizeDepot({ depots: [{ id: 'a', name: 'A', cashChf: 1000, autoIncomeFrom: '2026-12-11', ...d }], positions });
const zurn = pos({ symbol: 'ZURN', yahoo: 'ZURN.SW' });
const divs = { ZURN: { currency: 'CHF', items: [{ date: '2026-12-02', amount: 9 }, { date: '2026-12-21', amount: 30 }] } };
const run = (o) => bookIncome({ journal: { entries: [] }, fx: { USD: 0.8 }, today: '2026-12-28', ...o });
const brc = (o = {}, p = {}) => pos({ symbol: 'BRC', type: 'Strukturiertes Produkt', shares: 550, openedAt: '2026-08-01', product: { nominal: 100, couponPct: 3.8, coupons: [{ date: '2026-12-28', pct: 1.9 }, { date: '2027-07-27', pct: 1.9 }], autoFrom: '2026-12-20', ...o }, ...p });

test('Schweizer Dividende: netto nach 35 % VST, ins freie Geld, nur nach dem Startdatum', () => {
  const r = run({ depot: depot([zurn]), dividends: divs });
  assert.equal(r.entries.length, 1);
  const e = r.entries[0];
  assert.equal(e.exDate, '2026-12-21');
  assert.equal(e.date, '2026-12-23');
  assert.equal(e.netChf, 195);
  assert.equal(e.withholdingChf, 105);
  assert.ok(e.vst && e.estimated);
  assert.equal(r.depot.depots[0].cashChf, 1195);
  assert.equal(r.depot.depots[0].dividendPoolChf, 195);
  const again = run({ depot: r.depot, journal: { entries: r.entries }, dividends: divs, today: '2026-12-29' });
  assert.equal(again.entries.length, 0, 'nie doppelt');
  assert.equal(again.changed, false);
});

test('Vor dem Zahltag nur erwartet; Fremdwährung mit Steuerabzug umgerechnet', () => {
  const p = pos({ symbol: 'META', yahoo: 'META', currency: 'USD', shares: 5 });
  const d = { META: { currency: 'USD', items: [{ date: '2026-12-14', amount: 0.5 }] } };
  const early = run({ depot: depot([p]), dividends: d, today: '2026-12-20' });
  assert.equal(early.entries.length, 0);
  assert.equal(early.expected[0].payDate, '2026-12-28');
  assert.equal(early.expected[0].due, undefined);
  const r = run({ depot: depot([p]), dividends: d });
  assert.equal(r.entries[0].netChf, 1.4);
  assert.equal(r.entries[0].vst, undefined);
});

test('Stückzahl am Ex-Datum: spätere Käufe zählen nicht, verkaufte Titel werden noch bezahlt', () => {
  const journal = { entries: [{ kind: 'trade', side: 'buy', depotId: 'a', symbol: 'ZURN', shares: 4, date: '2026-12-22' }] };
  assert.equal(run({ depot: depot([zurn]), dividends: divs, journal }).entries[0].shares, 6);
  const exp = run({ depot: depot([zurn]), dividends: divs, today: '2026-12-22' }).expected;
  assert.equal(exp.length, 1);
  const sold = run({ depot: depot([]), previousExpected: exp });
  assert.equal(sold.entries[0].netChf, 195);
  assert.equal(run({ depot: depot([]), previousExpected: exp, journal: { entries: sold.entries } }).entries.length, 0);
});

test('Von Hand erfasste Dividende und Storno verhindern eine zweite Buchung', () => {
  const hand = { kind: 'dividend', date: '2026-12-23', depotId: 'a', symbol: 'ZURN', netChf: 195 };
  assert.equal(run({ depot: depot([zurn]), dividends: divs, journal: { entries: [hand] } }).entries.length, 0);
  const r = run({ depot: depot([zurn]), dividends: divs });
  const c = correctIncome(r.depot, r.entries[0], { cancelled: true });
  assert.equal(c.depot.depots[0].cashChf, 1000);
  assert.equal(run({ depot: c.depot, dividends: divs, journal: { entries: [c.entry] } }).entries.length, 0);
  assert.equal(dividendStats({ entries: [c.entry] }, { today: '2026-12-28' }).totalChf, 0);
  // Ex-Datum in der Quelle um einen Tag verschoben
  const moved = { ZURN: { currency: 'CHF', items: [{ date: '2026-12-22', amount: 30 }] } };
  assert.equal(run({ depot: r.depot, dividends: moved, journal: { entries: r.entries } }).entries.length, 0);
});

test('Erster Lauf: höchstens ein Monat zurück, im Barbestand enthaltene Zahlungen nicht nochmals', () => {
  const old = pos({ symbol: 'ZURN', yahoo: 'ZURN.SW', startDate: '2024-01-01', openedAt: '2023-01-01' });
  const d = { ZURN: { currency: 'CHF', items: [{ date: '2025-04-10', amount: 28 }, { date: '2026-12-03', amount: 30 }] } };
  const dp = depot([old], { autoIncomeFrom: undefined });
  const r = run({ depot: dp, dividends: d, journal: { entries: [{ kind: 'depot_change', depotId: 'a', date: '2026-12-15' }] } });
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0].toCash, false);
  assert.equal(r.depot.depots[0].cashChf, 1000);
  assert.equal(r.depot.depots[0].autoIncomeFrom, '2026-11-27');
});

test('Coupon: Prozent vom Nominal, VST nur auf dem Zinsteil, nur an seinem Termin', () => {
  const r = run({ depot: depot([brc()]) });
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0].netChf, 1045);
  assert.equal(r.entries[0].type, 'coupon');
  assert.equal(r.expected.length, 1, 'nächster Termin erwartet');
  const v = run({ depot: depot([brc({ interestPct: 0.38, vstPct: 35 })]) }).entries[0];
  assert.equal(v.withholdingChf, 36.58);
  assert.equal(v.vst, true);
  assert.equal(nextCoupon(brc(), '2026-12-28').gross, 1045);
});

test('Bedingter Coupon wird nur auf Bestätigung gebucht', () => {
  const r = run({ depot: depot([brc({ conditional: true })]) });
  assert.equal(r.entries.length, 0);
  const x = r.expected.find((e) => e.due);
  const b = bookExpected(r.depot, x, 'now', { netChf: 1000, withholdingChf: null, date: '2026-12-29', note: '' });
  assert.equal(b.depot.depots[0].cashChf, 2000);
  assert.equal(b.entry.estimated, undefined);
  for (const e of [b.entry, skippedEntry(x)]) assert.ok(!run({ depot: r.depot, journal: { entries: [e] } }).expected.some((y) => y.due));
});

test('Frühere Coupons: nur mit Schalter, ohne freies Geld zu erhöhen', () => {
  const coupons = [{ date: '2026-07-27', pct: 1.9 }, { date: '2026-10-27', pct: 1.9 }, { date: '2027-07-27', pct: 1.9 }];
  assert.equal(run({ depot: depot([brc({ coupons })]) }).entries.length, 0);
  const r = run({ depot: depot([brc({ coupons, backfill: true })]) });
  assert.deepEqual(r.entries.map((e) => e.date), ['2026-10-27'], 'vor dem Kauf zählt nicht');
  assert.equal(r.depot.depots[0].cashChf, 1000);
  assert.equal(r.depot.depots[0].dividendPoolChf, 0);
});

test('Ohne Speichern des Journals wird nichts gebucht, nur zum Bestätigen gezeigt', () => {
  const r = run({ depot: depot([zurn]), dividends: divs, canBook: false });
  assert.equal(r.entries.length, 0);
  assert.equal(r.expected[0].due, true);
  assert.equal(r.depot.depots[0].cashChf, 1000);
});

test('Steuersätze und Zahltage nach Börsenplatz, pro Titel änderbar', () => {
  assert.deepEqual(dividendTax(zurn), { pct: 35, vst: true, known: true });
  assert.equal(dividendTax({ ...zurn, withholdingPct: 0 }).vst, false);
  assert.equal(dividendTax({ symbol: 'X', yahoo: 'X.L', type: 'ETF' }).pct, 0);
  assert.equal(dividendTax({ symbol: 'KOID', yahoo: 'KOID', type: 'ETF' }).pct, 30);
  assert.equal(dividendTax({ symbol: 'X', yahoo: 'X.HK' }).known, false);
  assert.equal(estimatedPayDate(zurn, '2026-12-24'), '2026-12-28', 'Wochenende übersprungen');
});

test('Korrektur führt freies Geld nach; ausstehende VST sinkt mit der Rückerstattung', () => {
  const r = run({ depot: depot([zurn]), dividends: divs });
  const c = correctIncome(r.depot, r.entries[0], { netChf: 190, withholdingChf: 102, vst: true, date: '2026-12-24', note: '' });
  assert.equal(c.depot.depots[0].cashChf, 1190);
  assert.equal(c.entry.estimated, undefined);
  const refund = { kind: 'dividend', type: 'vst_refund', date: '2027-05-01', depotId: 'a', netChf: 60 };
  assert.equal(incomeByType({ entries: [c.entry] }).vstOpenChf, 102);
  const t = incomeByType({ entries: [c.entry, refund] }, { year: '2027' });
  assert.equal(t.vstOpenChf, 42);
  assert.equal(t.totalChf, 60);
});

test('Gesamtertrag: Kurs plus Zahlungen seit dem Bezugsdatum', () => {
  const dp = depot([brc({}, { startPrice: 100.5, startChf: 55275, startDate: '2026-08-01' })]);
  const v = valuate(dp.positions, { BRC: { close: 99.87 } }, {}, dp.depots);
  const e = { kind: 'dividend', type: 'coupon', depotId: 'a', symbol: 'BRC', date: '2026-10-27', netChf: 1045 };
  const w = withIncome(v, { entries: [e, { ...e, date: '2026-07-01' }, { ...e, cancelled: true }] }, dp.depots);
  assert.ok(Math.abs(w.pnlChf + 346.5) < 0.01);
  assert.equal(w.incomeChf, 1045);
  assert.ok(Math.abs(w.rows[0].returnChf - 698.5) < 0.01);
  assert.ok(w.returnPct > 1.2 && w.returnPct < 1.3);
});

test('Prüflauf bucht nur mit BUCHE_ERTRAEGE und meldet ohne Beträge', () => {
  const go = (env) => {
    const dir = mkdtempSync(join(tmpdir(), 'income-'));
    const w = (f, o) => writeFileSync(join(dir, f), JSON.stringify(o));
    const r = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
    w('depot.json', depot([zurn]));
    w('journal.json', { entries: [], extra: 1 });
    w('rules.json', { rules: [] });
    w('fx.json', { quotes: { 'ZURN.SW': { currency: 'CHF', series: [{ date: '2026-12-23', close: 500 }, { date: '2026-12-24', close: 510 }], dividends: divs.ZURN.items } }, fx: {} });
    const once = () => execFileSync('node', [new URL('../check/run.mjs', import.meta.url).pathname, '--data', dir, '--dry-run'], { env: { ...process.env, PRICE_SOURCE: 'fixture', FIXTURE_FILE: join(dir, 'fx.json'), RUN_DATE: '2026-12-28', NTFY_TOPIC: '', BUCHE_ERTRAEGE: env }, encoding: 'utf8' });
    return { once, r };
  };
  const on = go('1');
  const out = on.once();
  assert.match(out, /Neu: ZURN: Dividende gebucht/);
  assert.doesNotMatch(out, /195/);
  assert.equal(on.r('journal.json').entries.length, 1);
  assert.equal(on.r('journal.json').extra, 1);
  assert.equal(on.r('depot.json').depots[0].cashChf, 1195);
  assert.doesNotMatch(on.once(), /gebucht/);
  assert.equal(on.r('depot.json').depots[0].cashChf, 1195);
  const off = go('');
  assert.match(off.once(), /in der App bestätigen/);
  assert.equal(off.r('journal.json').entries.length, 0);
  assert.equal(off.r('prices/latest.json').expected[0].due, true);
  assert.doesNotMatch(off.once(), /Neu:/);
});

test('Workflow der Vorlage: Buchen und Speichern des Journals gehören zusammen', () => {
  const y = readFileSync(new URL('../vorlage/market-data/.github/workflows/daily-check.yml', import.meta.url), 'utf8');
  assert.match(y, /BUCHE_ERTRAEGE: '1'/);
  assert.match(y, /git add .*journal\.json/);
});
