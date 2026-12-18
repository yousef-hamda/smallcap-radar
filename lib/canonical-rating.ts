import type {Snapshot} from './engine';
import type {OpportunityEvaluation} from './opportunity-engine';
import {ratingArithmeticValid} from './opportunity-spec';
/** Browser rendering trusts the published arithmetic contract, not the bundle's
 * local rubric version. It never recalculates compact cards with missing facts. */
export function canonicalRating(snapshot:Snapshot,value:unknown):OpportunityEvaluation {
 const evaluation=value as OpportunityEvaluation|undefined;
 if(!evaluation||evaluation.asOf!==snapshot.asOf||evaluation.state!=='ranked'||evaluation.rankingEligible!==true||!evaluation.hash||!evaluation.evaluationHash?.startsWith(evaluation.hash+':')||!evaluation.snapshotHash||!Array.isArray(evaluation.factors)||evaluation.factors.length!==8)throw Error('التقييم النهائي المحفوظ غير متاح أو غير متطابق؛ حدّث النتائج.');
 if(!ratingArithmeticValid(evaluation))throw Error('الدرجة النهائية لا تطابق عواملها؛ حدّث النتائج.');
 return evaluation;
}
