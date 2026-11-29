import { MECHANISMS } from '../../dist/mechanisms.mjs';
import { numbers } from '../text.mjs';

// An impact spec says: "this bill changes mechanism M to these parameters". It is only shown to people if
// every parameter, condition and flag is backed by a quote that appears verbatim in the bill's own text
// (Legislative Counsel's Digest, abstracts, or attached official analyses) and every number is in its quote.

export function billText(bill) {
  return [...(bill.digest ?? []), ...(bill.analyses ?? []).map(a => a.text)].join('\n');
}

export function normalizeQuote(s) {
  return String(s).toLowerCase()
    .replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/[–—−]/g, '-')
    .replace(/\s+/g, ' ').trim();
}

export function validateImpactSpec(spec, bill) {
  const errors = [];
  const m = MECHANISMS[spec?.mechanism];
  if (!m) return { ok: false, errors: ['unknown_mechanism'] };
  const text = normalizeQuote(billText(bill));
  // Sentences that describe what the bill does, as opposed to what existing law already says.
  const proposalSentences = [...(bill.digest ?? []), ...(bill.analyses ?? []).map(a => a.text)]
    .map(normalizeQuote).filter(t => /\bwould\b|\bthis bill\b/.test(t) && !/^existing law\b/.test(t));
  const quotes = spec.quotes && typeof spec.quotes === 'object' ? spec.quotes : {};
  const quoted = (key) => {
    const q = quotes[key];
    if (typeof q !== 'string' || q.trim().length < 8) { errors.push(`${key}: missing quote`); return null; }
    if (!text.includes(normalizeQuote(q))) { errors.push(`${key}: quote not found in bill text`); return null; }
    if (!proposalSentences.some(t => t.includes(normalizeQuote(q)))) { errors.push(`${key}: quote describes existing law, not the bill's change`); return null; }
    return q;
  };
  const checkNumber = (key, value, def) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) { errors.push(`${key}: not a number`); return; }
    if (value < def.min || value > def.max) errors.push(`${key}: out of range`);
    const q = quoted(key);
    if (q && !numbers(q).has(String(value))) errors.push(`${key}: ${value} does not appear in its quote`);
  };
  const params = spec.params ?? {};
  for (const [key, def] of Object.entries(m.params)) checkNumber(key, params[key], def);
  for (const key of Object.keys(params)) if (!m.params[key]) errors.push(`${key}: unknown parameter`);
  for (const [key, value] of Object.entries(spec.conditions ?? {})) {
    if (!m.conditions?.[key]) { errors.push(`${key}: unknown condition`); continue; }
    checkNumber(key, value, m.conditions[key]);
  }
  for (const [key, value] of Object.entries(spec.flags ?? {})) {
    if (!m.flags?.[key]) { errors.push(`${key}: unknown flag`); continue; }
    if (typeof value !== 'boolean') { errors.push(`${key}: flag must be true or false`); continue; }
    if (value) quoted(key);
  }
  const base = m.baseline.params;
  if (!errors.length && Object.keys(m.params).every(k => params[k] === base[k]) && !Object.values(spec.flags ?? {}).some(Boolean))
    errors.push('no_change_from_current_law');
  return { ok: errors.length === 0, errors };
}

// Specs exposed to the browser: validated, with provenance, never including model reasoning.
export function publicSpec(spec, bill) {
  const m = MECHANISMS[spec.mechanism];
  return {
    mechanism: spec.mechanism,
    label: m.label,
    params: spec.params,
    conditions: spec.conditions ?? {},
    flags: spec.flags ?? {},
    quotes: spec.quotes,
    extractedBy: spec.extractedBy,
    reviewed: spec.reviewed === true,
    baselineEvidenceId: m.baseline.evidenceId,
    sourceUrl: bill.url,
  };
}
