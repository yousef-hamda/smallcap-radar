/** Paired two-way issuer/time-block bootstrap for dependent stock outcomes. */

function seededRandom(seedText) {
  let state = 2166136261;
  for (const character of String(seedText)) { state ^= character.charCodeAt(0); state = Math.imul(state, 16777619); }
  return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 4294967296; };
}

function monthOrdinal(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)) return null;
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7));
  if (!Number.isInteger(year) || month < 1 || month > 12) return null;
  const parsed = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
  return year * 12 + month - 1;
}

function weightAuc(rows, score, weights) {
  const ranked = [];
  let positives = 0, negatives = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const weight = weights[index], value = score(rows[index]);
    if (!(weight > 0) || !Number.isFinite(value)) continue;
    const positiveWeight = rows[index].outcome?.label === 1 ? weight : 0;
    const negativeWeight = rows[index].outcome?.label === 0 ? weight : 0;
    if (!positiveWeight && !negativeWeight) continue;
    positives += positiveWeight;
    negatives += negativeWeight;
    ranked.push({value, positiveWeight, negativeWeight});
  }
  if (!positives || !negatives) return null;
  ranked.sort((a, b) => a.value - b.value);
  let negativeBefore = 0, concordant = 0;
  for (let start = 0; start < ranked.length;) {
    let end = start + 1, positiveTie = ranked[start].positiveWeight, negativeTie = ranked[start].negativeWeight;
    while (end < ranked.length && ranked[end].value === ranked[start].value) {
      positiveTie += ranked[end].positiveWeight;
      negativeTie += ranked[end].negativeWeight;
      end += 1;
    }
    concordant += positiveTie * (negativeBefore + negativeTie / 2);
    negativeBefore += negativeTie;
    start = end;
  }
  return concordant / (positives * negatives);
}

function contiguousRuns(months) {
  const runs = [];
  for (const month of months) {
    const run = runs.at(-1);
    if (!run || month !== run.at(-1) + 1) runs.push([month]);
    else run.push(month);
  }
  return runs;
}

function monthLabel(ordinal) {
  const year = Math.floor(ordinal / 12), month = ordinal % 12 + 1;
  return `${year}-${String(month).padStart(2, '0')}`;
}

/** Describe the independent contiguous month blocks available in a sample.
 * The learner uses this before fitting so a final test window that cannot
 * support its predeclared interval is rejected without consuming that window.
 */
export function independentTimeBlockCoverage(rows, {
  blockLengthMonths = 6, minimumIndependentBlocks = 8,
} = {}) {
  if (!rows||typeof rows[Symbol.iterator]!=='function') throw new TypeError('rows must be iterable');
  if (!Number.isSafeInteger(blockLengthMonths) || blockLengthMonths < 1) throw new TypeError('blockLengthMonths must be a positive integer');
  if (!Number.isSafeInteger(minimumIndependentBlocks) || minimumIndependentBlocks < 2) throw new TypeError('minimumIndependentBlocks must be an integer >= 2');
  const uniqueMonths=new Set();
  for(const row of rows){const month=monthOrdinal(row?.asOf);if(month!==null)uniqueMonths.add(month);}
  const monthOrdinals=[...uniqueMonths].sort((a,b)=>a-b);
  const runs = contiguousRuns(monthOrdinals).map(run => ({
    startMonth: monthLabel(run[0]),
    endMonth: monthLabel(run.at(-1)),
    monthCount: run.length,
    completeBlocks: Math.floor(run.length / blockLengthMonths),
  }));
  const independentBlocks = runs.reduce((sum, run) => sum + run.completeBlocks, 0);
  return {
    monthCount: monthOrdinals.length,
    runs,
    independentBlocks,
    blockLengthMonths,
    minimumIndependentBlocks,
    ready: independentBlocks >= minimumIndependentBlocks,
  };
}

function weightedTopDecileUtility(rows, score, weights) {
  // Match the point estimand: months with fewer than ten originally usable
  // observations do not define a top-decile cross-section, even if issuer
  // resampling later multiplies their effective row weight above ten.
  if (rows.length < 10) return null;
  const ranked = rows.map((row, index) => ({
    row, value: score(row), weight: weights[index],
    tie: String(row.securityMaster?.securityId ?? row.symbol ?? row.firmId ?? row.cik ?? ''),
  })).filter(item => item.weight > 0 && Number.isFinite(item.value))
    .sort((a, b) => b.value - a.value || (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0));
  if (ranked.some(item => !Number.isFinite(item.row.outcome?.netUtility))) return null;
  const total = ranked.reduce((sum, item) => sum + item.weight, 0);
  if (total < 10) return null;
  let target = total * .1, selected = 0, utility = 0;
  for (const item of ranked) {
    if (target <= 0) break;
    const take = Math.min(target, item.weight);
    utility += item.row.outcome.netUtility * take;
    selected += take;
    target -= take;
  }
  return selected ? utility / selected : null;
}

/**
 * Resample issuer clusters and contiguous calendar-month blocks together.
 * Candidate and benchmark AUCs are evaluated on the same weighted rows.
 * Returns null when there are too few independent time blocks or issuers for
 * an inferential interval; many stocks on a few dates cannot pass this gate.
 */
