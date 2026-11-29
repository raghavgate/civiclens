// Bills and personal impact. The profile lives only in this page (and, if the visitor opts in, this browser's
// localStorage). Bill data is fetched from the server with no profile attached; estimates are computed here.
import { computeImpact, MECHANISMS, usd } from './mechanisms.mjs';

const $ = id => document.getElementById(id);
const esc = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = u => (/^https:\/\//.test(u ?? '') ? u : '#');
const STORE_KEY = 'civiclens.profile.v1';
const STATUS = {
  introduced: ['Introduced', 'pending'], in_committee: ['In committee', 'pending'], passed_chamber: ['Passed one house', 'pending'],
  enrolled: ['Sent to the Governor', 'pending'], chaptered: ['Signed into law', 'law'], vetoed: ['Vetoed', 'dead'], failed: ['Did not pass', 'dead'],
};
const NUMERIC = new Set(['monthlyRent', 'assessedValue', 'localRate', 'cpi']);

let bills = [], filter = '', profile = {};

function readForm() {
  const form = $('profileForm'), p = {};
  for (const el of form.elements) {
    if (!el.name || el.name === 'remember') continue;
    p[el.name] = NUMERIC.has(el.name) ? (el.value === '' ? null : Number(el.value)) : el.value;
  }
  return p;
}
function persist(p) {
  try {
    if ($('profileForm').elements.remember.checked) localStorage.setItem(STORE_KEY, JSON.stringify(p));
    else localStorage.removeItem(STORE_KEY);
  } catch { /* storage unavailable: keep in memory only */ }
}
function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null');
    if (!saved) return;
    const form = $('profileForm');
    for (const [k, v] of Object.entries(saved)) if (form.elements[k] && v != null) form.elements[k].value = v;
    form.elements.remember.checked = true;
  } catch { /* ignore */ }
}
function toggleFields() {
  const tenure = $('profileForm').elements.tenure.value;
  document.querySelectorAll('#profileForm [data-for]').forEach(el => { el.hidden = Boolean(tenure) && el.dataset.for !== tenure; });
}

function impactBlock(spec, bill) {
  const r = computeImpact(spec, profile);
  const past = bill.status === 'failed' || bill.status === 'vetoed';
  const quotes = Object.entries(spec.quotes ?? {}).map(([k, q]) => `<li><span class="qk">${esc(k)}</span> “${esc(q)}”</li>`).join('');
  const badge = spec.reviewed ? '' : '<span class="unreviewed" title="Extracted automatically from the bill text and checked against it, but not reviewed by a person">auto-extracted</span>';
  const head = `<div class="impacthead"><b>${esc(spec.label)}</b>${badge}</div>`;
  const body = r.applies
    ? `<div class="impactsum ${esc(r.direction)}">${past ? 'Would have meant: ' : 'If passed: '}${esc(r.summary)}</div>
       <ul class="impactlines">${r.lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul>
       <div class="small">Assumes: ${r.assumptions.map(esc).join(' · ')}</div>`
    : `<div class="impactna">${esc(r.reason)}</div>`;
  return `<div class="impact">${head}${body}<details class="why"><summary>Why we read the bill this way</summary><ul>${quotes}</ul>
    <a href="${esc(safeUrl(spec.sourceUrl))}" target="_blank" rel="noopener">Bill text ↗</a></details></div>`;
}

function card(bill) {
  const [label, tone] = STATUS[bill.status] ?? [bill.status, 'pending'];
  const impacts = bill.impacts.length
    ? bill.impacts.map(s => impactBlock(s, bill)).join('')
    : `<div class="impactna">Not modeled yet. ${esc((bill.digest ?? [])[0] ?? '')}</div>`;
  return `<article class="billcard" id="bill-${esc(bill.identifier.replace(/\s+/g, ''))}">
    <div class="billtop"><span class="billid">${esc(bill.identifier)}</span><span class="status ${tone}">${esc(label)}</span><span class="small">${esc(bill.domain)} · ${esc(bill.session.slice(0, 4))}–${esc(bill.session.slice(6, 8) || bill.session.slice(4))}</span></div>
    <h3>${esc(bill.title)}</h3>
    <div class="small">Last action ${esc(bill.latestAction?.date ?? '')}: ${esc(bill.latestAction?.description ?? '')}</div>
    ${impacts}
  </article>`;
}

function render() {
  const shown = bills.filter(b => !filter || b.domain === filter);
  $('billList').innerHTML = shown.length ? shown.map(card).join('') : '<p class="small">No tracked bills in this area yet.</p>';
}

async function load() {
  try {
    const res = await fetch('api/bills');
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    bills = data.bills;
    const m = data.meta;
    $('billsMeta').textContent = m.source === 'openstates'
      ? `Tracking California bills from Open States${m.lastRefresh ? `, updated ${new Date(m.lastRefresh).toLocaleString()}` : ''}. Bills with an estimate are listed first.`
      : 'Showing reviewed example bills from the 2025–26 session. Live tracking of new bills turns on when the server has an Open States key.';
  } catch {
    $('billsMeta').textContent = 'Bill tracking needs the CivicLens server, which is not reachable from this page.';
    bills = [];
  }
  render();
}

export function focusBill(identifier) {
  const el = document.getElementById(`bill-${identifier.replace(/\s+/g, '').toUpperCase()}`);
  if (!el) return false;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1600);
  return true;
}

if ($('bills')) {
  restore();
  profile = readForm();
  toggleFields();
  $('profileForm').addEventListener('input', () => { profile = readForm(); toggleFields(); persist(profile); render(); });
  $('profileForm').addEventListener('submit', e => e.preventDefault());
  document.querySelectorAll('.billfilters button').forEach(b => b.addEventListener('click', () => {
    filter = b.dataset.domain;
    document.querySelectorAll('.billfilters button').forEach(x => x.classList.toggle('active', x === b));
    render();
  }));
  load();
  // Questions that name a bill ("how would AB 1157 affect me?") jump to its card.
  window.addEventListener('civiclens:question', e => {
    const m = String(e.detail ?? '').match(/\b(AB|SB|ACA|SCA)\s?(\d{1,4})\b/i);
    if (m) setTimeout(() => focusBill(`${m[1]}${m[2]}`), 600);
  });
}
export { MECHANISMS, usd };
