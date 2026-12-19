import {createHash} from 'node:crypto';
import {resolveSecPitIssuerStateFromEvent, SEC_PIT_METRIC_IDS} from './sec-pit-feature-state.mjs';

export const SEC_PIT_MONTHLY_PANEL_SCHEMA = 'sec-pit-issuer-monthly-feature-panel-v1';
export const SEC_PIT_MONTHLY_MAX_AGE_DAYS = Object.freeze(Object.fromEntries(SEC_PIT_METRIC_IDS.map(metric => [metric, 183])));

function parseMonth(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}$/.test(value)) throw new TypeError(`${label} must be YYYY-MM`);
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7));
  if (!Number.isInteger(year) || month < 1 || month > 12) throw new TypeError(`${label} is not a valid calendar month`);
  return year * 12 + month - 1;
}

function monthLabel(ordinal) {
  const year = Math.floor(ordinal / 12), month = ordinal % 12 + 1;
  return `${year}-${String(month).padStart(2, '0')}`;
}

function monthEndCutoff(ordinal) {
  const year = Math.floor(ordinal / 12), month = ordinal % 12 + 1;
  const end = new Date(Date.UTC(year, month, 0));
  return `${end.toISOString().slice(0, 10)}T23:59:59.000Z`;
}

function compareUtc(left, right) {
  const a = Date.parse(left), b = Date.parse(right);
  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new TypeError('event times must be valid UTC timestamps');
  return a - b;
}

/**
 * Resolve a sorted CIK event timeline to monthly issuer states. The output is
 * intentionally issuer-only and must not be treated as stock-level training data.
 */
export function resolveIssuerMonthlyRows(events, throughMonth, maxAgeDaysByMetric = SEC_PIT_MONTHLY_MAX_AGE_DAYS) {
  if (!Array.isArray(events) || !events.length) return [];
  if (!Number.isSafeInteger(events[0]?.cik) || events[0].cik <= 0) throw new TypeError('events must belong to a positive CIK');
  const cik = events[0].cik, lastMonth = parseMonth(throughMonth, 'throughMonth');
  const cutoffPolicyHash = createHash('sha256').update(JSON.stringify({schemaVersion: SEC_PIT_MONTHLY_PANEL_SCHEMA, throughMonth, maxAgeDaysByMetric})).digest('hex');
  let previousTime = -Infinity;
  for (const event of events) {
    if (!event || event.schemaVersion !== 'sec-pit-issuer-feature-state-v1' || event.cik !== cik) throw new TypeError('events must contain one valid CIK timeline');
    const eventTime = Date.parse(event.asOf);
    if (!Number.isFinite(eventTime) || eventTime <= previousTime) throw new Error('issuer feature events must be strictly ordered with unique timestamps');
    previousTime = eventTime;
  }
  const firstMonth = parseMonth(events[0].asOf.slice(0, 7), 'first event month');
  const rows = [];
  let eventIndex = 0, selected = null;
  for (let month = firstMonth; month <= lastMonth; month += 1) {
    const asOf = monthEndCutoff(month);
    while (eventIndex < events.length && compareUtc(events[eventIndex].asOf, asOf) <= 0) selected = events[eventIndex++];
    if (!selected) continue;
    const resolved = resolveSecPitIssuerStateFromEvent(selected, cik, asOf, maxAgeDaysByMetric);
    const ageDays = (Date.parse(asOf) - Date.parse(selected.asOf)) / 86_400_000;
    rows.push({
      schemaVersion: SEC_PIT_MONTHLY_PANEL_SCHEMA,
      grain: 'issuer CIK × complete calendar month; not a listed-security observation',
      cik,
      month: monthLabel(month),
      asOf,
      panelCutoffMonth: throughMonth,
      cutoffPolicyHash,
      historyStartStatus: 'left-truncated-first-known-feature-event',
      sourceStateAsOf: resolved.sourceStateAsOf,
      sourceStateAgeDays: ageDays,
      maxAgeDaysByMetric,
      fsdsCorroboration: 'not-joined-per-fact',
      metrics: resolved.metrics,
    });
  }
  return rows;
}

/** Latest month that is fully covered by the source event cutoff. */
export function latestCompleteSourceMonth(lastEventAsOf) {
  if (typeof lastEventAsOf !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(lastEventAsOf)) throw new TypeError('lastEventAsOf must be a UTC timestamp');
  const parsed = Date.parse(lastEventAsOf);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== lastEventAsOf.slice(0, 10)) throw new TypeError('lastEventAsOf must be a real UTC timestamp');
  const date = lastEventAsOf.slice(0, 10);
  const year = Number(date.slice(0, 4)), month = Number(date.slice(5, 7)), day = Number(date.slice(8, 10));
  const finalDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day === finalDay ? `${year}-${String(month).padStart(2, '0')}` : monthLabel(year * 12 + month - 2);
}
