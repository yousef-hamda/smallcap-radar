import {
  OPPORTUNITY_EXECUTION_COST_CALIBRATION,
  OPPORTUNITY_EXECUTION_COST_COMPONENTS,
  OPPORTUNITY_EXECUTION_COST_POLICY_VERSION,
} from '../research/opportunity-execution-cost-policy.mjs';

/** Test-only assumptions and references; never treat these as calibrated costs. */
export function syntheticOpportunityCostPolicy(roundTripBps, availableAt = '2019-01-01') {
  const first = roundTripBps / 3;
  const second = roundTripBps / 3;
  const amounts = [first, second, roundTripBps - first - second];
  return {
    version: OPPORTUNITY_EXECUTION_COST_POLICY_VERSION,
    method: 'component_sum_round_trip_bps',
    calibrationStatus: OPPORTUNITY_EXECUTION_COST_CALIBRATION,
    roundTripBps,
    components: OPPORTUNITY_EXECUTION_COST_COMPONENTS.map((id, index) => ({
      id,
      roundTripBps: amounts[index],
      assumption: `Synthetic test assumption for ${id}`,
      sourceEvidenceRef: {
        artifactId: 'synthetic-fixture',
        recordId: `synthetic-cost-${id}`,
        source: 'Synthetic test fixture',
        evidenceRef: `fixture://execution-cost/${id}`,
        recordSha256: `${String(index + 1).repeat(64)}`,
        availableAt,
      },
    })),
  };
}