export function pairedIssuerTimeBlockAucDelta(rows, candidateScore, benchmarkScore, {
  seed = '', repetitions = 1000, blockLengthMonths = 6, minimumIndependentBlocks = 8,
  firmIdentity = row => row?.firmId ?? row?.firm ?? row?.cik ?? row?.companyId ?? row?.symbol,
} = {}) {
  if (!Array.isArray(rows) || typeof candidateScore !== 'function' || typeof benchmarkScore !== 'function') throw new TypeError('rows and paired score functions are required');
  if (!Number.isSafeInteger(repetitions) || repetitions < 100) throw new TypeError('repetitions must be an integer >= 100');
  if (!Number.isSafeInteger(blockLengthMonths) || blockLengthMonths < 1) throw new TypeError('blockLengthMonths must be a positive integer');
  if (!Number.isSafeInteger(minimumIndependentBlocks) || minimumIndependentBlocks < 2) throw new TypeError('minimumIndependentBlocks must be an integer >= 2');

  const usable = rows.filter(row => [0, 1].includes(row?.outcome?.label)
    && Number.isFinite(candidateScore(row)) && Number.isFinite(benchmarkScore(row))
    && monthOrdinal(row.asOf) !== null && String(firmIdentity(row) ?? '').trim());
  const firms = [...new Set(usable.map(row => String(firmIdentity(row)).trim()))].sort();
  const timeCoverage = independentTimeBlockCoverage(usable, {blockLengthMonths, minimumIndependentBlocks});
  const months = [...new Set(usable.map(row => monthOrdinal(row.asOf)))].sort((a, b) => a - b);
  const runs = contiguousRuns(months);
  const independentBlocks = timeCoverage.independentBlocks;
  if (firms.length < 20 || independentBlocks < minimumIndependentBlocks) return null;

  const starts = runs.flatMap(run => {
    const result = [];
    for (let index = 0; index + blockLengthMonths <= run.length; index += 1) result.push(run[index]);
    return result;
  });
  if (!starts.length) return null;
  const rowMonths = usable.map(row => monthOrdinal(row.asOf));
  const indexesByMonth = new Map(months.map(month => [month, []]));
  rowMonths.forEach((month, index) => indexesByMonth.get(month).push(index));
  const random = seededRandom(seed), deltas = [], utilityDeltas = [];
  const blocksPerSample = Math.ceil(months.length / blockLengthMonths);
  for (let iteration = 0; iteration < repetitions; iteration += 1) {
    const firmCounts = new Map();
    for (let index = 0; index < firms.length; index += 1) {
      const firm = firms[Math.floor(random() * firms.length)];
      firmCounts.set(firm, (firmCounts.get(firm) ?? 0) + 1);
    }
    const monthCounts = new Map();
    for (let block = 0; block < blocksPerSample; block += 1) {
      const start = starts[Math.floor(random() * starts.length)];
      for (let offset = 0; offset < blockLengthMonths; offset += 1) {
        const month = start + offset;
        monthCounts.set(month, (monthCounts.get(month) ?? 0) + 1);
      }
    }
    const weights = usable.map((row, index) => (firmCounts.get(String(firmIdentity(row)).trim()) ?? 0) * (monthCounts.get(rowMonths[index]) ?? 0));
    const candidate = weightAuc(usable, candidateScore, weights);
    const benchmark = weightAuc(usable, benchmarkScore, weights);
    if (candidate !== null && benchmark !== null) deltas.push(candidate - benchmark);

    let utilityTotal = 0, utilityMonthWeight = 0;
    for (const [month, monthWeight] of monthCounts) {
      if (!monthWeight) continue;
      const indexes = indexesByMonth.get(month) ?? [];
      const monthRows = indexes.map(index => usable[index]);
      const monthWeights = indexes.map(index => weights[index]);
      const candidateUtility = weightedTopDecileUtility(monthRows, candidateScore, monthWeights);
      const benchmarkUtility = weightedTopDecileUtility(monthRows, benchmarkScore, monthWeights);
      if (candidateUtility === null || benchmarkUtility === null) continue;
      utilityTotal += (candidateUtility - benchmarkUtility) * monthWeight;
      utilityMonthWeight += monthWeight;
    }
    if (utilityMonthWeight) utilityDeltas.push(utilityTotal / utilityMonthWeight);
  }
  if (deltas.length < repetitions * 0.9 || utilityDeltas.length < repetitions * 0.9) return null;
  deltas.sort((a, b) => a - b);
  utilityDeltas.sort((a, b) => a - b);
  const percentile = value => deltas[Math.max(0, Math.min(deltas.length - 1, Math.floor((deltas.length - 1) * value)))];
  const utilityPercentile = value => utilityDeltas[Math.max(0, Math.min(utilityDeltas.length - 1, Math.floor((utilityDeltas.length - 1) * value)))];
  return {
    method: 'paired two-way issuer-cluster and contiguous calendar-month moving-block bootstrap for AUC and top-decile net utility',
    repetitions: deltas.length,
    requestedRepetitions: repetitions,
    blockLengthMonths,
    distinctTestMonths: months.length,
    independentTimeBlocks: independentBlocks,
    issuerClusters: firms.length,
    lower95: percentile(0.025),
    median: percentile(0.5),
    upper95: percentile(0.975),
    topDecileNetUtilityDelta: {
      repetitions: utilityDeltas.length,
      lower95: utilityPercentile(0.025),
      median: utilityPercentile(0.5),
      upper95: utilityPercentile(0.975),
    },
  };
}
