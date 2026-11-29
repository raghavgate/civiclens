// Open States API v3 client (https://v3.openstates.org). Read-only; the key stays on the server.
const BASE = 'https://v3.openstates.org';

export function createOpenStatesClient({ apiKey = process.env.OPENSTATES_API_KEY, fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  apiKey = typeof apiKey === 'string' ? apiKey.trim() : apiKey;
  if (!apiKey) throw new Error('OPENSTATES_API_KEY is not set');
  async function get(path, params = {}) {
    const url = new URL(path, BASE);
    for (const [k, v] of Object.entries(params)) {
      if (v == null) continue;
      for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(item));
    }
    const res = await fetchImpl(url, { headers: { 'x-api-key': apiKey, accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 429) throw new Error('Open States rate limit reached');
    if (res.status === 401 || res.status === 403) throw new Error(`Open States ${res.status}: key rejected (check OPENSTATES_API_KEY)`);
    if (!res.ok) throw new Error(`Open States ${res.status}`);
    return res.json();
  }
  return {
    async sessions(jurisdiction = 'ca') {
      const id = `ocd-jurisdiction/country:us/state:${jurisdiction}/government`;
      const body = await get(`/jurisdictions/${encodeURIComponent(id)}`, { include: 'legislative_sessions' });
      return (body.legislative_sessions ?? [])
        .filter(s => s.classification !== 'special')
        .sort((a, b) => String(b.start_date).localeCompare(String(a.start_date)));
    },
    async searchBills({ jurisdiction = 'ca', session, q, updatedSince, page = 1, perPage = 20 }) {
      return get('/bills', {
        jurisdiction, session, q, updated_since: updatedSince, classification: 'bill', sort: 'latest_action_desc',
        include: ['abstracts', 'actions'], page, per_page: perPage,
      });
    },
  };
}

// Status from the action history. Conservative: only a recorded chaptering/approval counts as law.
export function billStatus(bill, sessionEnded = false) {
  const acts = (bill.actions ?? []).map(a => a.description ?? '').join(' | ') + ' | ' + (bill.latest_action_description ?? '');
  if (/Chaptered by Secretary of State|Approved by the Governor/i.test(acts)) return 'chaptered';
  if (/Vetoed by (the )?Governor|Consideration of Governor's veto/i.test(acts)) return 'vetoed';
  if (/Joint Rule 56|Died pursuant to|Art\. IV, Sec\. 10\(c\)|Failed passage/i.test(bill.latest_action_description ?? '')) return 'failed';
  if (sessionEnded) return 'failed';
  if (/Enrolled and presented to the Governor/i.test(acts)) return 'enrolled';
  if (bill.latest_passage_date) return 'passed_chamber';
  if (/Referred to Com|In committee|Set for hearing/i.test(acts)) return 'in_committee';
  return 'introduced';
}

const DOMAIN_PATTERNS = {
  housing: /\b(rent|tenan|evict|landlord|housing|dwelling|mobilehome)/i,
  tax: /\b(tax|exemption|assess|renter's credit|franchise tax)/i,
  healthcare: /\b(health|medi-cal|covered california|insurance|medical|prescription)/i,
};

export function classifyDomain(text) {
  for (const [domain, re] of Object.entries(DOMAIN_PATTERNS)) if (re.test(text)) return domain;
  return null;
}

// Map an Open States bill into CivicLens' bill record. Abstracts carry the Legislative Counsel's Digest.
export function toBillRecord(os, { sessionEnded = false, retrievedAt = new Date().toISOString().slice(0, 10) } = {}) {
  const sessionId = String(os.session);
  const identifier = String(os.identifier).replace(/^([A-Z]+)\s*(\d+)$/, '$1 $2');
  const digest = (os.abstracts ?? []).map(a => String(a.abstract ?? '').trim()).filter(Boolean)
    .flatMap(a => a.split(/(?<=[a-z0-9%)]\.)\s+(?=[A-Z])/));
  return {
    id: `ca-${sessionId}-${identifier.replace(/\s+/g, '')}`,
    jurisdiction: 'CA',
    session: sessionId,
    identifier,
    title: os.title,
    domain: classifyDomain(`${os.title} ${digest.join(' ')}`),
    status: billStatus(os, sessionEnded),
    latestAction: { date: os.latest_action_date?.slice(0, 10) ?? null, description: os.latest_action_description ?? '' },
    url: `https://leginfo.legislature.ca.gov/faces/billNavClient.xhtml?bill_id=${sessionId}0${identifier.replace(/\s+/g, '')}`,
    openstatesUrl: os.openstates_url,
    updatedAt: os.updated_at,
    retrievedAt,
    digest,
    analyses: [],
    impacts: [],
    source: 'openstates',
  };
}
