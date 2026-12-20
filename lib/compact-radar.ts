import type {Snapshot,Provenance} from './engine';
import type {OpportunityEvaluation} from './opportunity-engine';

/** What one list card and the list controls read; nothing else crosses the wire.
 * Everything a company file shows is loaded by `/api/company` when it opens. */
// `acquiredAt` is the row's own capture time; `asOf` is its run's rating cutoff.
const snapshotFields=['symbol','name','nameAr','asOf','acquiredAt','cik','securityType','listingStatus','exchange','sector','sectorAr','industry','industryAr','price','dailyChange','marketCap'] as const;
const evaluationFields=['strategy','version','hash','asOf','score','ratingStatus','ratingLimit','dataCoveragePct','snapshotHash','evaluationHash','state','status','researchState','rankingEligible','modelInputCoveragePct','coveragePct','confidence','horizonMonths','ratingNote'] as const;
// `excluded` marks a factor kept outside the score; the browser checks the rest.
// `missingInputs` stays in the company file: up to eight names per factor would
// multiply the list payload.
const factorFields=['id','weight','effectiveWeight','score','points','excluded'] as const;
const provenanceFields=['source','url','periodEnd','availableAt','retrievedAt','currency','confidence','tag'] as const;
const pick=(value:any,fields:readonly string[])=>Object.fromEntries(fields.filter(key=>value?.[key]!==undefined).map(key=>[key,value[key]]));

export function compactRadarSnapshot(snapshot:Snapshot):Snapshot {
 const provenance:Record<string,Provenance>={};
 for(const key of ['price','dailyChange'])if(snapshot.provenance?.[key])provenance[key]=pick(snapshot.provenance[key],provenanceFields) as Provenance;
 return {...pick(snapshot,snapshotFields),provenance} as Snapshot;
}
/** Grade identity without the explanations. Factor texts, sources, checks and
 * the thesis stay in the pinned company file, the report and the export. */
export function compactRadarEvaluation(evaluation:OpportunityEvaluation):OpportunityEvaluation {
 return {...pick(evaluation,evaluationFields),factors:(evaluation.factors??[]).map(factor=>pick(factor,factorFields))} as unknown as OpportunityEvaluation;
}
/** Saved beside a published rank, so a list page never parses source payloads. */
export function radarCard(snapshot:Snapshot,evaluation:OpportunityEvaluation){
 return JSON.stringify({snapshot:compactRadarSnapshot(snapshot),opportunity:compactRadarEvaluation(evaluation)});
}
