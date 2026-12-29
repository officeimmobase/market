// Erträge: Dividenden, Coupons, Zinsen und zurückerstattete Verrechnungssteuer (VST).
// Reine Funktionen, laufen im Browser und in Node.
//
// Journal-Eintrag: { id, kind: 'dividend', type, date, depotId, symbol, netChf, withholdingChf, vst,
//                    auto, estimated, exDate, cancelled, toCash }
//   type       'dividend' (Standard, auch ältere Einträge ohne type) | 'coupon' | 'interest' | 'vst_refund'
//   vst        true: der Abzug ist Schweizer Verrechnungssteuer und kommt später zurück
//   estimated  true: Betrag vom Prüflauf gerechnet, noch nicht mit dem Bankbeleg verglichen
//   cancelled  true: storniert, zählt nirgends mit, verhindert aber eine erneute Buchung
//   toCash     false: nur nachgetragen, hat Barbestand und Reinvestitions-Topf nicht verändert
//
// Strukturiertes Produkt an der Position: product: { isin, nominal, couponPct, interestPct, vstPct,
//   conditional, maturity, coupons: [{ date, pct }], autoFrom, backfill }  (siehe docs/STRUKTURIERTE-PRODUKTE.md)

import { applyDividend, basisOf, basisMap, fxRate, posKey } from './portfolio.js';

export const INCOME_TYPES = { dividend: 'Dividende', coupon: 'Coupon', interest: 'Zins', vst_refund: 'VST-Rückerstattung' };

