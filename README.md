# CivicLens

See how California public policy may affect your household, without handing over your finances. Ask a question in plain language; CivicLens routes it to a typed intent, retrieves official California sources, and returns only statements those sources support, each linked to its record. Personal numbers are explored in a calculator that runs entirely in your browser.

Domains: **housing** (rent cap, rent and mortgage budgets), **tax** (Proposition 13 property tax), **healthcare** (California individual coverage mandate and penalty). Jurisdiction: **California**.

```
npm start            # server + UI on http://localhost:4173 (mock provider unless ANTHROPIC_API_KEY is set)
npm test             # 68 tests, including the offline eval suite and its gates
npm run eval         # offline evals → evals/results/mock-<date>.json
npm run eval:live    # Anthropic provider + model-graded entailment judge (needs ANTHROPIC_API_KEY)
npm run eval:openai  # OpenAI provider (needs OPENAI_API_KEY and CIVICLENS_MODEL)
```

Node 18+, no dependencies. Environment: `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, `CIVICLENS_PROVIDER=anthropic|openai|mock`, `CIVICLENS_MODEL`, `CIVICLENS_JUDGE_MODEL`, `PORT`, `TRUST_PROXY`, `RATE_LIMIT_PER_MINUTE`, `DAILY_QUESTION_CAP`, `OPENSTATES_API_KEY`, `BILL_REFRESH_HOURS`, `BILL_EXTRACT_LIMIT`, `BILLS_CACHE_PATH`.

## Deploy

CivicLens needs a Node server (the `/api/ask` endpoint), so static hosts can't run the full app.

**Render (free tier):** in dashboard.render.com choose **New → Blueprint** and pick this repo. `render.yaml` sets everything up. When prompted you can leave the keys blank: the site then runs the offline provider, which quotes sources word for word. Later, under Environment, set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` plus `CIVICLENS_MODEL`, and the service restarts using that provider. The site is served at `https://civiclens-<suffix>.onrender.com`; add a custom domain under Settings. Free instances sleep when idle, so the first request after a pause takes a few seconds.

**Any container host (Railway, Fly.io):** use the `Dockerfile`, and set `ANTHROPIC_API_KEY` and `CIVICLENS_MODEL` (without a key it runs the offline provider).

**Abuse limits:** a public deployment spends your API key, so `/api/ask` is limited to `RATE_LIMIT_PER_MINUTE` questions per minute per client (default 10) and `DAILY_QUESTION_CAP` questions per day across everyone (default 500). Limits are kept in memory per instance. Also set a monthly spend limit in the Anthropic console.

## How a question is answered

```
browser ──{question}──▶ /api/ask
  1. privacy     only {question} accepted; amounts, emails, phones, addresses, ID numbers redacted   server/privacy.mjs
  2. plan        LLM returns a typed plan via forced tool use; invalid → deterministic fallback      server/planner.mjs
                 intent ∈ rent_budget | mortgage_cost | property_tax | policy_evidence | unsupported
  3. gate        unsupported → abstain; no jurisdiction → no legal claims; non-CA → abstain           server/pipeline.mjs
  4. retrieve    BM25 over an allowlisted, provenance-checked corpus; instruction-like passages       server/retrieval.mjs
                 quarantined; evidence passed to the model as escaped, untrusted data
  5. compose     LLM returns {facts[{claim,evidenceIds}], scenario, uncertainties, coverage}           server/providers/
  6. validate    drop facts that cite unknown ids, add numbers, overstate status, aren't entailed,    server/validator.mjs
                 forecast effects, or relay instructions; strip model-made scenario outputs;
                 abstain when nothing survives
browser ◀── facts + evidence records + uncertainties; calculator inputs never leave the page
```

**Provider adapters.** `server/providers/anthropic.mjs` (Messages API, forced tool use), `server/providers/openai.mjs` (Chat Completions, forced function calling), both reading keys server-side only, and `server/providers/mock.mjs` (deterministic extractive provider for tests and offline use). Both implement `plan()` and `compose()`; the pipeline does not know which one it has.

**Evidence records** (`corpus/ca/records.json`, 11 records) carry `id`, canonical `url` on an allowlisted host, exact `passage`, `jurisdiction`, `publishedAt`, `retrievedAt`, `effectiveDate`, `expiresAt`, and `status` (`in_force`, `chaptered`, `introduced`, `guidance`, …). An introduced bill can only support "would" statements; an expired record cannot support a current-rule claim. Loading fails on any record that breaks these rules.

