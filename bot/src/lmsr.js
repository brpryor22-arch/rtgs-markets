/* Exact LMSR parity with index.html and schema.sql. */

export function prices(q, b) {
  const m = Math.max(...q);
  const e = q.map(x => Math.exp((x - m) / b));
  const s = e.reduce((a, x) => a + x, 0);
  return e.map(x => x / s);
}

export function qFromProbs(p, b) {
  return p.map(x => b * Math.log(Math.max(x, 0.005)));
}

export function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export function money(n) {
  return (n < 0 ? '-' : '') + '$' + Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

export function money0(n) {
  return (n < 0 ? '-' : '') + '$' + Math.abs(Math.round(n)).toLocaleString('en-US');
}

export function cents(p) {
  if (p > 0 && p < 0.005) return '<1c';
  if (p < 1 && p > 0.995) return '>99c';
  return Math.round(p * 100) + 'c';
}

export function pct(p) {
  return Math.round(p * 100) + '%';
}

export function buildMarketDoc({ title, cat = 'props', outcomes = ['Yes', 'No'], probs, b = 250, rules = '', closesAt = null, outcomeSource = null }) {
  const cleanOuts = outcomes.map(o => String(o).trim()).filter(Boolean);
  if (cleanOuts.length < 2) throw new Error('Market needs at least 2 outcomes.');
  let p = Array.isArray(probs) && probs.length === cleanOuts.length
    ? probs.map(x => Math.max(0.01, Math.min(0.99, Number(x) || 1 / cleanOuts.length)))
    : Array(cleanOuts.length).fill(1 / cleanOuts.length);
  const sum = p.reduce((a, x) => a + x, 0);
  p = p.map(x => x / sum);

  const liq = [150, 250, 400].includes(Number(b)) ? Number(b) : 250;
  const q = qFromProbs(p, liq);
  const now = Date.now();
  const doc = {
    id: uid(),
    title: String(title).trim(),
    cat: ['team', 'season', 'monthly', 'props'].includes(cat) ? cat : 'props',
    outcomes: cleanOuts,
    b: liq,
    q,
    status: 'open',
    winner: null,
    createdAt: now,
    closesAt: Number.isFinite(closesAt) ? closesAt : null,
    rules: String(rules || '').trim(),
    volume: 0,
    trades: 0,
    history: [{ t: now, p: prices(q, liq) }]
  };
  if (outcomeSource === 'teams' || outcomeSource === 'players') {
    doc.outcomeSource = outcomeSource;
  }
  return doc;
}