const known = (x) => typeof x === 'number' && Number.isFinite(x);
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const DAY = 86400000;
const addDays = (iso, n) => new Date(Date.parse(iso) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

function addBusinessDays(iso, n) {
  let d = iso;
  while (n > 0) {
    d = addDays(d, 1);
    const wd = new Date(d).getUTCDay();
    if (wd !== 0 && wd !== 6) n--;
  }
  return d;
}

// Üblicher Abzug bei der Gutschrift und übliche Frist vom Ex-Datum bis zur Zahlung, nach Börsenplatz.
// Beides sind Schätzungen; der Satz ist pro Position über withholdingPct änderbar.
// USA: 15 % Quellensteuer plus 15 % zusätzlicher Steuerrückbehalt der Schweizer Bank.
const MARKETS = {
  SW: { pct: 35, vst: true, bdays: 2 },
  US: { pct: 30, days: 14 },
  TO: { pct: 25, days: 14 },
  V: { pct: 25, days: 14 },
  L: { pct: 0, days: 28 },
  AX: { pct: 15, days: 28 },
  DE: { pct: 26.375, bdays: 3 },
  F: { pct: 26.375, bdays: 3 },
  PA: { pct: 25, bdays: 2 },
  AS: { pct: 15, bdays: 3 },
  MI: { pct: 26, bdays: 2 },
  MC: { pct: 19, bdays: 2 },
};

function marketOf(p) {
  const y = p.yahoo || p.symbol;
  const i = y.lastIndexOf('.');
  return i < 0 ? 'US' : y.slice(i + 1).toUpperCase();
}

/**
 * Steuerabzug einer Dividende: { pct, vst, known }. known = false: Börsenplatz ohne hinterlegten Satz.
 * ETF und Fonds an Schweizer Börsen haben ihr Domizil meist im Ausland, darum dort ohne Abzug.
 */
export function dividendTax(p) {
  const m = MARKETS[marketOf(p)];
  const fund = p.type === 'ETF' || p.type === 'Fonds';
  if (known(p.withholdingPct)) return { pct: p.withholdingPct, vst: !!m?.vst && p.withholdingPct > 0, known: true };
  if (!m) return { pct: 0, vst: false, known: false };
  if (fund && marketOf(p) !== 'US') return { pct: 0, vst: false, known: true };
  return { pct: m.pct, vst: !!m.vst, known: true };
}

/** Geschätzter Zahltag einer Dividende. */
export function estimatedPayDate(p, exDate) {
  const m = MARKETS[marketOf(p)] || { days: 14 };
  if (m.bdays) return addBusinessDays(exDate, m.bdays);
  return addDays(exDate, p.type === 'ETF' ? 5 : m.days);
}

/** Stückzahl unmittelbar vor dem Datum: spätere Käufe zählen nicht, spätere Verkäufe schon. */
export function sharesBefore(p, journal, date) {
  let n = p.shares;
  for (const e of journal?.entries || []) {
    if (e.kind !== 'trade' || e.symbol !== p.symbol || e.depotId !== p.depotId || !(e.date >= date)) continue;
    n += e.side === 'buy' ? -e.shares : e.shares;
  }
  return round(n, 6);
}

/** Zahltermine eines Produkts, älteste zuerst. */
export function couponsOf(p) {
  return (p.product?.coupons || []).filter((c) => c?.date && c.pct > 0).sort((a, b) => a.date.localeCompare(b.date));
}

/** Betrag eines Coupons in Originalwährung: { gross, withheld, net, vst }. pct = Prozent des Nominals. */
export function couponAmount(p, pct, shares) {
  const pr = p.product;
  const gross = (shares * (pr.nominal || 100) * pct) / 100;
  // VST fällt nur auf dem Zinsteil an, nicht auf der Optionsprämie.
  const interest = known(pr.interestPct) && pr.couponPct > 0 ? Math.min(pr.interestPct / pr.couponPct, 1) : 1;
  const withheld = (gross * interest * (pr.vstPct || 0)) / 100;
  return { gross, withheld, net: gross - withheld, vst: withheld > 0 };
}

/** Nächster Coupon nach today: { date, gross, net, currency, conditional } oder null. */
export function nextCoupon(p, today) {
  const c = couponsOf(p).find((x) => x.date > today);
  if (!c || !known(p.shares)) return null;
  return { date: c.date, currency: p.currency, conditional: !!p.product.conditional, ...couponAmount(p, c.pct, p.shares) };
}

/** Welche Termine sind durch Journal-Einträge schon abgedeckt? Rückgabe: Set der Termine. */
function coveredDates(entries, dates, type) {
  const done = new Set();
  for (const e of entries) {
    if (e.exDate) {
      // Die Kursquelle verschiebt Ex-Daten gelegentlich um ein paar Tage.
      const hit = dates.filter((d) => Math.abs(daysBetween(e.exDate, d)) <= 4).sort((a, b) => Math.abs(daysBetween(e.exDate, a)) - Math.abs(daysBetween(e.exDate, b)))[0];
      if (hit) done.add(hit);
      continue;
    }
    if (!e.date) continue;
    // Von Hand erfasst: gehört zur letzten Dividende davor bzw. zum nächstgelegenen Coupontermin.
    const hit = type === 'coupon'
      ? dates.filter((d) => Math.abs(daysBetween(d, e.date)) <= 10).sort((a, b) => Math.abs(daysBetween(a, e.date)) - Math.abs(daysBetween(b, e.date)))[0]
      : dates.filter((d) => d <= e.date && daysBetween(d, e.date) <= 60).at(-1);
    if (hit) done.add(hit);
  }
  return done;
}

const typeOf = (e) => e.type || 'dividend';

/**
 * Bucht fällige Dividenden und Coupons und listet die erwarteten.
 * dividends: { Kürzel: { currency, items: [{ date (Ex-Datum), amount (brutto pro Stück) }] } }
 * previousExpected: erwartete Zahlungen des letzten Laufs (für inzwischen verkaufte Titel).
 * canBook = false: nichts buchen, Fälliges bleibt mit due = true zum Bestätigen in der Liste.
 * Rückgabe: { depot, entries (neue Journal-Einträge), expected, changed (depot.json geändert) }
 */
export function bookIncome({ depot, journal, dividends = {}, fx = {}, previousExpected = [], today, canBook = true, now = new Date().toISOString() }) {
  let changed = false;
  // Beim ersten Lauf eines Depots: höchstens einen Monat zurückgreifen.
  const firstStart = (id) => {
    const start = depot.positions.filter((p) => p.depotId === id && p.startDate).map((p) => p.startDate).sort()[0] || today;
    const min = addDays(today, -31);
    return start < min ? min : start;
  };
  // Zahlungen bis zum letzten Eintragen des Barbestands sind darin schon enthalten.
  const cashSet = (id) => (journal?.entries || []).filter((e) => e.kind === 'depot_change' && e.depotId === id && e.date).map((e) => e.date).sort().at(-1) || today;
  let dp = {
    ...depot,
    depots: depot.depots.map((x) => {
      if (x.autoIncomeFrom || x.autoIncome === false || !depot.positions.some((p) => p.depotId === x.id)) return x;
      changed = true;
      return { ...x, autoIncomeFrom: firstStart(x.id), cashIncludesUntil: cashSet(x.id) };
    }),
    positions: depot.positions.map((p) => {
      if (!p.product || p.product.autoFrom) return p;
      changed = true;
      return { ...p, product: { ...p.product, autoFrom: today } };
    }),
  };
  const depots = new Map(dp.depots.map((x) => [x.id, x]));
  const byPos = (p, type) => (journal?.entries || []).filter((e) => e.kind === 'dividend' && typeOf(e) === type && e.depotId === p.depotId && e.symbol === p.symbol);
  const items = [];

  const add = (p, type, date, payDate, shares, gross, withheld, currency, extra) => {
    const rate = fxRate(fx, currency);
    items.push({
      id: `e_${p.depotId}_${p.symbol}_${date}_${type}`,
      type,
      depotId: p.depotId,
      symbol: p.symbol,
      exDate: date,
      payDate,
      shares,
      currency,
      gross: round(gross),
      grossChf: rate ? round(gross * rate) : null,
      withholdingChf: rate ? round(withheld * rate) : null,
      netChf: rate ? round((gross - withheld) * rate) : null,
      ...extra,
    });
  };

  for (const p of dp.positions) {
    const d = depots.get(p.depotId);
    if (!d || d.autoIncome === false || !known(p.shares)) continue;
    const owned = p.openedAt || p.startDate || null;

    if (p.product) {
      const all = couponsOf(p);
      const covered = coveredDates(byPos(p, 'coupon'), all.map((c) => c.date), 'coupon');
      const next = all.find((c) => c.date > today)?.date;
      for (const c of all) {
        const past = c.date <= p.product.autoFrom;
        if (covered.has(c.date) || (c.date > today && c.date !== next)) continue;
        if (past && !(p.product.backfill && p.openedAt)) continue;
        if (owned && c.date <= owned) continue;
        const shares = sharesBefore(p, journal, c.date);
        if (!(shares > 0)) continue;
        const a = couponAmount(p, c.pct, shares);
        add(p, 'coupon', c.date, c.date, shares, a.gross, a.withheld, p.currency, { vst: a.vst, ...(p.product.conditional ? { confirm: true } : {}), ...(past ? { toCash: false } : {}) });
      }
      continue;
    }

    const src = dividends[p.symbol];
    const evs = (src?.items || []).filter((e) => e.date <= today && e.amount > 0);
    const covered = coveredDates(byPos(p, 'dividend'), evs.map((e) => e.date), 'dividend');
    for (const e of evs) {
      if (covered.has(e.date) || e.date < d.autoIncomeFrom || !owned || e.date <= owned) continue;
      const shares = sharesBefore(p, journal, e.date);
      if (!(shares > 0)) continue;
      const tax = dividendTax(p);
      const gross = shares * e.amount;
      const payDate = estimatedPayDate(p, e.date);
      add(p, 'dividend', e.date, payDate, shares, gross, (gross * tax.pct) / 100, src.currency || p.currency, { taxPct: tax.pct, vst: tax.vst && tax.pct > 0, ...(tax.known ? {} : { taxUnknown: true }), ...(d.cashIncludesUntil && payDate <= d.cashIncludesUntil ? { toCash: false } : {}) });
    }
  }

  // Nach dem Ex-Datum verkauft: die Zahlung kommt trotzdem noch.
  const keys = new Set(dp.positions.map(posKey));
  for (const x of previousExpected || []) {
    if (keys.has(posKey(x)) || !depots.has(x.depotId) || depots.get(x.depotId).autoIncome === false) continue;
    // Künftige Coupons gehören dem neuen Besitzer.
    if (x.type === 'coupon' && !x.due && x.exDate > today) continue;
    if (x.type === 'coupon' && (journal?.entries || []).some((e) => e.kind === 'trade' && e.side === 'sell' && e.depotId === x.depotId && e.symbol === x.symbol && e.date < x.exDate)) continue;
    if (coveredDates(byPos(x, x.type), [x.exDate], x.type).size) continue;
    items.push(x);
  }

  const entries = [];
  const expected = [];
  for (const { due, ...x } of items.sort((a, b) => a.payDate.localeCompare(b.payDate))) {
    const isDue = x.payDate <= today;
    if (isDue && canBook && !x.confirm && x.netChf > 0) {
      const r = bookExpected(dp, x, now);
      dp = r.depot;
      entries.push(r.entry);
      changed = true;
    } else expected.push(isDue ? { ...x, due: true } : x);
  }
  return { depot: dp, entries, expected, changed };
}

/** Bucht eine erwartete Zahlung: { depot, entry }. netChf/withholdingChf/date überschreiben die Schätzung. */
export function bookExpected(depot, x, now = new Date().toISOString(), over = null) {
  const v = { netChf: x.netChf, withholdingChf: x.withholdingChf, date: x.payDate, note: '', ...(over || {}) };
  const toCash = x.toCash !== false;
  const r = applyDividend(depot, { depotId: x.depotId, netChf: v.netChf, toCash });
  return {
    depot: r.depot,
    entry: {
      id: x.id,
      kind: 'dividend',
      type: x.type,
      date: v.date,
      at: now,
      depotId: x.depotId,
      symbol: x.symbol,
      netChf: round(v.netChf),
      withholdingChf: v.withholdingChf,
      ...(x.vst ? { vst: true } : {}),
      auto: true,
      ...(over ? {} : { estimated: true }),
      exDate: x.exDate,
      shares: x.shares,
      gross: x.gross,
      currency: x.currency,
      note: v.note,
      ...(toCash ? {} : { toCash: false }),
      ...(toCash && r.cashAfter != null ? { cashAfterChf: r.cashAfter } : {}),
      poolAfterChf: r.poolAfter,
    },
  };
}

/** Hält fest, dass eine erwartete Zahlung nicht kam (z.B. Coupon mit nicht erfüllter Bedingung). */
export function skippedEntry(x, now = new Date().toISOString()) {
  return { id: x.id, kind: 'dividend', type: x.type, date: x.payDate, at: now, depotId: x.depotId, symbol: x.symbol, netChf: 0, withholdingChf: null, auto: true, exDate: x.exDate, cancelled: true, note: 'nicht bezahlt' };
}

/**
 * Korrigiert oder storniert einen gebuchten Ertrag und führt Barbestand und Topf um die Differenz nach.
 * change: { netChf, withholdingChf, vst, date, note } oder { cancelled: true }. Rückgabe { depot, entry }.
 */
export function correctIncome(depot, entry, change, now = new Date().toISOString()) {
  if (entry.cancelled) throw new Error('Der Eintrag ist schon storniert.');
  const net = change.cancelled ? 0 : Number(change.netChf);
  if (!change.cancelled && !(net > 0)) throw new Error('Der Betrag muss positiv sein.');
  const delta = round(net - entry.netChf);
  const depots = depot.depots.map((x) =>
    x.id !== entry.depotId || entry.toCash === false
      ? x
      : { ...x, cashChf: known(x.cashChf) ? round(x.cashChf + delta) : x.cashChf, dividendPoolChf: Math.max(round((x.dividendPoolChf || 0) + delta), 0) },
  );
  const { estimated, cashAfterChf, poolAfterChf, ...rest } = entry;
  const after = change.cancelled ? { ...rest, netChf: 0, withholdingChf: null, cancelled: true, cancelledNetChf: entry.netChf } : { ...rest, ...change, netChf: round(net) };
  return { depot: { ...depot, depots }, entry: { ...after, editedAt: now } };
}

const valid = (e) => e.kind === 'dividend' && !e.cancelled && known(e.netChf);

/** Erträge nach Art für ein Jahr ('YYYY') oder insgesamt (null), plus noch ausstehende VST. */
export function incomeByType(journal, { depotIds = null, year = null } = {}) {
  const r = { dividend: 0, coupon: 0, interest: 0, vst_refund: 0, totalChf: 0, vstOpenChf: 0 };
  for (const e of journal?.entries || []) {
    if (!valid(e) || (depotIds && !depotIds.includes(e.depotId))) continue;
    const t = typeOf(e);
    if (t === 'vst_refund') r.vstOpenChf -= e.netChf;
    else if (e.vst && known(e.withholdingChf)) r.vstOpenChf += e.withholdingChf;
    if (year && !e.date?.startsWith(year)) continue;
    r[t] = (r[t] || 0) + e.netChf;
    r.totalChf += e.netChf;
  }
  for (const k of Object.keys(r)) r[k] = round(r[k]);
  r.vstOpenChf = Math.max(r.vstOpenChf, 0);
  return r;
}

/**
 * Ab wann zählen Verkäufe und Gebühren eines Depots mit Basis Startkurs?
 * Ab dem frühesten Stichtag bzw. ersten in der App erfassten Trade, nach einem Neustart des Depots ab diesem.
 */
function startOf(rows, entries, depotId) {
  const own = entries.filter((e) => e.depotId === depotId && e.date);
  const dates = [...rows.filter((r) => r.depotId === depotId && r.startDate).map((r) => r.startDate), ...own.filter((e) => e.kind === 'trade' && !e.backfilled).map((e) => e.date)];
  const restart = own.filter((e) => e.kind === 'depot_change' && e.action === 'Neustart').sort((a, b) => (a.at || a.date).localeCompare(b.at || b.date)).at(-1);
  return { from: dates.sort()[0] || null, restart };
}

/** Realisiertes Ergebnis eines Verkaufs passend zur Basis des Depots, oder null. */
function realizedOf(e, basis) {
  if (e.realizedByBasis) return known(e.realizedByBasis[basis]) ? e.realizedByBasis[basis] : null;
  // Ältere und nachgetragene Einträge kennen nur eine Basis. Ein Gewinn ab Einstand gehört nicht in ein Depot ab Startkurs.
  if (!known(e.realizedChf) || (basis === 'start' && e.realizedBasis === 'cost')) return null;
  return e.realizedChf;
}

/**
 * Ergänzt eine Bewertung aus valuate() um erhaltene Zahlungen, Ergebnisse aus Verkäufen und Gebühren:
 * Zeilen: incomeChf, realizedChf (Teilverkäufe), returnChf (Kurs + Zahlungen + Verkäufe), returnPct.
 * Summe: incomeChf und realizedChf (auch verkaufter Titel), feesChf (Betrag der Gebühren, positiv), returnChf, returnPct.
 * Zahlungen vor dem Bezugsdatum einer Position zählen nicht, weil auch ihr Kursgewinn erst dort beginnt.
 * Kauf- und Verkaufsgebühren der erfassten Trades stecken schon in Einstand bzw. realisiertem Ergebnis.
 * Die Regeln rechnen bewusst weiter nur mit dem Kurs.
 */
export function withIncome(v, journal, depots, depotIds = null) {
  const bm = basisMap(depots);
  const entries = journal?.entries || [];
  const sum = new Map();
  let total = 0;
  const since = new Map(v.rows.map((r) => [posKey(r), basisOf(r, bm.get(r.depotId) || 'start').since]));
  for (const e of entries) {
    if (!valid(e) || (depotIds && !depotIds.includes(e.depotId))) continue;
    const k = e.symbol ? posKey(e) : null;
    const from = k ? since.get(k) : null;
    if (from && e.date < from) continue;
    total += e.netChf;
    if (k) sum.set(k, (sum.get(k) || 0) + e.netChf);
  }

  const starts = new Map();
  const counts = (e) => {
    if (bm.get(e.depotId) !== 'start') return true;
    if (!starts.has(e.depotId)) starts.set(e.depotId, startOf(v.rows, entries, e.depotId));
    const { from, restart } = starts.get(e.depotId);
    if (from && e.date < from) return false;
    return !restart || e.date > restart.date || (e.date === restart.date && (e.at || '') >= (restart.at || ''));
  };
  const sold = new Map();
  let realizedTotal = 0;
  let fees = 0;
  for (const e of entries) {
    const sale = e.kind === 'trade' && e.side === 'sell';
    const fee = e.kind === 'fee' && !e.cancelled && known(e.amountChf);
    // Einträge gelöschter Depots zählen nicht; ältere Trades ohne Depot gehören ins erste.
    const depotId = e.depotId || depots?.[0]?.id;
    if ((!sale && !fee) || !e.date || !bm.has(depotId) || (depotIds && !depotIds.includes(depotId)) || !counts({ ...e, depotId })) continue;
    if (fee) {
      fees += e.amountChf;
      continue;
    }
    const res = realizedOf(e, bm.get(depotId));
    if (res == null) continue;
    realizedTotal += res;
    const k = posKey({ depotId, symbol: e.symbol });
    // Nach einem Rückkauf gehört ein früherer Verkauf nur noch ins Total.
    if (!since.has(k) || (since.get(k) && e.date < since.get(k))) continue;
    const s = sold.get(k) || { realized: 0, basis: 0 };
    s.realized += res;
    if (known(e.amountChf)) s.basis += Math.max(e.amountChf - (e.feesChf || 0) - res, 0);
    sold.set(k, s);
  }

  const rows = v.rows.map((r) => {
    const incomeChf = round(sum.get(posKey(r)) || 0);
    const s = sold.get(posKey(r)) || { realized: 0, basis: 0 };
    const realizedChf = round(s.realized);
    // Prozent nach Teilverkäufen: gemessen an der Basis der verkauften und der verbliebenen Stücke.
    const base = r.basisChf > 0 ? r.basisChf + s.basis : 0;
    const returnPct = r.pnlPct == null ? null : base ? (r.pnlPct * r.basisChf + (incomeChf + realizedChf) * 100) / base : r.pnlPct;
    return { ...r, incomeChf, realizedChf, returnChf: r.pnlChf != null ? r.pnlChf + incomeChf + realizedChf : null, returnPct };
  });
  const returnChf = v.pnlChf + total + realizedTotal - fees;
  return { ...v, rows, incomeChf: round(total), realizedChf: round(realizedTotal), feesChf: round(fees), returnChf, returnPct: v.costTotalChf ? (returnChf / v.costTotalChf) * 100 : null };
}
