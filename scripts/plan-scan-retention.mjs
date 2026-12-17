/** Read-only preview of the old-scan limit. Deletes nothing.
 * Usage: node scripts/plan-scan-retention.mjs database.sqlite */
import {DatabaseSync} from 'node:sqlite';
import {planScanRetention} from '../lib/scan-retention.ts';
const file=process.argv[2];if(!file)throw Error('Usage: plan-scan-retention.mjs database.sqlite');
const database=new DatabaseSync(file,{readOnly:true});
const runs=database.prepare('SELECT id,created_at AS createdAt,updated_at AS updatedAt,status,stage,source FROM strategy_runs').all();
const plan=planScanRetention(runs),byId=new Map(runs.map(run=>[run.id,run]));
const inline=database.prepare('SELECT COUNT(*) AS rows,COALESCE(SUM(octet_length(payload)+octet_length(evaluation)),0) AS bytes FROM fundamental_snapshots WHERE run_id=?');
const archived=database.prepare('SELECT COALESCE(SUM(octet_length(a.payload_gzip)+octet_length(a.evaluation_gzip)),0) AS bytes FROM fundamental_snapshots s JOIN snapshot_archives a ON a.id=s.id WHERE s.run_id=?');
const protectedRows=database.prepare('SELECT COUNT(*) AS rows FROM fundamental_snapshots s WHERE s.run_id=? AND NOT EXISTS(SELECT 1 FROM fundamental_snapshots k WHERE k.run_id=? AND k.symbol=s.symbol)');
const describe=id=>{const row=inline.get(id);return {id,created:byId.get(id).createdAt.slice(0,10),rows:row.rows,bytes:Number(row.bytes)+Number(archived.get(id).bytes)};};
const remove=plan.remove.map(id=>({...describe(id),rowsKeptForMissingStocks:protectedRows.get(id,plan.newest).rows}));
const keep=plan.keep.map(item=>({...describe(item.id),reason:item.reason}));
const total=rows=>({scans:rows.length,rows:rows.reduce((sum,row)=>sum+row.rows,0),gigabytes:Math.round(rows.reduce((sum,row)=>sum+row.bytes,0)/1e7)/100});
console.log(JSON.stringify({newest:plan.newest,keepTotal:total(keep),removeTotal:{...total(remove),rowsKeptForMissingStocks:remove.reduce((sum,row)=>sum+row.rowsKeptForMissingStocks,0)},keep,remove},null,1));
database.close();
