import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { toBillRecord } from './openstates.mjs';
import { validateImpactSpec, publicSpec, billText } from './specs.mjs';
import { MECHANISMS } from '../../dist/mechanisms.mjs';
import { INSTRUCTION_LIKE } from '../text.mjs';

export const TRACKED_QUERIES = {
  housing: ['rent increase', 'tenant protection', 'eviction'],
  tax: ["homeowners' exemption", 'property tax', "renter's credit"],
  healthcare: ['health care coverage', 'Covered California', 'Medi-Cal'],
};
const MODELED_DOMAINS = new Set(Object.values(MECHANISMS).map(m => m.domain));
const STATUS_ORDER = { enrolled: 0, passed_chamber: 1, in_committee: 2, introduced: 3, chaptered: 4, vetoed: 5, failed: 6 };

export function loadSnapshot(path = fileURLToPath(new URL('../../corpus/ca/bills.json', import.meta.url))) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  for (const bill of raw.bills) for (const spec of bill.impacts) {
    const { ok, errors } = validateImpactSpec(spec, bill);
    if (!ok) throw new Error(`Invalid curated spec for ${bill.identifier}: ${errors.join('; ')}`);
  }
  return raw;
}

export function createBillStore({
  snapshot = loadSnapshot(), client = null, provider = null, queries = TRACKED_QUERIES, log = () => {},
  extractLimit = 10, maxPages = 2, cachePath = null, today = () => new Date().toISOString().slice(0, 10),
} = {}) {
  const bills = new Map(snapshot.bills.map(b => [b.id, { ...b, source: 'snapshot' }]));
  const attempted = new Map();
  const meta = { source: client ? 'openstates' : 'snapshot', snapshotVersion: snapshot.snapshotVersion, lastRefresh: null, sessions: [], error: null, extracted: 0, rejectedSpecs: 0 };

  if (cachePath) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, 'utf8'));
      for (const b of cached.bills ?? []) if (b.source === 'openstates') bills.set(b.id, b);
      meta.lastRefresh = cached.lastRefresh ?? null;
    } catch { /* no cache yet */ }
  }

  async function extract(bill) {
    if (!provider?.extractImpacts || !MODELED_DOMAINS.has(bill.domain) || !bill.digest.length) return;
    if (attempted.get(bill.id) === bill.updatedAt) return;
    attempted.set(bill.id, bill.updatedAt);
    let proposed = [];
    try { proposed = (await provider.extractImpacts({ bill, text: billText(bill), mechanisms: MECHANISMS })) ?? []; }
    catch (err) { log({ event: 'extract_error', bill: bill.id, error: err.message.slice(0, 120) }); return; }
    const kept = [];
    for (const spec of proposed) {
      const { ok, errors } = validateImpactSpec(spec, bill);
      if (ok) kept.push({ ...spec, extractedBy: 'model', reviewed: false });
      else { meta.rejectedSpecs++; log({ event: 'spec_rejected', bill: bill.id, mechanism: spec?.mechanism, errors }); }
    }
    bill.impacts = kept;
    meta.extracted++;
  }

  async function refresh() {
    if (!client) return meta;
    try {
      const sessions = (await client.sessions('ca')).slice(0, 2);
      meta.sessions = sessions.map(s => ({ identifier: s.identifier, name: s.name, start: s.start_date, end: s.end_date }));
      let budget = extractLimit;
      for (const session of sessions) {
        const ended = Boolean(session.end_date && session.end_date < today());
        for (const list of Object.values(queries)) for (const q of list) {
          for (let page = 1; page <= maxPages; page++) {
            const res = await client.searchBills({ jurisdiction: 'ca', session: session.identifier, q, page });
            for (const os of res.results ?? []) {
              const record = toBillRecord(os, { sessionEnded: ended, retrievedAt: today() });
              if (!record.domain) continue;
              // Digest text is data. Drop any sentence that addresses a model rather than describing law.
              record.digest = record.digest.filter(s => !INSTRUCTION_LIKE.test(s));
              const existing = bills.get(record.id);
              if (existing?.source === 'snapshot') { bills.set(record.id, { ...existing, status: record.status, latestAction: record.latestAction, openstatesUrl: record.openstatesUrl }); continue; }
              if (existing && existing.updatedAt === record.updatedAt) continue;
              bills.set(record.id, record);
              if (budget > 0 && !record.impacts.length) { await extract(record); budget--; }
            }
            if (page >= (res.pagination?.max_page ?? 1)) break;
          }
        }
      }
      meta.lastRefresh = new Date().toISOString();
      meta.error = null;
      if (cachePath) writeFileSync(cachePath, JSON.stringify({ lastRefresh: meta.lastRefresh, bills: [...bills.values()].filter(b => b.source === 'openstates') }));
    } catch (err) {
      meta.error = err.message.slice(0, 160);
      log({ event: 'bill_refresh_error', error: meta.error });
    }
    return meta;
  }

  function toPublic(bill) {
    return {
      id: bill.id, identifier: bill.identifier, session: bill.session, title: bill.title, domain: bill.domain,
      status: bill.status, latestAction: bill.latestAction, url: bill.url, openstatesUrl: bill.openstatesUrl ?? null,
      retrievedAt: bill.retrievedAt, source: bill.source, digest: bill.digest, analyses: bill.analyses ?? [],
      impacts: bill.impacts.map(s => publicSpec(s, bill)),
    };
  }

  return {
    meta,
    refresh,
    get: id => (bills.has(id) ? toPublic(bills.get(id)) : null),
    list({ domain, modeledOnly = false, limit = 100 } = {}) {
      return [...bills.values()]
        .filter(b => (!domain || b.domain === domain) && (!modeledOnly || b.impacts.length))
        .sort((a, b) => (b.impacts.length > 0) - (a.impacts.length > 0)
          || (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9)
          || String(b.latestAction?.date).localeCompare(String(a.latestAction?.date)))
        .slice(0, limit)
        .map(toPublic);
    },
  };
}
