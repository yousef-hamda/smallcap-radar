/** Re-evaluate one archived saved run with the current local Opportunity code.
 * This is a historical-input rubric replay, never a current-production or
 * investment-performance result. Reads the database in SQLite read-only mode.
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alignSnapshotFinancials } from '../.test-build/financial-integrity.mjs';
import { peerObservation, peerContext, uniqueIssuerPeers } from '../.test-build/opportunity-peers.mjs';
import { evaluateOpportunityDossier, opportunityDossierFromSnapshot } from '../.test-build/opportunity-dossier.mjs';
import { applyFinancingRisk } from '../.test-build/financing-risk.mjs';
import { OPPORTUNITY_SPEC, opportunitySpecHash } from '../.test-build/opportunity-spec.mjs';
import { hasUsableRatingInputs, summarizeRatingReplay, validateArchivedRubricIdentities } from './rating-replay-stats.mjs';

const sha256File = file => new Promise((resolve,reject)=>{
  const hash=createHash('sha256');
  const stream=createReadStream(file);
  stream.on('data',chunk=>hash.update(chunk));
  stream.on('error',reject);
  stream.on('end',()=>resolve(hash.digest('hex')));
});
const sha256GzipContents = file => new Promise((resolve,reject)=>{
  const hash=createHash('sha256');
  const stream=createReadStream(file).pipe(createGunzip());
  stream.on('data',chunk=>hash.update(chunk));
  stream.on('error',reject);
  stream.on('end',()=>resolve(hash.digest('hex')));
});

function options(argv) {
  const result={};
  for(let index=0;index<argv.length;index++){
    if(!argv[index].startsWith('--')||!argv[index+1])throw new Error('Expected --database PATH --archive GZIP_PATH --run-id ID [--output PATH]');
    result[argv[index].slice(2)]=argv[++index];
  }
  if(!result.database||!result.archive||!result['run-id'])throw new Error('Expected --database PATH --archive GZIP_PATH --run-id ID [--output PATH]');
  return result;
}

export async function replayArchivedRating({ databasePath, runId, archivePath = null }) {
  if(!archivePath)throw new Error('A gzip source archive is required so the SQLite input can be provenance-checked');
  const databaseSha256=await sha256File(databasePath);
  let sourceArchive=null;
  if(archivePath){
    const [archiveSha256,archiveContentSha256]=await Promise.all([sha256File(archivePath),sha256GzipContents(archivePath)]);
    if(archiveContentSha256!==databaseSha256)throw new Error('Uncompressed archive content does not match the selected SQLite database');
    sourceArchive={path:path.resolve(archivePath),sha256:archiveSha256,uncompressedSha256:archiveContentSha256};
  }
  const database=new DatabaseSync(databasePath,{readOnly:true});
  try {
    database.exec('PRAGMA query_only=ON');
    const run=database.prepare('SELECT id,created_at,updated_at,status,source,stage,processed,total,failed,universe_total,strategy_hash FROM strategy_runs WHERE id=?').get(runId);
    if(!run)throw new Error(`Archived run not found: ${runId}`);
    const counts=database.prepare('SELECT COUNT(*) AS snapshots,COUNT(DISTINCT symbol) AS distinct_symbols FROM fundamental_snapshots WHERE run_id=?').get(runId);
    const rankCounts=database.prepare('SELECT COUNT(*) AS rankings,COUNT(DISTINCT symbol) AS distinct_symbols,MIN(rank_position) AS first_rank,MAX(rank_position) AS last_rank,COUNT(DISTINCT rank_position) AS distinct_ranks,COUNT(DISTINCT rubric_hash) AS rubric_count,MIN(rubric_hash) AS rubric_hash FROM opportunity_rankings WHERE run_id=?').get(runId);
    if(counts.snapshots===0||counts.snapshots!==counts.distinct_symbols)throw new Error('Archived snapshot universe is empty or has duplicate symbols');
    if(rankCounts.rankings!==counts.snapshots||rankCounts.distinct_symbols!==counts.snapshots||rankCounts.distinct_ranks!==counts.snapshots||rankCounts.first_rank!==1||rankCounts.last_rank!==counts.snapshots||rankCounts.rubric_count!==1){
      throw new Error('Archived ranking is incomplete, non-contiguous, or has mixed rubrics');
    }
    const rows=database.prepare('SELECT symbol,as_of,payload,evaluation FROM fundamental_snapshots WHERE run_id=? ORDER BY symbol').all(runId);
    const evaluationHashes=[];
    const classCounts=new Map();
    for(const row of rows){
      const payload=JSON.parse(row.payload), saved=JSON.parse(row.evaluation);
      const savedOpportunity=saved?.opportunity;
      evaluationHashes.push(savedOpportunity?.hash ?? null);
      if(payload.symbol!==row.symbol)throw new Error(`Snapshot symbol disagrees with row key (${row.symbol})`);
      if(payload.securityType==='common'&&Number(payload.cik)>0)classCounts.set(Number(payload.cik),(classCounts.get(Number(payload.cik))??0)+1);
      row.parsedPayload=payload;
    }
    const archivedRanks=database.prepare('SELECT symbol,score,rank_position,rubric_hash FROM opportunity_rankings WHERE run_id=? ORDER BY rank_position').all(runId);
    const archivedRubricHash=validateArchivedRubricIdentities({
      strategyHash:run.strategy_hash,
      strategyId:OPPORTUNITY_SPEC.id,
      evaluationHashes,
      rankingHashes:archivedRanks.map(row=>row.rubric_hash),
      expectedRowCount:counts.snapshots,
    });
    if(rankCounts.rubric_hash!==archivedRubricHash)throw new Error('Archived rank rubric summary disagrees with row identities');
    const savedBySymbol=new Map(rows.map(row=>[row.symbol,JSON.parse(row.evaluation).opportunity.score]));
    for(let index=0;index<archivedRanks.length;index++){
      const row=archivedRanks[index],savedScore=savedBySymbol.get(row.symbol);
      if(row.rank_position!==index+1||!Number.isFinite(savedScore)||row.score!==savedScore)throw new Error(`Archived rank does not match its saved evaluation at position ${index+1}`);
      if(index){
        const previous=archivedRanks[index-1];
        if(previous.score<row.score||(previous.score===row.score&&previous.symbol>=row.symbol))throw new Error(`Archived ranking order is invalid at position ${index+1}`);
      }
    }
    const peers=uniqueIssuerPeers(rows.flatMap(row=>{const observation=peerObservation(row.parsedPayload);return observation?[observation]:[]}));
    const replay=[];
    let modifiedSnapshots=0,peerModels=0,intrinsicModels=0,candidateReviews=0;
    const asOfDates=[];
    for(const row of rows){
      const before=row.parsedPayload;
      const after=applyFinancingRisk(alignSnapshotFinancials(before));
      if(Number(after.cik)>0)after.issuerCommonListingCount=classCounts.get(Number(after.cik))??0;
      if(JSON.stringify(before)!==JSON.stringify(after))modifiedSnapshots++;
      after.peerContext=peerContext(after,peers);
      if(after.peerContext.grade!=null)peerModels++;
      const evaluation=evaluateOpportunityDossier(after,opportunityDossierFromSnapshot(after));
      if(evaluation.thesis.valuation.status==='available')intrinsicModels++;
      if(evaluation.thesis.action==='candidate-review')candidateReviews++;
      if(evaluation.factors.length!==8||!Number.isFinite(evaluation.score)||evaluation.score<0||evaluation.score>100||evaluation.rankingEligible!==true){
        throw new Error(`Current evaluator returned an invalid or non-rankable row (${row.symbol})`);
      }
      const recomputed=Math.round(evaluation.factors.reduce((sum,factor)=>{
        if(!Number.isFinite(factor.score)||factor.score<0||factor.score>10)throw new Error(`Invalid grade (${row.symbol}/${factor.id})`);
        return sum+Math.round(factor.score*100)*factor.weight;
      },0)/10)/100;
      if(evaluation.score!==recomputed)throw new Error(`Current score does not reproduce from factors (${row.symbol})`);
      if(row.as_of)asOfDates.push(row.as_of);
      replay.push({score:evaluation.score,factors:evaluation.factors});
    }
    const distribution=summarizeRatingReplay(replay);
    const rowsWithUsableModelInputs=replay.filter(hasUsableRatingInputs).length;
    const dbParentId=runId.split(':')[0];
    const parentRun=dbParentId===runId?null:database.prepare('SELECT id,status,source,stage,processed,total,failed,universe_total FROM strategy_runs WHERE id=?').get(dbParentId)??null;
    return {
      status:rowsWithUsableModelInputs===0
        ? 'HISTORICAL_REPLAY_BLOCKED_NO_USABLE_CURRENT_PIT_INPUTS'
        : 'HISTORICAL_INPUT_REPLAY_NOT_CURRENT_PRODUCTION_OR_PERFORMANCE',
      interpretation:'Current local rubric applied to saved historical snapshots. This does not establish the current production distribution, security survivorship, or investment performance.',
      sourceDatabase:{path:path.resolve(databasePath),bytes:(await fs.stat(databasePath)).size,sha256:databaseSha256,archive:sourceArchive},
      archivedRun:{id:run.id,createdAt:run.created_at,updatedAt:run.updated_at,status:run.status,source:run.source,stage:run.stage,processed:run.processed,total:run.total,failed:run.failed,universeTotal:run.universe_total,strategyHash:run.strategy_hash,parentRun,snapshotRows:counts.snapshots,rankingRows:rankCounts.rankings,archivedRubricHash,archivedRankRubricHash:rankCounts.rubric_hash,archivedRankRubricCount:rankCounts.rubric_count,archivedRankIntegrity:'PASS',asOfRange:asOfDates.length?{first:[...asOfDates].sort()[0],last:[...asOfDates].sort().at(-1)}:null},
      replayRubric:{version:OPPORTUNITY_SPEC.version,hash:opportunitySpecHash()},
      replayChecks:{allRowsRankable:true,allFactorGradesBounded:true,allScoresReproduced:true,rows:replay.length,modifiedSnapshots,peerModels,intrinsicModels,candidateReviews,rowsWithUsableModelInputs,rowsWithZeroUsableModelInputs:replay.length-rowsWithUsableModelInputs},
      ...(rowsWithUsableModelInputs===0
        ? {blockedReason:'The archive contains saved rubric outputs but no component inputs with current point-in-time provenance accepted by rubric 1.5.6. A current-code distribution would be an all-zero result from missing evidence, so no replay distribution is published.'}
        : {distribution}),
    };
  } finally {
    database.close();
  }
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=options(process.argv.slice(2));
  const report=await replayArchivedRating({databasePath:args.database,runId:args['run-id'],archivePath:args.archive??null});
  const text=JSON.stringify(report,null,2)+'\n';
  if(!args.output)process.stdout.write(text);
  else{
    const output=path.resolve(args.output),temporary=`${output}.${process.pid}.${randomUUID()}.part`;
    await fs.mkdir(path.dirname(output),{recursive:true});
    try{
      await fs.writeFile(temporary,text,{flag:'wx'});
      await fs.link(temporary,output);
    }finally{await fs.unlink(temporary).catch(()=>{});}
    process.stdout.write(JSON.stringify({saved:output,bytes:Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex')})+'\n');
  }
}