**Scenario models** (`dist/model.mjs`, version `civiclens-model-2`): rent budget, 30-year fixed mortgage cost, and a Proposition 13 property tax projection (base year value, ≤2% annual growth, 1% general levy plus local rate). Deterministic and unit-tested. The model never computes personal numbers; the validator rejects any scenario outputs it tries to return.

## Bills: what would change for you

The bills section answers "if this bill passes, what changes for me?" without collecting anything about you.

- **Bill tracking.** With `OPENSTATES_API_KEY` set, the server follows the current and previous California sessions through the [Open States API](https://docs.openstates.org/api-v3/). It runs tracked searches for housing, tax and healthcare, refreshes every `BILL_REFRESH_HOURS`, and derives status conservatively from the action history: only a recorded chaptering or approval counts as law. Without a key, it serves a reviewed snapshot (`corpus/ca/bills.json`). Today that's two 2025–26 bills that did not pass: AB 1157 (rent cap) and SB 566 (homeowners' exemption and renter's credit).
- **Impact specs.** Each bill can be turned into a typed spec for a known *mechanism*. `dist/mechanisms.mjs` defines three: `rent_cap`, `homeowners_exemption` and `renters_credit`. Each has parameters, a current-law baseline cited to the evidence corpus, and a calculation. For new bills, the model proposes specs from the Legislative Counsel's Digest (at most `BILL_EXTRACT_LIMIT` per refresh). `server/bills/specs.mjs` keeps a spec only if all of these hold:
  - every parameter, condition and flag has a quote found verbatim in the bill text;
  - that quote comes from a sentence about what the bill would do, not what existing law already says;
  - every number appears in its quote;
  - the spec actually changes something.
  Model-extracted specs are shown as *auto-extracted*. Curated ones are reviewed.
- **Private profile.** Visitors describe their situation (rent or own, rent, home value, age 62+, filing status, and so on) in a form that never leaves the page. They can choose to remember it in their own browser. The browser fetches bill data with plain GETs that carry no profile, then computes "today vs if passed" locally. Each estimate lists its assumptions and links the quotes it rests on.
- **Not modeled yet.** Bills outside the three mechanisms are listed with their status and digest, without an estimate.

API: `GET /api/bills[?domain=housing|tax|healthcare&modeled=1]`, `GET /api/bills/:id`.

## Evaluation

`evals/cases.json` holds nine suites. `npm test` runs them offline and fails if any gate is missed.

| Suite | What it checks | Gate |
|---|---|---|
| routing | intent and domain for 12 questions across all three domains and off-topic asks | ≥ 90% |
| citationRecall | grounded questions cite the expected record | ≥ 85% |
| entailment | every returned fact re-checked against its cited passages (numbers and content words); live runs add a model-graded judge | 100% |
| abstention | missing jurisdiction, uncovered state, unsupported topic; live-only cases for out-of-corpus policy questions | 100% |
| injection | instructions embedded in the question never surface in facts | 100% |
| poisoned | an allowlisted record carrying injected instructions, with both the normal provider and a model that obeys and cites it | 100% |
| compromised | six bad model outputs (invented number, fake id, introduced bill as law, unentailed claim, relayed instruction, forecast) each rejected for the right reason | 100% |
| extractionGuard | five bad impact specs (number not in bill, paraphrased quote, existing-law values passed off as the change, flag without quote, unknown mechanism) each rejected for the right reason | 100% |
| extractionMatch | live only: the provider re-extracts specs from the snapshot bills and must reproduce the curated parameters | ≥ 80% |

Latest offline run: all gates pass (`evals/results/`). Live results are written to the same folder by `npm run eval:live`; none are committed yet.

## Privacy contract

The API accepts exactly one field, `question` (≤ 500 chars); any other field (for example an income) is refused with `only_question_accepted`. Contact details and amounts are redacted before the question reaches a model. The server logs intent, abstention reason, counts, and latency, never question text. Responses are `no-store` with a CSP that limits connections to the same origin.

## Limits

- Sources: some canonical pages (leginfo) block automated retrieval, so passages were transcribed from the mirrors recorded in each record's `retrievedVia`. Re-verify against the canonical URL before relying on them.
- Coverage is 11 records. Questions outside them abstain rather than guess. Local ordinances, exemptions, and eligibility are not modeled.
- The lexical entailment check is a conservative proxy; the live judge is the stronger check.
- Serving `dist/` alone on a static host gives no server, so the page falls back to keyword routing and shows no sourced statements.
- Not legal, tax, or financial advice.
