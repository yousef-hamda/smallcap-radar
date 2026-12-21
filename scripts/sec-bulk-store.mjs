import fs from 'node:fs';
import path from 'node:path';
/** Files: <root>/<dataset>/<generation>/<10-digit CIK>.json.gz, published by an
 * atomic rename of <root>/<dataset>.json, so readers never see a half copy. */
export const SEC_BULK_DATASETS={
 companyfacts:'https://www.sec.gov/Archives/edgar/daily-index/xbrl/companyfacts.zip',
 submissions:'https://www.sec.gov/Archives/edgar/daily-index/bulkdata/submissions.zip',
};
export const secBulkRoot=mountPath=>path.join(mountPath,'sec-bulk');
export function readManifest(root,dataset){
 try{
  const value=JSON.parse(fs.readFileSync(path.join(root,`${dataset}.json`),'utf8'));
  return value.dataset===dataset&&/^[\w-]+$/.test(value.generation)&&Number.isFinite(Date.parse(value.lastModified))&&Number.isFinite(Date.parse(value.retrievedAt))?value:null;
 }catch{return null;}
}
export function writeFileAtomic(file,body){const temporary=`${file}.${process.pid}.tmp`;fs.writeFileSync(temporary,body);fs.renameSync(temporary,file);}
export const entryFile=(root,dataset,generation,cik)=>path.join(root,dataset,generation,`${String(cik).padStart(10,'0')}.json.gz`);
