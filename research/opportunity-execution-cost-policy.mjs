export const OPPORTUNITY_EXECUTION_COST_POLICY_VERSION = 'opportunity-round-trip-cost-v1';
export const OPPORTUNITY_EXECUTION_COST_CALIBRATION = 'ASSUMPTION_ONLY_UNCALIBRATED';
export const OPPORTUNITY_EXECUTION_COST_COMPONENTS = Object.freeze([
  'commissions_and_regulatory_fees',
  'bid_ask_spread_and_slippage',
  'market_impact',
]);

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const validSha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

function strictTimestamp(value) {
  if (!nonempty(value) || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return NaN;
  const day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`), parsed = Date.parse(value);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value.slice(0, 10) ? parsed : NaN;
}

/** Validate a positive, internally consistent but explicitly uncalibrated cost assumption. */
export function validateOpportunityExecutionCostPolicy(policy, expectedRoundTripBps, entryAt) {
  const errors = [];
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return ['a versioned execution cost policy is required'];
  if (policy.version !== OPPORTUNITY_EXECUTION_COST_POLICY_VERSION) errors.push(`execution cost policy version must be ${OPPORTUNITY_EXECUTION_COST_POLICY_VERSION}`);
  if (policy.calibrationStatus !== OPPORTUNITY_EXECUTION_COST_CALIBRATION) errors.push('execution costs must be explicitly marked as uncalibrated assumptions');
  if (policy.method !== 'component_sum_round_trip_bps') errors.push('execution cost method must be component_sum_round_trip_bps');
  if (!finite(expectedRoundTripBps) || expectedRoundTripBps <= 0 || expectedRoundTripBps > 10000) errors.push('round-trip execution cost must be positive and at most 10000 bps');
  if (!finite(policy.roundTripBps) || policy.roundTripBps <= 0 || policy.roundTripBps > 10000) errors.push('cost policy roundTripBps must be positive and at most 10000 bps');
  if (finite(expectedRoundTripBps) && finite(policy.roundTripBps) && Math.abs(expectedRoundTripBps - policy.roundTripBps) > 1e-8) {
    errors.push('cost policy roundTripBps contradicts the row round-trip cost');
  }
  const components = policy.components;
  if (!Array.isArray(components) || components.length !== OPPORTUNITY_EXECUTION_COST_COMPONENTS.length) {
    errors.push('cost policy must retain exactly three versioned components');
    return errors;
  }
  let componentTotal = 0;
  for (let index = 0; index < OPPORTUNITY_EXECUTION_COST_COMPONENTS.length; index += 1) {
    const expectedId = OPPORTUNITY_EXECUTION_COST_COMPONENTS[index];
    const component = components[index];
    if (!component || typeof component !== 'object' || Array.isArray(component) || component.id !== expectedId) {
      errors.push(`cost policy component ${index + 1} must be ${expectedId}`);
      continue;
    }
    if (!finite(component.roundTripBps) || component.roundTripBps <= 0 || component.roundTripBps > 10000) {
      errors.push(`${expectedId} cost must be positive round-trip bps`);
    } else componentTotal += component.roundTripBps;
    if (!nonempty(component.assumption)) errors.push(`${expectedId} must retain its assumption text`);
    const reference = component.sourceEvidenceRef;
    if (!reference || typeof reference !== 'object' || Array.isArray(reference)
      || !nonempty(reference.artifactId) || !nonempty(reference.recordId) || !nonempty(reference.source)
      || !nonempty(reference.evidenceRef) || !validSha256(reference.recordSha256)) {
      errors.push(`${expectedId} must retain a source evidence reference with artifact, record, source, locator, and SHA-256`);
    }
    const evidenceAt = strictTimestamp(reference?.availableAt), entryTime = strictTimestamp(entryAt);
    if (!Number.isFinite(evidenceAt) || !Number.isFinite(entryTime) || evidenceAt > entryTime) {
      errors.push(`${expectedId} evidence reference must be dated and available by entry`);
    }
  }
  if (finite(expectedRoundTripBps) && Math.abs(componentTotal - expectedRoundTripBps) > 1e-8) {
    errors.push('execution cost components do not sum to the row round-trip cost');
  }
  return errors;
}
