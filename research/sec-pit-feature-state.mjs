const DAY_MS = 86_400_000;
const METRICS = [
  'revenue', 'netIncome', 'operatingCashFlow', 'operatingCashFlowContinuingOperations',
  'capitalExpenditure', 'capitalExpenditureContinuingOperations', 'cash',
  'currentBorrowingComponent', 'noncurrentBorrowingComponent', 'sharesOutstanding',
];

function utcTimestamp(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) throw new TypeError(`${label} must be an explicit UTC Z timestamp`);
  const parsed = Date.parse(value);
  const fraction = value.match(/\.(\d{1,3})Z$/)?.[1];
  const normalized = fraction ? value.replace(/\.\d{1,3}Z$/, `.${fraction.padEnd(3, '0')}Z`) : value.replace(/Z$/, '.000Z');
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== normalized) throw new TypeError(`${label} is not a real UTC timestamp`);
  return parsed;
}

function validateAgePolicy(policy) {
  if (!policy || typeof policy !== 'object') throw new TypeError('maxAgeDaysByMetric is required; staleness must be explicit');
  for (const metric of METRICS) {
    const days = policy[metric];
    if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) throw new TypeError(`maxAgeDaysByMetric.${metric} must be a positive finite number`);
  }
}

/**
 * Select the latest issuer feature-state event at or before a trading signal.
 * This is CIK-level only and deliberately requires a caller-supplied staleness
 * policy. It never joins a CIK to a ticker/security or invents Opportunity grades.
 */
export function resolveSecPitIssuerStateFromEvent(selected, cik, signalAsOf, maxAgeDaysByMetric) {
  if (!Number.isSafeInteger(cik) || cik <= 0) throw new TypeError('cik must be a positive safe integer');
  const signalTime = utcTimestamp(signalAsOf, 'signalAsOf');
  validateAgePolicy(maxAgeDaysByMetric);
  if (selected === null) return {cik, signalAsOf, sourceStateAsOf: null, metrics: Object.fromEntries(METRICS.map(metric => [metric, {status: 'missing', value: null, ageDays: null, sources: []}]))};
  if (!selected || selected.schemaVersion !== 'sec-pit-issuer-feature-state-v1' || selected.cik !== cik) throw new TypeError('selected event must be a valid feature state for the requested CIK');
  const stateTime = utcTimestamp(selected.asOf, 'event.asOf');
  if (stateTime > signalTime) throw new Error('selected issuer feature event is later than signalAsOf');
  const signalDate = signalAsOf.slice(0, 10);
  const stateDate = selected.asOf.slice(0, 10);
  const metrics = {};
  for (const metric of METRICS) {
    const record = selected.metrics?.[metric];
    if (!record || !['available', 'missing', 'conflict'].includes(record.status)) throw new TypeError(`feature state is missing a valid ${metric} metric`);
    if (!Array.isArray(record.sources)) throw new TypeError(`${metric}.sources must be an array`);
    for (const source of record.sources) {
      const sourceAvailableAt = utcTimestamp(source.availableAtConservativeUtc, `${metric}.source.availableAtConservativeUtc`);
      if (sourceAvailableAt > signalTime) throw new Error(`${metric} source availability is later than signalAsOf`);
      if (sourceAvailableAt > stateTime) throw new Error(`${metric} source availability is later than its feature-state event`);
      if (typeof source.periodEnd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(source.periodEnd) || source.periodEnd > signalDate) throw new Error(`${metric} source periodEnd is later than the signal date`);
      if (source.periodEnd > stateDate) throw new Error(`${metric} source periodEnd is later than its feature-state event`);
    }
    if (record.status === 'available') {
      if (record.sources.length === 0 || record.value === null || !Number.isFinite(Number(record.value))) throw new Error(`${metric} available state lacks a finite value or sources`);
      const availableAt = utcTimestamp(record.availableAt, `${metric}.availableAt`);
      if (availableAt > signalTime) throw new Error(`${metric} availability is later than signalAsOf`);
      if (availableAt > stateTime) throw new Error(`${metric} availability is later than its feature-state event`);
      if (typeof record.periodEnd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(record.periodEnd) || record.periodEnd > signalDate) throw new Error(`${metric} periodEnd is later than the signal date`);
      if (record.periodEnd > stateDate) throw new Error(`${metric} periodEnd is later than its feature-state event`);
      const ageDays = (signalTime - availableAt) / DAY_MS;
      if (ageDays > maxAgeDaysByMetric[metric]) {
        metrics[metric] = {...record, status: 'stale', priorStatus: 'available', value: null, ageDays, freshnessStatus: 'stale'};
      } else {
        metrics[metric] = {...record, ageDays, freshnessStatus: 'current'};
      }
    } else {
      if (record.value !== null || (record.status === 'missing' && record.sources.length) || (record.status === 'conflict' && record.sources.length < 2)) throw new Error(`${metric} non-available state has inconsistent value or lineage`);
      metrics[metric] = {...record, ageDays: null, freshnessStatus: record.status};
    }
  }
  return {cik, signalAsOf, sourceStateAsOf: selected.asOf, metrics};
}

export function resolveSecPitIssuerState(events, cik, signalAsOf, maxAgeDaysByMetric) {
  if (!Number.isSafeInteger(cik) || cik <= 0) throw new TypeError('cik must be a positive safe integer');
  const signalTime = utcTimestamp(signalAsOf, 'signalAsOf');
  validateAgePolicy(maxAgeDaysByMetric);
  if (!Array.isArray(events)) throw new TypeError('events must be an array');
  let selected = null, previousTime = -Infinity;
  for (const event of events) {
    if (!event || event.schemaVersion !== 'sec-pit-issuer-feature-state-v1' || event.cik !== cik) throw new TypeError('events must contain only valid feature states for the requested CIK');
    const eventTime = utcTimestamp(event.asOf, 'event.asOf');
    if (eventTime <= previousTime) throw new Error('issuer feature events must be strictly ordered with unique timestamps');
    previousTime = eventTime;
    if (eventTime <= signalTime) selected = event;
  }
  return resolveSecPitIssuerStateFromEvent(selected, cik, signalAsOf, maxAgeDaysByMetric);
}

export {METRICS as SEC_PIT_METRIC_IDS};
