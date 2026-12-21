import type { Company } from './providers';
import { NASDAQ_SCREENER, fetchJson, fetchSecJson } from './providers';
import {secBulkCopy} from './sec-bulk-client';
import type { Provenance, Snapshot } from './engine';
import bundledFrames from './sec-frames.generated.json';
import {REVENUE_TAGS, US_GAAP_REVENUE_TAGS, observations, latestInstant, trailingAnnual, COST_OF_REVENUE_TAGS, BACKLOG_TAGS, CONTRACT_LIABILITY_TAGS, reportedBorrowings, validCalendarDate} from './sec';
import {derivedEvidence,usableEvidence} from './evidence';
import {SEC_FRAME_DATASET_COUNT} from './strategy-spec';
import {applyFinancingRisk} from './financing-risk';

type FrameFact = { cik: number; entityName?: string; start?: string; end: string; val: number; filed?: string; form?: string; accn?: string; frame?: string };
type StoredFact = FrameFact & { tag: string; priority: number; url: string; fallback?: boolean; observedAt?:string; kind?: 'frames'|'companyfacts'; components?: StoredFact[]; metricScope?:string;unit?:string;currency?:string;scope?:string };
export type BulkFundamentals = {
  revenue?: StoredFact;
  netIncome?: StoredFact;
  ocf?: StoredFact;
  capex?: StoredFact;
  shares?: StoredFact;
  priorShares?: StoredFact;
  cash?: StoredFact;
  debtCurrent?: StoredFact;
  debtNoncurrent?: StoredFact;
  debtTotal?: StoredFact;
  costOfRevenue?: StoredFact;
  backlog?: StoredFact;
  contractLiabilities?: StoredFact;
  conflicts?: string[];
  warnings?: string[];
};
type FundamentalKey = Exclude<keyof BulkFundamentals, 'conflicts'|'warnings'>;
type FrameConfig = { key: FundamentalKey; tag: string; taxonomy?: 'us-gaap' | 'ifrs-full' | 'dei'; unit: string; period: string; priority: number };

const FRAME_BASE = 'https://data.sec.gov/api/xbrl/frames/us-gaap';
// This endpoint is explicitly under the SEC us-gaap Frames taxonomy. IFRS
// aliases belong in the Company Facts adapter, not in us-gaap frame URLs.
const revenueTags = US_GAAP_REVENUE_TAGS;

function lastCompletedQuarter(date = new Date()) {
  const currentQuarter = Math.floor(date.getUTCMonth() / 3) + 1;
  return currentQuarter === 1 ? { year: date.getUTCFullYear() - 1, quarter: 4 } : { year: date.getUTCFullYear(), quarter: currentQuarter - 1 };
}

function newer(candidate: StoredFact, existing?: StoredFact) {
  if (!existing) return true;
  const candidateFiled = candidate.filed ?? '';
  const existingFiled = existing.filed ?? '';
  return candidate.end > existing.end || (candidate.end === existing.end && (candidateFiled > existingFiled || (candidateFiled === existingFiled && candidate.priority < existing.priority)));
}

