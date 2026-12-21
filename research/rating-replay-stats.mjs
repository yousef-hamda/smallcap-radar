const quantile = (values, probability) => {
  if (!values.length) return null;
  const position = (values.length - 1) * probability;
  const lower = Math.floor(position), upper = Math.ceil(position);
  return values[lower] + (values[upper] - values[lower]) * (position - lower);
};

export function hasUsableRatingInputs(row) {
  return row.factors.some(factor=>factor.modelInputCoveragePct>0
    ||(factor.evidenced===true&&factor.coveragePct>0&&factor.sources?.length>0));
}

export function validateArchivedRubricIdentities({ strategyHash, strategyId, evaluationHashes, rankingHashes, expectedRowCount }) {
  if (!Number.isInteger(expectedRowCount) || expectedRowCount < 1
    || !Array.isArray(evaluationHashes) || !Array.isArray(rankingHashes)
    || evaluationHashes.length !== expectedRowCount || rankingHashes.length !== expectedRowCount)
    throw new Error('Archived evaluation or ranking rubric identities are incomplete');
  const [rubricHash] = evaluationHashes;
  if (typeof rubricHash !== 'string' || !rubricHash
    || evaluationHashes.some(hash => hash !== rubricHash)
    || rankingHashes.some(hash => hash !== rubricHash)
    || strategyHash !== `${strategyId}:${rubricHash}`)
    throw new Error('Archived run, evaluation, and ranking rubric identities are missing or disagree');
  return rubricHash;
}

/** Summarize existing component traces without changing the saved rubric or scores. */
export function summarizeComponentDiagnostics(rows) {
  const factors = new Map();
  for (const row of rows) for (const factor of row.factors ?? []) {
    const state = factors.get(factor.id) ?? { rows: 0, factorConflictRows: 0, factorConflictEntries: 0, components: new Map() };
    state.rows += 1;
    if (factor.conflicts?.length) {
      state.factorConflictRows += 1;
      state.factorConflictEntries += factor.conflicts.length;
    }
    const inputs = factor.calculation?.inputs ?? [];
    const weightedComponents = new Set();
    const gradedComponents = new Set();
    for (const input of inputs) {
      const weightMatch = /^(.+):weight$/.exec(input.name);
      if (weightMatch) weightedComponents.add(weightMatch[1]);
      const match = /^(.+):grade$/.exec(input.name);
      if (!match) continue;
      gradedComponents.add(match[1]);
      const component = state.components.get(match[1]) ?? { observedZero: 0, observedPositive: 0, missingZero: 0, withheldConflict: 0, withheldInstrument: 0, traceMissing: 0, other: 0 };
      if (typeof input.value === 'number' && Number.isFinite(input.value) && input.value === 0) component.observedZero += 1;
      else if (typeof input.value === 'number' && Number.isFinite(input.value)) component.observedPositive += 1;
      else if (input.value === 'missing-zero') component.missingZero += 1;
      else if (input.value === 'withheld-conflict') component.withheldConflict += 1;
      else if (input.value === 'withheld-instrument') component.withheldInstrument += 1;
      else component.other += 1;
      state.components.set(match[1], component);
    }
    for (const name of weightedComponents) {
      const component = state.components.get(name) ?? { observedZero: 0, observedPositive: 0, missingZero: 0, withheldConflict: 0, withheldInstrument: 0, traceMissing: 0, other: 0 };
      if (!gradedComponents.has(name)) component.traceMissing += 1;
      state.components.set(name, component);
    }
    factors.set(factor.id, state);
  }
  return Object.fromEntries([...factors].sort(([a], [b]) => a.localeCompare(b)).map(([id, state]) => [id, {
    rows: state.rows,
    factorConflictRows: state.factorConflictRows,
    factorConflictEntries: state.factorConflictEntries,
    components: Object.fromEntries([...state.components].sort(([a], [b]) => a.localeCompare(b))),
  }]));
}

export function summarizeRatingReplay(rows) {
  if (!rows.length) throw new Error('rating replay requires at least one row');
  const scores = rows.map(row => row.score).sort((a,b)=>a-b);
  if (scores.some(score => !Number.isFinite(score) || score < 0 || score > 100)) throw new Error('rating replay contains an invalid score');
  const sum = scores.reduce((total,score)=>total+score,0);
  const factors = new Map();
  for (const row of rows) for (const factor of row.factors) {
    const state = factors.get(factor.id) ?? { rows: 0, gradeSum: 0, pointsSum: 0, zero: 0, inputCoverage: 0, inputCoverageRows: 0, sourceCoverage: 0, sourceCoverageRows: 0 };
    state.rows++;
    state.gradeSum += factor.score;
    state.pointsSum += factor.points;
    if (factor.score === 0) state.zero++;
    if (Number.isFinite(factor.modelInputCoveragePct)) { state.inputCoverage += factor.modelInputCoveragePct; state.inputCoverageRows++; }
    if (Number.isFinite(factor.coveragePct)) { state.sourceCoverage += factor.coveragePct; state.sourceCoverageRows++; }
    factors.set(factor.id,state);
  }
  const bins = [
    { range: '[0,10)', count: scores.filter(score=>score<10).length },
    { range: '[10,20)', count: scores.filter(score=>score>=10&&score<20).length },
    { range: '[20,30)', count: scores.filter(score=>score>=20&&score<30).length },
    { range: '[30,40)', count: scores.filter(score=>score>=30&&score<40).length },
    { range: '[40,50]', count: scores.filter(score=>score>=40&&score<=50).length },
    { range: '(50,60]', count: scores.filter(score=>score>50&&score<=60).length },
    { range: '(60,70]', count: scores.filter(score=>score>60&&score<=70).length },
    { range: '(70,80]', count: scores.filter(score=>score>70&&score<=80).length },
    { range: '(80,90]', count: scores.filter(score=>score>80&&score<=90).length },
    { range: '(90,100]', count: scores.filter(score=>score>90&&score<=100).length },
  ];
  return {
    count: rows.length,
    minimum: scores[0],
    p10: quantile(scores,.1),
    p25: quantile(scores,.25),
    median: quantile(scores,.5),
    mean: sum/scores.length,
    p75: quantile(scores,.75),
    p90: quantile(scores,.9),
    p95: quantile(scores,.95),
    maximum: scores.at(-1),
    zero: scores.filter(score=>score===0).length,
    above50: scores.filter(score=>score>50).length,
    bins,
    factors: Object.fromEntries([...factors.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([id,state])=>[id,{
      rows: state.rows,
      meanGrade: state.gradeSum/state.rows,
      meanPoints: state.pointsSum/state.rows,
      zeroGrades: state.zero,
      meanModelInputCoveragePct: state.inputCoverageRows ? state.inputCoverage/state.inputCoverageRows : null,
      meanSourceReviewCoveragePct: state.sourceCoverageRows ? state.sourceCoverage/state.sourceCoverageRows : null,
    }]))
  };
}
