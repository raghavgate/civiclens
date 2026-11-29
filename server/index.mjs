import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCorpus } from './corpus.mjs';
import { ask } from './pipeline.mjs';
import { parseAskBody, RequestError } from './privacy.mjs';
import { providerFromEnv } from './providers/index.mjs';
import { createLimiter, clientId } from './limits.mjs';
import { createBillStore } from './bills/store.mjs';
import { createOpenStatesClient } from './bills/openstates.mjs';

const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; frame-ancestors 'none'",
};
const MAX_BODY = 4096;

export function redactSecrets(text) {
  return String(text).replace(/(api key provided:\s*)\S+/gi, '$1[redacted]').replace(/\b(sk-[A-Za-z0-9_-]{4})[A-Za-z0-9_-]+/g, '$1…').slice(0, 200);
}

// What a visitor may see: no upstream error text, no fallback reasons, no usage details.
export function publicResult(result) {
  const { error, ...rest } = result;
  const plan = rest.meta?.plan ? { intent: rest.meta.plan.intent, domain: rest.meta.plan.domain, jurisdiction: rest.meta.plan.jurisdiction, source: rest.meta.plan.source } : undefined;
  return { ...rest, meta: { ...rest.meta, plan, composeUsage: undefined } };
}

export function createApp({ provider, corpus, log = () => {}, limiter = createLimiter(), trustProxy = false, bills = createBillStore() }) {
  return createServer(async (req, res) => {
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...SECURITY_HEADERS });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/api/health') return send(200, { ok: true, provider: provider.name, corpusVersion: corpus.version, bills: { source: bills.meta.source, lastRefresh: bills.meta.lastRefresh, error: bills.meta.error } });
      // Bills are public data. The browser fetches them and computes personal impact locally;
      // nothing about the visitor is sent with these requests.
      if (url.pathname === '/api/bills' && req.method === 'GET') {
        const domain = url.searchParams.get('domain');
        if (domain && !['housing', 'tax', 'healthcare'].includes(domain)) return send(400, { error: 'unknown_domain' });
        return send(200, { meta: { source: bills.meta.source, lastRefresh: bills.meta.lastRefresh, sessions: bills.meta.sessions }, bills: bills.list({ domain, modeledOnly: url.searchParams.get('modeled') === '1' }) });
      }
      const billMatch = url.pathname.match(/^\/api\/bills\/([A-Za-z0-9-]{3,40})$/);
      if (billMatch && req.method === 'GET') {
        const bill = bills.get(billMatch[1]);
        return bill ? send(200, bill) : send(404, { error: 'not_found' });
      }
      if (url.pathname === '/api/ask') {
        if (req.method !== 'POST') return send(405, { error: 'method_not_allowed' });
        const allowed = limiter.check(clientId(req, trustProxy));
        if (!allowed.ok) { res.setHeader('retry-after', String(allowed.retryAfter)); return send(429, { error: allowed.error }); }
        if (!String(req.headers['content-type']).startsWith('application/json')) return send(415, { error: 'json_required' });
        let size = 0; const chunks = [];
        for await (const c of req) { size += c.length; if (size > MAX_BODY) return send(413, { error: 'body_too_large' }); chunks.push(c); }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { error: 'invalid_json' }); }
        const question = parseAskBody(body);
        const result = await ask(question, { provider, corpus });
        // Log only operational metadata: never the question text. Upstream error text can echo credentials,
        // so it goes to the server log only and never to the visitor.
        const upstream = result.error ?? result.meta.plan?.fallbackReason ?? null;
        log({ intent: result.intent, abstained: result.abstained, reason: result.reason, facts: result.facts.length, rejected: result.rejected?.length ?? 0, ms: result.meta.ms, ...(upstream ? { upstreamError: redactSecrets(upstream) } : {}) });
        return send(200, publicResult(result));
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'method_not_allowed' });
      const rel = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '') || 'index.html';
      const file = join(DIST, rel.endsWith('/') ? rel + 'index.html' : rel);
      if (!file.startsWith(DIST)) return send(403, { error: 'forbidden' });
      try { return send(200, await readFile(file), TYPES[extname(file)] ?? 'application/octet-stream'); }
      catch { return send(404, { error: 'not_found' }); }
    } catch (err) {
      if (err instanceof RequestError) return send(err.status, { error: err.code });
      log({ error: err.message });
      return send(500, { error: 'internal_error' });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const provider = providerFromEnv();
  const corpus = loadCorpus();
  const port = Number(process.env.PORT ?? 4173);
  const log = e => console.log(JSON.stringify(e));
  const client = process.env.OPENSTATES_API_KEY ? createOpenStatesClient() : null;
  const bills = createBillStore({ client, provider: provider.name === 'mock' ? null : provider, log, cachePath: process.env.BILLS_CACHE_PATH || null,
    extractLimit: Number(process.env.BILL_EXTRACT_LIMIT ?? 10) });
  if (client) {
    const hours = Math.max(1, Number(process.env.BILL_REFRESH_HOURS ?? 12));
    bills.refresh().then(m => log({ event: 'bills_refreshed', error: m.error, extracted: m.extracted }));
    setInterval(() => bills.refresh(), hours * 3600 * 1000).unref();
  }
  const limiter = createLimiter({ perMinute: Number(process.env.RATE_LIMIT_PER_MINUTE ?? 10), perDay: Number(process.env.DAILY_QUESTION_CAP ?? 500) });
  createApp({ provider, corpus, limiter, bills, trustProxy: process.env.TRUST_PROXY === '1', log })
    .listen(port, '0.0.0.0', () => console.log(`CivicLens on port ${port} (provider: ${provider.name}, corpus: ${corpus.version})`));
}
