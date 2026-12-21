/** Read-only score-distribution and factor-contribution audit for a saved D1 run.
 * Usage: node scripts/audit-rating-distribution.mjs [database.sqlite] [run-id]
 * Output contains aggregate statistics only; it does not print symbols/payloads.
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import { summarizeComponentDiagnostics } from '../research/rating-replay-stats.mjs';

const scriptDirectory=path.dirname(fileURLToPath(import.meta.url));
const defaultDirectories=[
  path.resolve(scriptDirectory,'../.wrangler/state/v3/d1/miniflare-D1DatabaseObject'),
  '/app/data/state/v3/d1/miniflare-D1DatabaseObject',
];
const argument = process.argv[2];
if (argument === '--help' || argument === '-h') {
  process.stdout.write('Usage: node scripts/audit-rating-distribution.mjs [database.sqlite [run-id]]\n\nWith no arguments, audits the newest saved terminal run in the default local Wrangler D1 directory. Output contains aggregate statistics only.\n');
  process.exit(0);
}
let databasePath;
if (argument?.endsWith('.sqlite')) {
  databasePath = argument;
} else {
  const availableDatabases=defaultDirectories.flatMap((directory,priority)=>!existsSync(directory)?[]:readdirSync(directory)
    .filter(name => name.endsWith('.sqlite') && name !== 'metadata.sqlite')
    .map(name=>({path:path.join(directory,name),priority,modifiedAt:statSync(path.join(directory,name)).mtimeMs,name})));
  const selectedDatabase=availableDatabases.sort((a,b)=>a.priority-b.priority||b.modifiedAt-a.modifiedAt||a.name.localeCompare(b.name))[0];
  if (!selectedDatabase) {
    throw new Error(`No default local D1 database found. Checked: ${defaultDirectories.join(', ')}. Pass a database.sqlite path.`);
  }
  databasePath=selectedDatabase.path;
}
const requestedRunId = argument?.endsWith('.sqlite') ? process.argv[3] : argument;
const database = new DatabaseSync(databasePath, { readOnly: true });
try {
  const run = requestedRunId
    ? database.prepare('SELECT id,status,stage,updated_at FROM strategy_runs WHERE id=?').get(requestedRunId)
    : database.prepare("SELECT id,status,stage,updated_at FROM strategy_runs r WHERE status IN ('complete','partial') AND (stage>=13 OR source='import') AND EXISTS (SELECT 1 FROM fundamental_snapshots s WHERE s.run_id=r.id) ORDER BY updated_at DESC,created_at DESC LIMIT 1").get();
  assert.ok(run, requestedRunId ? `Run not found: ${requestedRunId}` : 'No terminal run with saved snapshots');
  const rows = database.prepare(`SELECT s.symbol,s.evaluation,r.score,r.rank_position,r.rubric_hash
    FROM fundamental_snapshots s LEFT JOIN opportunity_rankings r ON r.run_id=s.run_id AND r.symbol=s.symbol
    WHERE s.run_id=? ORDER BY s.symbol COLLATE BINARY`).all(run.id);
  assert.ok(rows.length, `No saved evaluations for run ${run.id}`);

  const factorIds = ['valuation','catalysts','financialStrength','earningsQuality','competitivePosition','downsideRisk','management','technicalTiming'];
  const weights = [25,20,15,12,10,10,5,3];
  const scores = [];
  const diagnosticRows = [];
  const modelInputCoverage = [];
  const sourceReviewCoverage = [];
  const algorithmicCoverage = [];
  const versions = new Set();
  const rubricHashes = new Set();
  const factorStats = new Map(factorIds.map((id,index) => [id, {
    weight: weights[index], grades: [], contributions: [], inputCoverage: [], reviewedCoverage: [], zero: 0, positive: 0, proxy: 0, reviewed: 0,
    inputCoverageKnown: 0, inputCoverageUnknown: 0,
  }]));
  let invalidRows = 0;
  let missingRankRows = 0;
  let bestRow = null;
  for (const row of rows) {
    const evaluation = JSON.parse(row.evaluation)?.opportunity;
    if (!evaluation || !Array.isArray(evaluation.factors) || evaluation.factors.length !== factorIds.length) {
      invalidRows += 1;
      continue;
    }
    diagnosticRows.push(evaluation);
    if (evaluation.version) versions.add(evaluation.version);
    if (evaluation.hash) rubricHashes.add(evaluation.hash);
    if (Number.isFinite(evaluation.modelInputCoveragePct)) modelInputCoverage.push(evaluation.modelInputCoveragePct);
    if (Number.isFinite(evaluation.coveragePct)) sourceReviewCoverage.push(evaluation.coveragePct);
    if (Number.isFinite(evaluation.algorithmicCoveragePct)) algorithmicCoverage.push(evaluation.algorithmicCoveragePct);
    let weightedHundredths = 0;
    for (let index=0; index<factorIds.length; index+=1) {
      const factor = evaluation.factors[index];
      assert.equal(factor.id, factorIds[index], `${row.symbol}: factor order/identity mismatch`);
      assert.equal(factor.weight, weights[index], `${row.symbol}/${factor.id}: weight mismatch`);
      assert.ok(Number.isFinite(factor.score) && factor.score >= 0 && factor.score <= 10, `${row.symbol}/${factor.id}: invalid grade`);
      const points = Math.round(factor.score * 100) * factor.weight / 1000;
      assert.ok(Math.abs(points - factor.points) < 1e-8, `${row.symbol}/${factor.id}: point contribution mismatch`);
      weightedHundredths += Math.round(factor.score * 100) * factor.weight;
      const stats = factorStats.get(factor.id);
      stats.grades.push(factor.score);
      stats.contributions.push(points);
      if (Number.isFinite(factor.modelInputCoveragePct)) {
        stats.inputCoverage.push(factor.modelInputCoveragePct);
        stats.inputCoverageKnown += 1;
      } else stats.inputCoverageUnknown += 1;
      stats.reviewedCoverage.push(Number.isFinite(factor.coveragePct) ? factor.coveragePct : 0);
      stats[factor.score === 0 ? 'zero' : 'positive'] += 1;
      stats[factor.proxy ? 'proxy' : 'reviewed'] += 1;
    }
    const recomputed = Math.round(weightedHundredths / 10) / 100;
    assert.equal(evaluation.score, recomputed, `${row.symbol}: factor sum does not reproduce final score`);
    if (row.score != null) assert.equal(row.score, recomputed, `${row.symbol}: ranking score differs from evaluation`);
    else missingRankRows += 1;
    if (!bestRow || recomputed > bestRow.score) {
      bestRow = {
        score: recomputed,
        rank: row.rank_position,
        factors: evaluation.factors.map(factor => ({
          id: factor.id,
          grade: factor.score,
          weight: factor.weight,
          points: factor.points,
          modelInputCoveragePct: Number.isFinite(factor.modelInputCoveragePct) ? factor.modelInputCoveragePct : null,
          sourceReviewCoveragePct: Number.isFinite(factor.coveragePct) ? factor.coveragePct : null,
          evidenceType: factor.proxy ? 'proxy' : 'reviewed',
        })),
      };
    }
    scores.push(recomputed);
  }
  assert.equal(invalidRows, 0, 'Saved evaluation rows are incomplete or malformed');
  const rankedRows = rows.filter(row => row.rank_position != null);
  assert.ok(rankedRows.length === 0 || rankedRows.length === rows.length, 'Saved run has a partial durable ranking');
  if (rankedRows.length) {
    rankedRows.sort((a,b)=>a.rank_position-b.rank_position);
    for (let index=0; index<rankedRows.length; index+=1) {
      const row = rankedRows[index];
      assert.equal(row.rank_position, index+1, `${row.symbol}: rank positions are not contiguous`);
      if (!index) continue;
      const previous = rankedRows[index-1];
      assert.ok(previous.score > row.score || (previous.score === row.score && previous.symbol < row.symbol), `${row.symbol}: rank order disagrees with score/symbol contract`);
    }
  }

  const sorted = [...scores].sort((a,b)=>a-b);
  const quantile = p => sorted[Math.min(sorted.length-1, Math.floor((sorted.length-1)*p))];
  const mean = values => values.length ? values.reduce((sum,value)=>sum+value,0)/values.length : 0;
  const summarizeFactor = stats => ({
    weight: stats.weight,
    meanGrade: Number(mean(stats.grades).toFixed(3)),
    maxGrade: Math.max(...stats.grades),
    zeroCount: stats.zero,
    positiveCount: stats.positive,
    meanPoints: Number(mean(stats.contributions).toFixed(3)),
    maxPoints: Number((stats.weight).toFixed(3)),
    meanModelInputCoveragePct: Number(mean(stats.inputCoverage).toFixed(2)),
    modelInputCoverageKnownCount: stats.inputCoverageKnown,
    modelInputCoverageUnknownCount: stats.inputCoverageUnknown,
    meanReviewedCoveragePct: Number(mean(stats.reviewedCoverage).toFixed(2)),
    proxyCount: stats.proxy,
    reviewedCount: stats.reviewed,
  });
  const report = {
    result: 'PASS',
    run: { id: run.id, status: run.status, stage: run.stage, updatedAt: run.updated_at },
    totalSavedRows: rows.length,
    evaluatedRows: scores.length,
    largeSavedRun: rows.length >= 5000,
    missingRankRows,
    rankingOrderCheck: rankedRows.length ? 'PASS' : 'NOT_STORED',
    savedHashCount: new Set(rows.map(row => row.rubric_hash).filter(Boolean)).size,
    score: {
      minimum: Math.min(...sorted),
      p10: quantile(0.1),
      median: quantile(0.5),
      p90: quantile(0.9),
      maximum: Math.max(...sorted),
      mean: Number(mean(sorted).toFixed(3)),
      zeroCount: sorted.filter(value=>value===0).length,
      above50Count: sorted.filter(value=>value>50).length,
      atOrBelow50Count: sorted.filter(value=>value<=50).length,
    },
    highestRatedRow: bestRow,
    coverage: {
      modelInputMeanPct: modelInputCoverage.length ? Number(mean(modelInputCoverage).toFixed(2)) : null,
      modelInputKnownRows: modelInputCoverage.length,
      modelInputUnknownRows: rows.length-modelInputCoverage.length,
      sourceReviewMeanPct: sourceReviewCoverage.length ? Number(mean(sourceReviewCoverage).toFixed(2)) : null,
      sourceReviewKnownRows: sourceReviewCoverage.length,
      algorithmicMeanPct: algorithmicCoverage.length ? Number(mean(algorithmicCoverage).toFixed(2)) : null,
    },
    versions: [...versions],
    rubricHashes: [...rubricHashes],
    factors: Object.fromEntries([...factorStats].map(([id,stats])=>[id,summarizeFactor(stats)])),
    componentDiagnostics: summarizeComponentDiagnostics(diagnosticRows),
    interpretation: 'Absolute rubric grades; aggregate quantiles do not establish predictive returns.',
  };
  process.stdout.write(`${JSON.stringify(report,null,2)}\n`);
} finally {
  database.close();
}
