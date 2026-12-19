import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveSecPitIssuerState, SEC_PIT_METRIC_IDS} from '../research/sec-pit-feature-state.mjs';

const maxAge = Object.fromEntries(SEC_PIT_METRIC_IDS.map(metric => [metric, 180]));
const metrics = (availableAt, overrides = {}) => Object.fromEntries(SEC_PIT_METRIC_IDS.map((metric, index) => {
  const unit = ['sharesOutstanding'].includes(metric) ? 'shares' : 'USD';
  const base = index % 4 === 0
    ? {status: 'available', value: String(100 + index), unit, periodEnd: '2024-01-01', availableAt, sources: [{accession: '0000000001-24-000001', unit, periodEnd: '2024-01-01', availableAtConservativeUtc: availableAt}]}
    : {status: 'missing', value: null, unit, sources: []};
  return [metric, {...base, ...overrides[metric]}];
}));
const state = (asOf, data) => ({schemaVersion: 'sec-pit-issuer-feature-state-v1', cik: 123, asOf, eventType: 'selected_metric_state_change', metrics: data});

test('issuer feature as-of join excludes future states and includes one exactly at its cutoff', () => {
  const first = state('2024-01-02T12:00:00Z', metrics('2024-01-02T12:00:00Z'));
  const secondMetrics = metrics('2024-04-02T12:00:00Z');
  secondMetrics.cash = {...secondMetrics.cash, status: 'available', value: '99', unit: 'USD', periodEnd: '2024-03-31', availableAt: '2024-04-02T12:00:00Z', sources: [{accession: '0000000001-24-000002', unit: 'USD', periodEnd: '2024-03-31', availableAtConservativeUtc: '2024-04-02T12:00:00Z'}]};
  const second = state('2024-04-02T12:00:00Z', secondMetrics);
  const before = resolveSecPitIssuerState([first, second], 123, '2024-01-02T11:59:59Z', maxAge);
  assert.equal(before.sourceStateAsOf, null);
  const atFirst = resolveSecPitIssuerState([first, second], 123, '2024-01-02T12:00:00Z', maxAge);
  assert.equal(atFirst.sourceStateAsOf, first.asOf);
  assert.equal(atFirst.metrics.revenue.value, '100');
  const beforeSecond = resolveSecPitIssuerState([first, second], 123, '2024-04-02T11:59:59Z', maxAge);
  assert.equal(beforeSecond.sourceStateAsOf, first.asOf);
  assert.equal(beforeSecond.metrics.cash.status, 'missing');
  const afterSecond = resolveSecPitIssuerState([first, second], 123, '2024-04-02T12:00:00Z', maxAge);
  assert.equal(afterSecond.sourceStateAsOf, second.asOf);
  assert.equal(afterSecond.metrics.cash.value, '99');
  assert.equal(afterSecond.metrics.revenue.value, '100', 'unchanged issuer metrics remain carried from the selected state');
});

test('issuer feature resolver applies explicit per-metric freshness and never carries stale values as usable', () => {
  const data = metrics('2024-01-02T12:00:00Z');
  const agePolicy = {...maxAge, revenue: 30};
  const resolved = resolveSecPitIssuerState([state('2024-01-02T12:00:00Z', data)], 123, '2024-03-15T12:00:00Z', agePolicy);
  assert.equal(resolved.metrics.revenue.status, 'stale');
  assert.equal(resolved.metrics.revenue.priorStatus, 'available');
  assert.equal(resolved.metrics.revenue.value, null);
  assert.equal(resolved.metrics.netIncome.status, 'missing');
});

test('issuer feature resolver refuses implicit age policies and invalid cutoff timestamps', () => {
  const event = state('2024-01-02T12:00:00Z', metrics('2024-01-02T12:00:00Z'));
  assert.throws(() => resolveSecPitIssuerState([event], 123, '2024-01-03T12:00:00Z'), /maxAgeDaysByMetric is required/);
  assert.throws(() => resolveSecPitIssuerState([event], 123, '2024-01-03'), /explicit UTC/);
  assert.throws(() => resolveSecPitIssuerState([event], 123, '2024-02-30T12:00:00Z', maxAge), /real UTC/);
  assert.throws(() => resolveSecPitIssuerState([event], 123, '2024-01-03T12:00:00Z', {...maxAge, cash: 0}), /positive finite/);
});

test('issuer feature resolver accepts explicit UTC fractional seconds without normalizing the instant', () => {
  const fractional = state('2024-01-02T12:00:00.125Z', metrics('2024-01-02T12:00:00.125Z'));
  const resolved = resolveSecPitIssuerState([fractional], 123, '2024-01-02T12:00:00.126Z', maxAge);
  assert.equal(resolved.sourceStateAsOf, fractional.asOf);
  assert.equal(resolved.metrics.revenue.value, '100');
  const justBefore = resolveSecPitIssuerState([fractional], 123, '2024-01-02T12:00:00.12Z', maxAge);
  assert.equal(justBefore.sourceStateAsOf, null);
});

test('issuer feature resolver rejects future availability, future periods and unordered events', () => {
  const data = metrics('2024-01-02T12:00:00Z');
  data.revenue.availableAt = '2024-01-04T12:00:00Z';
  assert.throws(() => resolveSecPitIssuerState([state('2024-01-02T12:00:00Z', data)], 123, '2024-01-03T12:00:00Z', maxAge), /availability is later/);
  const futurePeriod = metrics('2024-01-02T12:00:00Z');
  futurePeriod.revenue.periodEnd = '2024-01-04';
  assert.throws(() => resolveSecPitIssuerState([state('2024-01-02T12:00:00Z', futurePeriod)], 123, '2024-01-03T12:00:00Z', maxAge), /periodEnd is later/);
  const first = state('2024-04-02T12:00:00Z', metrics('2024-04-02T12:00:00Z'));
  const second = state('2024-01-02T12:00:00Z', metrics('2024-01-02T12:00:00Z'));
  assert.throws(() => resolveSecPitIssuerState([first, second], 123, '2024-05-01T12:00:00Z', maxAge), /strictly ordered/);
});

test('issuer feature resolver rejects facts published after their declared feature-state event', () => {
  const data = metrics('2024-01-03T12:00:00Z');
  const event = state('2024-01-02T12:00:00Z', data);
  assert.throws(() => resolveSecPitIssuerState([event], 123, '2024-01-04T12:00:00Z', maxAge), /later than its feature-state event/);
});
