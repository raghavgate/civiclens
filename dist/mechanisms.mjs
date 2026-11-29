// Policy mechanisms: the kinds of change a bill can make that CivicLens can turn into a personal estimate.
// Shared by the server (to validate impact specs extracted from bill text) and the browser (to compute
// "current law vs if passed" from a household profile that never leaves the device).
//
// Each mechanism declares typed parameters, the current-law baseline with a quoted source, and a compute()
// that returns an estimate or says why it does not apply. Estimates are deliberately simple and list their
// assumptions; they are not tax or legal advice.

export const MECHANISMS = {
  rent_cap: {
    domain: 'housing',
    label: 'Statewide cap on annual rent increases',
    params: {
      basePct: { type: 'number', min: 0, max: 20, label: 'percent added to inflation' },
      maxPct: { type: 'number', min: 0, max: 25, label: 'maximum percent' },
    },
    flags: {
      coversSingleFamily: 'extends the cap to single-family homes and condos',
      removesSunset: 'makes the cap permanent',
    },
    baseline: {
      params: { basePct: 5, maxPct: 10 },
      flags: { coversSingleFamily: false, removesSunset: false },
      evidenceId: 'ca-civ-1947.12-a1',
    },
    profileFields: ['tenure', 'monthlyRent', 'cpi', 'unitType', 'coveredToday'],
    compute(p, profile) {
      if (profile.tenure !== 'rent') return na('Applies to renters.');
      if (!(profile.monthlyRent > 0)) return na('Add your monthly rent to see an estimate.');
      const cpi = clampNum(profile.cpi, 0, 15, 3);
      const singleFamily = profile.unitType === 'single_family' || profile.unitType === 'condo';
      const coveredNow = profile.coveredToday === 'yes' ? true : profile.coveredToday === 'no' ? false : !singleFamily;
      const coveredIfPassed = coveredNow || (singleFamily && p.flags?.coversSingleFamily === true);
      if (!coveredNow && !coveredIfPassed) return na('Your unit looks exempt from the statewide cap now and under this bill.');
      const b = this.baseline.params;
      const capNow = coveredNow ? Math.min(b.basePct + cpi, b.maxPct) : null;
      const capNew = coveredIfPassed ? Math.min(p.params.basePct + cpi, p.params.maxPct) : null;
      const maxNow = capNow == null ? null : profile.monthlyRent * capNow / 100;
      const maxNew = capNew == null ? null : profile.monthlyRent * capNew / 100;
      const lines = [];
      if (capNow == null) lines.push(`Today your unit is likely exempt, so there is no statewide limit on increases. This bill would cover it, capping a one-year increase at ${fmtPct(capNew)} (${usd(maxNew)}/month).`);
      else lines.push(`Largest one-year increase allowed today: ${fmtPct(capNow)} (${usd(maxNow)}/month). If passed: ${fmtPct(capNew)} (${usd(maxNew)}/month).`);
      if (p.flags?.removesSunset) lines.push('It would also remove the 2030 end date, so the cap would not expire.');
      return {
        applies: true,
        unit: 'per month',
        current: maxNow,
        ifPassed: maxNew,
        delta: maxNow == null ? null : maxNew - maxNow,
        direction: maxNow == null || maxNew < maxNow ? 'protects' : 'neutral',
        summary: maxNow == null ? 'New protection for your unit' : `Up to ${usd(maxNow - maxNew)} less rent increase per month in a year with ${fmtPct(cpi)} inflation`,
        lines,
        assumptions: [`Inflation (CPI) of ${fmtPct(cpi)} for the year`, 'Your landlord raises rent by the legal maximum', 'Local rent control, if stricter, still applies'],
      };
    },
  },

  homeowners_exemption: {
    domain: 'tax',
    label: "Homeowners' property tax exemption",
    params: { amount: { type: 'number', min: 0, max: 1000000, label: 'exempt assessed value ($)' } },
    conditions: { minAge: { type: 'number', min: 0, max: 120, label: 'minimum age' } },
    baseline: { params: { amount: 7000 }, evidenceId: 'ca-boe-homeowners-exemption' },
    profileFields: ['tenure', 'assessedValue', 'localRate', 'age62'],
    compute(p, profile) {
      if (profile.tenure !== 'own') return na('Applies to homeowners living in their home.');
      if (!(profile.assessedValue > 0)) return na('Add your assessed value to see an estimate.');
      const minAge = p.conditions?.minAge;
      if (minAge != null && profile.age62 !== 'yes' && minAge >= 62) return na(`Only for homeowners ${minAge} or older.`);
      const rate = (1 + clampNum(profile.localRate, 0, 2, 0.2)) / 100;
      const exemptNow = Math.min(this.baseline.params.amount, profile.assessedValue), exemptNew = Math.min(p.params.amount, profile.assessedValue);
      const now = (profile.assessedValue - exemptNow) * rate, next = (profile.assessedValue - exemptNew) * rate;
      return {
        applies: true, unit: 'per year', current: now, ifPassed: next, delta: next - now,
        direction: next < now ? 'saves' : 'neutral',
        summary: `About ${usd(now - next)} less property tax per year`,
        lines: [`Exempt value today: ${usd(exemptNow)}. If passed: ${usd(exemptNew)}.`, `Estimated tax ${usd(now)} → ${usd(next)} per year at a ${fmtPct(rate * 100)} total rate.`],
        assumptions: ['You claim the exemption on your principal residence', `Total tax rate of ${fmtPct(rate * 100)} (1% plus local)`, 'Parcel taxes and other exemptions are ignored'],
      };
    },
  },

  renters_credit: {
    domain: 'tax',
    label: "California renter's credit",
    params: {
      jointAmount: { type: 'number', min: 0, max: 10000, label: 'credit for joint filers, heads of household, surviving spouses ($)' },
      otherAmount: { type: 'number', min: 0, max: 10000, label: 'credit for other filers ($)' },
    },
    baseline: { params: { jointAmount: 120, otherAmount: 60 }, evidenceId: 'ca-ftb-renters-credit-existing' },
    profileFields: ['tenure', 'filingStatus', 'rentersCreditToday'],
    compute(p, profile) {
      if (profile.tenure !== 'rent') return na('Applies to renters.');
      if (profile.rentersCreditToday === 'no') return na('You said you do not qualify today; this bill keeps the same income limits.');
      if (!profile.filingStatus) return na('Add your filing status to see an estimate.');
      const joint = ['joint', 'head', 'surviving'].includes(profile.filingStatus);
      const b = this.baseline.params;
      const now = joint ? b.jointAmount : b.otherAmount, next = joint ? p.params.jointAmount : p.params.otherAmount;
      return {
        applies: true, unit: 'per year', current: now, ifPassed: next, delta: next - now,
        direction: next > now ? 'saves' : 'neutral',
        summary: `${usd(next - now)} more renter's credit per year`,
        lines: [`Credit today: ${usd(now)}. If passed: ${usd(next)}.`],
        assumptions: ["You meet the renter's credit income limit and residency rules", 'The credit is nonrefundable: it reduces tax you owe, not below zero'],
      };
    },
  },
};

export const MECHANISM_NAMES = Object.keys(MECHANISMS);

export function computeImpact(spec, profile) {
  const m = MECHANISMS[spec.mechanism];
  if (!m) return na('This kind of change is not modeled yet.');
  try { return m.compute(spec, profile ?? {}); } catch { return na('Could not compute an estimate from these inputs.'); }
}

function na(reason) { return { applies: false, reason }; }
function clampNum(v, lo, hi, dflt) { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; }
export function usd(v) { return v == null ? '—' : '$' + Math.round(Math.abs(v)).toLocaleString('en-US'); }
function fmtPct(v) { return `${Math.round(v * 100) / 100}%`; }