const COMPANY_FACTS_TAGS = {
  revenue: REVENUE_TAGS,
  netIncome: ['NetIncomeLoss', 'ProfitLoss'],
  ocf: ['NetCashProvidedByUsedInOperatingActivities', 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations', 'NetCashFlowsFromUsedInOperatingActivities', 'CashFlowsFromUsedInOperatingActivities'],
  capex: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquirePropertyPlantAndEquipmentContinuingOperations', 'PurchaseOfPropertyPlantAndEquipment', 'PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities'],
  shares: ['EntityCommonStockSharesOutstanding', 'CommonStockSharesOutstanding'],
  cash: ['CashAndCashEquivalentsAtCarryingValue', 'CashAndCashEquivalents'],
  debtCurrent: ['LongTermDebtCurrent', 'ShortTermBorrowings', 'BorrowingsCurrent'],
  // LongTermDebt and Borrowings may be totals. Adding either to a current
  // component can double count debt, so only noncurrent concepts are used.
  debtNoncurrent: ['LongTermDebtNoncurrent', 'BorrowingsNoncurrent'],
  costOfRevenue: COST_OF_REVENUE_TAGS,
  backlog: BACKLOG_TAGS,
} as const;

function companyFactsUrl(cik: number) {
  return `https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`;
}

function companyFactsIdentityMatches(cik: number, payload: any) {
  const responseCik = typeof payload?.cik === 'number' && Number.isSafeInteger(payload.cik)
    ? payload.cik
    : typeof payload?.cik === 'string' && /^\d{1,10}$/.test(payload.cik) ? Number(payload.cik) : NaN;
  return Number.isSafeInteger(cik) && cik > 0 && responseCik === cik;
}

function usableCompanyFact(fact: any, asOf: Date): fact is { start?: string; end: string; val: number; filed: string; form: string; accn?: string; tag?: string } {
  return !!fact && Number.isFinite(fact.val) && typeof fact.end === 'string' && Number.isFinite(Date.parse(fact.end)) && Date.parse(fact.end) <= asOf.getTime() && typeof fact.filed === 'string' && Number.isFinite(Date.parse(`${fact.filed}T23:59:59Z`)) && Date.parse(`${fact.filed}T23:59:59Z`) <= asOf.getTime();
}

function toStoredFact(fact: any, cik: number, key: FundamentalKey, url: string, priority: number): StoredFact | undefined {
  if (!fact || !Number.isFinite(fact.val) || !fact.end) return undefined;
  return { cik, start: fact.start, end: fact.end, val: fact.val, filed: fact.filed, form: fact.form, accn: fact.accn, tag: fact.tag || key, priority, url,unit:fact.unit??(['shares','priorShares'].includes(key)?'shares':'USD'),scope:fact.scope??(/ContinuingOperations/.test(fact.tag??'')?'continuing-operations':'consolidated'), observedAt: new Date().toISOString(), kind: 'companyfacts' };
}

function latestInstantPair(rows: any[], asOf: Date) {
  const eligible = rows.filter((row) => usableCompanyFact(row, asOf) && !row.start).sort((a, b) => b.end.localeCompare(a.end) || b.filed.localeCompare(a.filed));
  return { current: eligible[0], prior: eligible.find((row) => row.end < eligible[0]?.end) };
}

/**
 * Parse one official SEC Company Facts response into the same fact contract as
 * Frames. This is deliberately conservative: only standard US-GAAP/IFRS/DEI
 * facts with a filed date not later than asOf are eligible. Custom tags are
 * left visible as a gap instead of being guessed into a standard metric.
 */
export function parseCompanyFacts(cik: number, payload: any, asOf = new Date()): BulkFundamentals | undefined {
  if (!companyFactsIdentityMatches(cik, payload)) return undefined;
  const facts = payload?.facts;
  if (!facts || typeof facts !== 'object') return undefined;
  const result: BulkFundamentals = {};
  const url = companyFactsUrl(cik);
  const pickAnnual = (key: FundamentalKey, tags: readonly string[], priority = 0) => {
    const rows = observationsFromPayload(facts, tags);
    const annual = trailingAnnual(rows, asOf.toISOString());
    if (annual && usableCompanyFact(annual, asOf)) result[key] = toStoredFact(annual, cik, key, url, priority);
  };
  pickAnnual('revenue', COMPANY_FACTS_TAGS.revenue);
  pickAnnual('netIncome', COMPANY_FACTS_TAGS.netIncome);
  pickAnnual('ocf', COMPANY_FACTS_TAGS.ocf);
  pickAnnual('capex', COMPANY_FACTS_TAGS.capex);
  pickAnnual('costOfRevenue', COMPANY_FACTS_TAGS.costOfRevenue);
  const backlog=latestInstant(observationsFromPayload(facts, COMPANY_FACTS_TAGS.backlog), asOf.toISOString()) ?? trailingAnnual(observationsFromPayload(facts, COMPANY_FACTS_TAGS.backlog), asOf.toISOString());
  if (backlog && usableCompanyFact(backlog, asOf)) result.backlog=toStoredFact(backlog,cik,'backlog',url,0);
  const liability=latestInstant(observationsFromPayload(facts,CONTRACT_LIABILITY_TAGS),asOf.toISOString());
  if (liability && usableCompanyFact(liability,asOf)) result.contractLiabilities=toStoredFact(liability,cik,'contractLiabilities',url,0);
  for (const [key, tags] of Object.entries({ cash: COMPANY_FACTS_TAGS.cash, debtCurrent: COMPANY_FACTS_TAGS.debtCurrent, debtNoncurrent: COMPANY_FACTS_TAGS.debtNoncurrent }) as [FundamentalKey, readonly string[]][]) {
    const instant = latestInstant(observationsFromPayload(facts, tags), asOf.toISOString());
    if (instant && usableCompanyFact(instant, asOf)) result[key] = toStoredFact(instant, cik, key, url, 0);
  }
  const borrowing = reportedBorrowings(facts, asOf.toISOString());
  if (borrowing) result.debtTotal = { ...toStoredFact({...borrowing, tag: borrowing.method}, cik, 'debtTotal', url, 0)!,
    metricScope: borrowing.scope, components: borrowing.components.map(item => toStoredFact(item,cik,'debtTotal',url,0)!) };
  const sharePair = latestInstantPair(observationsFromPayload(facts, COMPANY_FACTS_TAGS.shares, 'shares'), asOf);
  if (sharePair.current && usableCompanyFact(sharePair.current, asOf)) result.shares = toStoredFact(sharePair.current, cik, 'shares', url, 0);
  if (sharePair.prior && usableCompanyFact(sharePair.prior, asOf)) result.priorShares = toStoredFact(sharePair.prior, cik, 'priorShares', url, 0);
  const usable = Object.keys(result).filter((key) => key !== 'conflicts').length;
  return usable ? result : undefined;
}

function observationsFromPayload(facts: any, tags: readonly string[], unit = 'USD') {
  return observations(facts, [...tags], unit);
}

export function needsCompanyFacts(facts: BulkFundamentals | undefined) {
  if (!facts) return true;
  return (['revenue', 'netIncome', 'ocf', 'capex', 'shares', 'priorShares', 'cash'] as const).some((key) => !facts[key]) || (!facts.debtTotal && (!facts.debtCurrent || !facts.debtNoncurrent));
}

/** Same SEC data in Frames and Company Facts is not independent corroboration.
 * Only comparable observation definitions may generate a contradiction. */
export function mergeCompanyFacts(existing: BulkFundamentals | undefined, fallback: BulkFundamentals) {
  const merged: BulkFundamentals = { ...(existing || {}) };
  const conflicts = [...(merged.conflicts || [])];
  const warnings=[...(merged.warnings??[]),...(fallback.warnings??[])];
  const unit=(fact:StoredFact,key:FundamentalKey)=>fact.unit??fact.currency??(['shares','priorShares'].includes(key)?'shares':'USD');
  const currency=(fact:StoredFact,key:FundamentalKey)=>fact.currency??(/^[A-Z]{3}$/.test(unit(fact,key))?unit(fact,key):null);
  const scope=(fact:StoredFact)=>fact.scope??(/ContinuingOperations/.test(fact.tag)?'continuing-operations':'consolidated');
  for (const key of ['revenue', 'netIncome', 'ocf', 'capex', 'shares', 'priorShares', 'cash', 'debtCurrent', 'debtNoncurrent','debtTotal','costOfRevenue','backlog','contractLiabilities'] as const) {
    const candidate = fallback[key], current = merged[key];
    if (!candidate) continue;
    if (current && current.val !== candidate.val) {
      const comparable=current.cik===candidate.cik&&current.start===candidate.start&&current.end===candidate.end
        &&unit(current,key)===unit(candidate,key)&&currency(current,key)===currency(candidate,key)&&scope(current)===scope(candidate)&&current.metricScope===candidate.metricScope;
      const scale=Math.max(Math.abs(current.val),Math.abs(candidate.val));
      const difference=scale?Math.abs(current.val-candidate.val)/scale:0;
      const trace=(fact:StoredFact)=>({value:fact.val,start:fact.start??null,end:fact.end,unit:unit(fact,key),currency:currency(fact,key),scope:scope(fact),metricScope:fact.metricScope??null,cik:fact.cik,tag:fact.tag,kind:fact.kind??'frames',url:fact.url,filed:fact.filed??null,observedAt:fact.observedAt??null,accession:fact.accn??null});
      warnings.push(`${key}: SEC source comparison ${comparable?difference<=.01?'within 1% rounding/materiality tolerance':'material difference above 1%':'not comparable fiscal period/unit/scope'}; symmetric difference ${(difference*100).toFixed(6)}%; ${JSON.stringify({prior:trace(current),candidate:trace(candidate)})}; repeated SEC facts are not independent verification.`);
      if(comparable&&difference>.01)conflicts.push(`${key}: ${current.val} (${current.kind || 'frames'}) مقابل ${candidate.val} (Company Facts) في ${candidate.end}; same fiscal window/unit/scope; symmetric difference ${(difference*100).toFixed(6)}% > 1%`);
    }
    if (!current || newer(candidate, current)) merged[key] = candidate;
  }
  if (conflicts.length) merged.conflicts = [...new Set(conflicts)].slice(0, 12);
  if(warnings.length)merged.warnings=[...new Set(warnings)].slice(-24);
  return merged;
}

/** Fetch only the missing official fundamentals for a bounded resumable batch. */
export async function fetchCompanyFactsFallback(candidateCiks: number[], asOf = new Date(), initial = new Map<number, BulkFundamentals>()) {
  const fundamentals = new Map(initial);
  const changed = new Set<number>();
  const errors: string[] = [];
  const failedCiks: number[] = [];
  const retryableFailedCiks: number[] = [];
  const failures: { cik: number; message: string; retryable: boolean }[] = [];
  let success = 0, empty = 0, failed = 0;
  const ciks = [...new Set(candidateCiks.filter(cik=>Number.isSafeInteger(cik)&&cik>0))];
  const outcomes: {cik:number;parsed:BulkFundamentals|undefined;error:Error|null}[] = [];
  // A scan tick may advance multiple SEC rate-limit windows. Keep response
  // memory and active HTTP requests bounded independently of its cursor size.
  let next = 0;
  const worker = async () => {
    while (next < ciks.length) {
      const cik = ciks[next++];
      const url = companyFactsUrl(cik);
      try {
        const payload = await fetchSecJson(url, 8_000, 6 * 60 * 60_000, 3);
        if (!companyFactsIdentityMatches(cik, payload)) throw new Error('SEC Company Facts issuer identity mismatch');
        const parsed = parseCompanyFacts(cik, payload, asOf), copiedAt = secBulkCopy(payload)?.retrievedAt;
        // A bulk copy was retrieved at its download, before this scan.
        if (parsed && copiedAt) for (const fact of Object.values(parsed)) if (fact && typeof fact === 'object' && !Array.isArray(fact)) { (fact as StoredFact).observedAt = copiedAt; for (const part of (fact as StoredFact).components ?? []) part.observedAt = copiedAt; }
        outcomes.push({ cik, parsed, error: null });
      } catch (error) {
        outcomes.push({ cik, parsed: undefined, error: error instanceof Error ? error : Error('SEC Company Facts error') });
      }
    }
  };
  await Promise.all(Array.from({length:Math.min(12,ciks.length)},worker));
  for (const outcome of outcomes) {
    if (outcome.error) {
      failed++;
      failedCiks.push(outcome.cik);
      errors.push(outcome.error.message);
      // Authentication, permission, and missing-resource responses are stable
      // provider gaps. Retrying thousands of them only delays scoring. Network
      // failures, rate limits, and 5xx responses remain retryable.
      const retryable = !/\bHTTP (400|401|403|404|405|422)\b/.test(outcome.error.message);
      failures.push({ cik: outcome.cik, message: outcome.error.message, retryable });
      if (retryable) retryableFailedCiks.push(outcome.cik);
      continue;
    }
    success++;
    if (!outcome.parsed) { empty++; continue; }
    const current = fundamentals.get(outcome.cik);
    const merged = mergeCompanyFacts(current, outcome.parsed);
    if (JSON.stringify(merged) !== JSON.stringify(current || {})) { fundamentals.set(outcome.cik, merged); changed.add(outcome.cik); }
  }
  return { fundamentals, changed: [...changed], requests: ciks.length, success, empty, failed, failedCiks, retryableFailedCiks, failures, errors: [...new Set(errors)].slice(0, 8) };
}

export async function fetchBulkFundamentals(candidateCiks: number[], asOf = new Date(), page?:{offset:number;limit:number;initial?:Map<number,BulkFundamentals>}) {
  const annualYear = asOf.getUTCFullYear() - 1;
  const quarter = lastCompletedQuarter(asOf);
  const instant = `CY${quarter.year}Q${quarter.quarter}I`;
  const priorInstant = `CY${quarter.year - 1}Q${quarter.quarter}I`;
  const annual = `CY${annualYear}`;
  const requiredConfigs: FrameConfig[] = [
    ...revenueTags.map((tag, priority) => ({ key: 'revenue' as const, tag, unit: 'USD', period: annual, priority })),
    { key: 'netIncome' as const, tag: 'NetIncomeLoss', unit: 'USD', period: annual, priority: 0 },
    { key: 'ocf' as const, tag: 'NetCashProvidedByUsedInOperatingActivities', unit: 'USD', period: annual, priority: 0 },
    { key: 'capex' as const, tag: 'PaymentsToAcquirePropertyPlantAndEquipment', unit: 'USD', period: annual, priority: 0 },
    { key: 'shares' as const, tag: 'EntityCommonStockSharesOutstanding', taxonomy: 'dei', unit: 'shares', period: instant, priority: 0 },
    { key: 'priorShares' as const, tag: 'EntityCommonStockSharesOutstanding', taxonomy: 'dei', unit: 'shares', period: priorInstant, priority: 0 },
    { key: 'cash' as const, tag: 'CashAndCashEquivalentsAtCarryingValue', unit: 'USD', period: instant, priority: 0 },
    { key: 'debtCurrent' as const, tag: 'LongTermDebtCurrent', unit: 'USD', period: instant, priority: 0 },
    { key: 'debtNoncurrent' as const, tag: 'LongTermDebtNoncurrent', unit: 'USD', period: instant, priority: 0 },
  ];
  // Optional overlays are kept separate from the 13 required baseline
  // datasets. This keeps the scan contract honest while still supporting
  // foreign filers when SEC exposes the IFRS taxonomy.
  const optionalConfigs: FrameConfig[] = [
    { key: 'cash' as const, tag: 'CashAndCashEquivalents', taxonomy: 'ifrs-full', unit: 'USD', period: instant, priority: 1 },
    { key: 'debtCurrent' as const, tag: 'BorrowingsCurrent', taxonomy: 'ifrs-full', unit: 'USD', period: instant, priority: 1 },
    { key: 'debtNoncurrent' as const, tag: 'BorrowingsNoncurrent', taxonomy: 'ifrs-full', unit: 'USD', period: instant, priority: 1 },
  ];
  const configs = [...requiredConfigs, ...optionalConfigs];
  const allowed = new Set(candidateCiks.map(Number));
  const fundamentals = new Map<number, BulkFundamentals>(page?.initial);
  const changed=new Set<number>();
  const start=page?.offset??0,stop=Math.min(configs.length,start+(page?.limit??configs.length));
  let success = 0, failed = 0, optionalSuccess = 0, optionalFailed = 0;
  let requests = 0, optionalRequests = 0;
  let fallbackUsed = false;
  const errors: string[] = [];

  for (let index = start; index < stop; index += 4) {
    const group = configs.slice(index, Math.min(stop,index + 4));
    const outcomes = await Promise.allSettled(group.map(async (config) => {
      const base = config.taxonomy === 'dei' ? 'https://data.sec.gov/api/xbrl/frames/dei' : config.taxonomy === 'ifrs-full' ? 'https://data.sec.gov/api/xbrl/frames/ifrs-full' : FRAME_BASE;
      const url = `${base}/${config.tag}/${config.unit}/${config.period}.json`;
      const payload = await fetchJson(url, 3_000) as { data?: FrameFact[] };
      return { config, rows: payload.data ?? [], url, fetchedAt: new Date().toISOString() };
    }));
    for (const [localIndex,outcome] of outcomes.entries()) {
      const required=index+localIndex<requiredConfigs.length;
      if (required) requests++; else optionalRequests++;
      if (outcome.status === 'rejected') {
        if (required) failed++; else optionalFailed++;
        errors.push(outcome.reason instanceof Error ? outcome.reason.message : 'SEC Frames error');
        continue;
      }
      if (required) success++; else optionalSuccess++;
      const { config, rows, url, fetchedAt } = outcome.value;
      for (const row of rows) {
        const cik = Number(row.cik);
        if (!allowed.has(cik) || !Number.isFinite(row.val) || !validCalendarDate(row.end) || row.end>asOf.toISOString().slice(0,10)
          || (row.start!=null&&(!validCalendarDate(row.start)||row.start>row.end))
          || (row.filed!=null&&(!validCalendarDate(row.filed)||Date.parse(`${row.filed}T23:59:59Z`)>asOf.getTime()))) continue;
        const stored: StoredFact = { ...row, tag: config.tag, priority: config.priority, url,unit:config.unit,observedAt:fetchedAt };
        const record: BulkFundamentals = {...fundamentals.get(cik)};
        const current = record[config.key];
        if (newer(stored, current)) {record[config.key] = stored;changed.add(cik);}
        fundamentals.set(cik, record);
      }
    }
  }
  // SEC currently rejects some Cloudflare Worker egress ranges. Keep the
  // official, date-stamped Frames snapshot bundled with the release as a
  // deterministic fallback instead of turning missing fundamentals into zero.
  if (stop===configs.length && Date.parse(bundledFrames.generatedAt)<=asOf.getTime() && bundledFrames.annual === annual && bundledFrames.instant === instant) {
    const bundledCandidates = Object.keys(bundledFrames.fundamentals).filter((cik) => allowed.has(Number(cik))).length;
    // A partially blocked SEC response is still incomplete. Overlay the
    // dated official snapshot so one transient provider failure cannot erase
    // the rest of the market's fundamentals (including foreign filers).
    if (bundledCandidates) {
      for (const [cikText, bundled] of Object.entries(bundledFrames.fundamentals)) {
        const cik = Number(cikText);
        if (!allowed.has(cik)) continue;
        const current = {...fundamentals.get(cik)};
        for (const key of Object.keys(bundled) as FundamentalKey[]) {
          const candidate = (bundled as BulkFundamentals)[key];
          if (!candidate||Date.parse(candidate.end)>asOf.getTime()) continue;
          const existing = current[key];
          if (!existing) {current[key] = { ...candidate, fallback: true,observedAt:bundledFrames.generatedAt };changed.add(cik);fallbackUsed=true;}
        }
        fundamentals.set(cik, current);
      }
    }
  }
  return { fundamentals, changed:[...changed],nextOffset:stop,totalConfigs:SEC_FRAME_DATASET_COUNT,done:stop>=configs.length, requests, optionalRequests, success, failed, optionalSuccess, optionalFailed, fallbackUsed, errors: [...new Set(errors)].slice(0, 8), annual, instant };
}

function frameProvenance(fact: StoredFact, retrievedAt: string): Provenance {
  return {
    ...(fact.components ? { dependencies: fact.components.map(item => frameProvenance(item,retrievedAt)) } : {}),
    metricScope: fact.metricScope,
    scope:fact.scope??(/ContinuingOperations/.test(fact.tag)?'continuing-operations':'consolidated'),
    accession: fact.accn,
    parserVersion: 'sec-normalization-v2',
    rightsStatus: 'redistribution-permitted',
    source: fact.fallback
      ? fact.kind === 'companyfacts' ? 'SEC EDGAR Company Facts — official dated fallback snapshot' : 'SEC EDGAR XBRL Frames — official dated fallback snapshot'
      : fact.kind === 'companyfacts' ? 'SEC EDGAR Company Facts (official)' : 'SEC EDGAR XBRL Frames (official)',
    url: fact.url,
    periodStart: fact.start,
    periodEnd: fact.end,
    // Frames rows do not publish the filing timestamp. The fact is known to be
    // available no later than this retrieval, so do not invent an earlier date.
    availableAt: fact.filed ? `${fact.filed}T23:59:59.000Z` : fact.observedAt??(fact.fallback?bundledFrames.generatedAt:retrievedAt),
    retrievedAt:fact.fallback?retrievedAt:fact.observedAt??retrievedAt,
    currency: fact.currency??(fact.unit&&/^[A-Z]{3}$/.test(fact.unit)?fact.unit:'USD'),
    tag: fact.tag,
    confidence: fact.fallback ? 'low' : fact.kind === 'companyfacts' ? 'high' : 'medium',
  };
}

export function preliminarySnapshot(company: Company, facts: BulkFundamentals | undefined, retrievedAt = new Date().toISOString()): Snapshot {
  const quoteAvailableAt = company.priceAvailableAt || company.quoteAvailableAt || retrievedAt;
  const quoteSource=company.priceSource||company.quoteSource||'Yahoo/Nasdaq bulk quote';
  const quote: Provenance = { source: quoteSource,...((company.priceUrl||quoteSource==='Nasdaq screener live')?{url:company.priceUrl||NASDAQ_SCREENER}:{}),rightsStatus:'unknown', periodEnd: quoteAvailableAt.slice(0, 10), availableAt: quoteAvailableAt, retrievedAt, currency: 'USD', confidence: quoteSource.includes('bundled') ? 'low' : 'medium' };
  const marketCapAvailableAt=company.marketCapAvailableAt||company.quoteAvailableAt||retrievedAt;
  const marketCapSource=company.marketCapSource||company.quoteSource||'Yahoo/Nasdaq bulk quote';
  const marketCapQuote:Provenance={source:marketCapSource,...((company.marketCapUrl||marketCapSource==='Nasdaq screener live')?{url:company.marketCapUrl||NASDAQ_SCREENER}:{}),rightsStatus:'unknown',periodEnd:marketCapAvailableAt.slice(0,10),availableAt:marketCapAvailableAt,retrievedAt,currency:'USD',confidence:marketCapSource.includes('bundled')?'low':'medium'};
  const snapshot: Snapshot = {
    symbol: company.ticker,
    name: company.name,
    cik: company.cik,
    description: 'الوصف غير متاح من مصدر موثق لهذه اللقطة.',
    asOf: retrievedAt,
    exchange: company.exchange,
    securityType: company.securityType??'unknown',
    listingStatus:company.listingStatus,
    price: company.price ?? null,
    dailyChange:company.dailyChange??null,
    marketCap: company.marketCap ?? null,
    volume: company.volume ?? null,
    averageVolume10d: company.averageVolume10d ?? null,
    return12m: company.return52w ?? null,
    low52w: company.low52w ?? null,
    high52w: company.high52w ?? null,
    confidence: 'C',
    deathSpiral: 'unknown',
    provenance: {},
    dataIssues: company.listingStatus==='not-confirmed-current'?['الإدراج الحالي غير مؤكد؛ يبقى السهم في الترتيب بدرجة كاملة دون نقاط استثمارية غير موثقة.']:[],
    research: { financials: false, valuation: false, analysts: false, sector: !!company.sector },
  };
  if(company.directoryUrl&&company.directoryAvailableAt){
    const identity:Provenance={source:'Nasdaq Trader official symbol directory',url:company.directoryUrl,periodEnd:company.directoryAvailableAt.slice(0,10),availableAt:company.directoryAvailableAt,retrievedAt,tag:company.securityName||company.securityType||'listed issue description',confidence:'high',rightsStatus:'unknown'};
    snapshot.provenance.exchange=identity;
    snapshot.provenance.securityType=identity;
  }
  if (snapshot.price != null) snapshot.provenance.price = quote;
  if(snapshot.dailyChange!=null)snapshot.provenance.dailyChange=quote;
  if (snapshot.marketCap != null) snapshot.provenance.marketCap = marketCapQuote;
  if (company.return52w != null) snapshot.provenance.return12m = quote
  if (company.low52w != null) snapshot.provenance.low52w = quote
  if (company.high52w != null) snapshot.provenance.high52w = quote
  if (!facts) { snapshot.dataIssues?.push('لا توجد تغطية SEC Frames أو Company Facts لهذه الشركة في الفترة الجماعية.'); snapshot.dataIssues?.push('وسيط السيولة لـ20 يومًا لا يُستنتج من متوسط 10 أيام؛ يحتاج تاريخًا فعليًا قبل PASS.'); return snapshot }
  if (facts.conflicts?.length) { snapshot.sourceConflicts = [...facts.conflicts]; snapshot.dataIssues?.push('يوجد تعارض موثق بين مصدرين أو قيمتين لنفس الفترة؛ لم يُخفَ التعارض.'); }
  if(facts.warnings?.length)snapshot.dataIssues?.push(...facts.warnings.map(item=>`[source-comparison] ${item}`));
  snapshot.dataIssues?.push('وسيط السيولة لـ20 يومًا لا يُستنتج من متوسط 10 أيام؛ يحتاج تاريخًا فعليًا قبل PASS.');

  const cleanFacts: BulkFundamentals = { conflicts: facts.conflicts };
  for (const key of ['revenue', 'netIncome', 'ocf', 'capex', 'shares', 'priorShares', 'cash', 'debtCurrent', 'debtNoncurrent','debtTotal','costOfRevenue','backlog','contractLiabilities'] as FundamentalKey[]) {
    const fact = facts[key];
    if (fact && Number.isFinite(fact.val) && usableEvidence(frameProvenance(fact, retrievedAt), retrievedAt)) cleanFacts[key] = fact;
  }
  facts = cleanFacts;
  for (const key of ['revenue', 'netIncome','cash'] as const) if (facts[key]) {
    snapshot[key] = facts[key]!.val;
    snapshot.provenance[key] = frameProvenance(facts[key]!, retrievedAt);
  }
  if(facts.costOfRevenue&&facts.revenue&&facts.costOfRevenue.end===facts.revenue.end&&facts.costOfRevenue.start===facts.revenue.start&&facts.revenue.val>0){
    snapshot.grossMargin=1-facts.costOfRevenue.val/facts.revenue.val;
    snapshot.provenance.grossMargin=derivedEvidence('Derived SEC revenue and cost of revenue',[frameProvenance(facts.revenue,retrievedAt),frameProvenance(facts.costOfRevenue,retrievedAt)],retrievedAt,'1 − cost of revenue / revenue')!;
  }
  if(facts.backlog){snapshot.backlog={kind:'remaining-performance-obligation',amount:facts.backlog.val,currency:'USD',asOf:facts.backlog.end,source:facts.backlog.url};snapshot.provenance.backlog=frameProvenance(facts.backlog,retrievedAt);}
  if(facts.contractLiabilities){snapshot.contractLiabilities={amount:facts.contractLiabilities.val,currency:'USD',asOf:facts.contractLiabilities.end,source:facts.contractLiabilities.url};snapshot.provenance.contractLiabilities=frameProvenance(facts.contractLiabilities,retrievedAt);}
  if (facts.ocf && facts.capex && facts.ocf.end === facts.capex.end && facts.ocf.start===facts.capex.start) {
    snapshot.fcf = facts.ocf.val - Math.abs(facts.capex.val);
    snapshot.provenance.fcf = derivedEvidence('Derived SEC cash flows',[frameProvenance(facts.ocf,retrievedAt),frameProvenance(facts.capex,retrievedAt)],retrievedAt,`${facts.ocf.tag} − ${facts.capex.tag}`)!;
  }
  const debt = facts.debtTotal?.val ?? (facts.debtCurrent && facts.debtNoncurrent && facts.debtCurrent.end===facts.debtNoncurrent.end ? facts.debtCurrent.val + facts.debtNoncurrent.val : null);
  if(debt!=null){snapshot.debt=debt;snapshot.provenance.debt=facts.debtTotal ? frameProvenance(facts.debtTotal,retrievedAt) : derivedEvidence('Derived SEC debt',[frameProvenance(facts.debtCurrent!,retrievedAt),frameProvenance(facts.debtNoncurrent!,retrievedAt)],retrievedAt,'current + noncurrent debt')!;}
  if (snapshot.marketCap && snapshot.revenue && snapshot.revenue > 0 && facts.cash && debt != null && facts.cash.end===snapshot.provenance.debt?.periodEnd && usableEvidence(marketCapQuote,retrievedAt)) {
    snapshot.evSales = (snapshot.marketCap + debt - facts.cash.val) / snapshot.revenue;
    snapshot.provenance.evSales = derivedEvidence('Derived from bulk market cap + SEC debt − SEC cash / SEC revenue',[snapshot.provenance.revenue,marketCapQuote,snapshot.provenance.cash,snapshot.provenance.debt],retrievedAt,'(marketCap + debt − cash) / revenue')!;
  }
  if (snapshot.marketCap && snapshot.revenue && snapshot.revenue > 0 && usableEvidence(marketCapQuote,retrievedAt)) {
    snapshot.ps = snapshot.marketCap / snapshot.revenue;
    snapshot.provenance.ps = derivedEvidence('Derived from bulk market cap / SEC revenue',[snapshot.provenance.revenue,marketCapQuote],retrievedAt,'marketCap / revenue')!;
  }
  if (facts.shares && facts.priorShares && facts.priorShares.val > 0) {
    snapshot.shareCountRatio = facts.shares.val / facts.priorShares.val;
    snapshot.dilution = snapshot.shareCountRatio - 1;
    snapshot.provenance.dilution = {...derivedEvidence('SEC reported share ratio; corporate actions unverified',[frameProvenance(facts.shares,retrievedAt),frameProvenance(facts.priorShares,retrievedAt)],retrievedAt,'current / prior − 1')!,periodStart:facts.priorShares.end,periodEnd:facts.shares.end};
    snapshot.provenance.shareCountRatio=snapshot.provenance.dilution;
    snapshot.splitAdjusted=false;
    // A material split changes the reported share count by more than 2x (or
    // below 0.5x for a reverse split). Such rows remain UNKNOWN rather than
    // being promoted with an unadjusted dilution figure.
    snapshot.dataIssues?.push('نسبة الأسهم المعلنة ليست دليلًا على مراجعة التجزئة؛ تعديل corporate actions غير متحقق.');
  }
  snapshot.research = { financials: !!snapshot.revenue, valuation: snapshot.evSales != null, analysts: false, sector: !!company.sector };
  return applyFinancingRisk(snapshot);
}
