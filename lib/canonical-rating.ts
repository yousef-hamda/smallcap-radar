import type {Snapshot} from './engine';
import type {OpportunityEvaluation} from './opportunity-engine';
import {displayScore,RATING_TIER} from './rating-status';
const ids=['valuation','catalysts','financialStrength','earningsQuality','competitivePosition','downsideRisk','management','technicalTiming'];
const weights=[25,20,15,12,10,10,5,3];
/** Browser rendering trusts the published contract, not the bundle's local rubric
 * version. It never recalculates compact cards with missing facts.
 * Evaluations without `ratingStatus` predate the status contract and keep the
 * fixed-weight arithmetic check. Newer ones may leave a factor outside the score
 * and were checked by the server's own rubric before publication, so here only
 * their identity and ranges are checked. */
export function canonicalRating(snapshot:Snapshot,value:unknown):OpportunityEvaluation {
 const evaluation=value as OpportunityEvaluation|undefined;
 if(!evaluation||evaluation.asOf!==snapshot.asOf||!evaluation.hash||!evaluation.evaluationHash?.startsWith(evaluation.hash+':')||!evaluation.snapshotHash||!Array.isArray(evaluation.factors))throw Error('التقييم النهائي المحفوظ غير متاح أو غير متطابق؛ حدّث النتائج.');
 if(evaluation.ratingStatus!==undefined){
  const score=displayScore(evaluation),coverage=evaluation.dataCoveragePct;
  if(!(evaluation.ratingStatus in RATING_TIER)||score!=null&&(score<0||score>100)||(evaluation.ratingStatus==='rated'||evaluation.ratingStatus==='partial')&&score==null||coverage!==undefined&&!(coverage>=0&&coverage<=100))throw Error('حالة التقييم المحفوظة غير صالحة؛ حدّث النتائج.');
  return evaluation;
 }
 if(evaluation.state!=='ranked'||evaluation.rankingEligible!==true||evaluation.factors.length!==8)throw Error('التقييم النهائي المحفوظ غير متاح أو غير متطابق؛ حدّث النتائج.');
 let numerator=0;
 for(const [index,factor]of evaluation.factors.entries()){
  if(factor.id!==ids[index]||factor.weight!==weights[index]||!Number.isFinite(factor.points)||!Number.isFinite(factor.score)||factor.score<0||factor.score>10||Math.abs(factor.points-factor.score*factor.weight/10)>1e-8)throw Error('قيم عوامل التقييم غير متطابقة؛ حدّث النتائج.');
  numerator+=Math.round(factor.score*100)*factor.weight;
 }
 if(!Number.isFinite(evaluation.score)||evaluation.score!==Math.round(numerator/10)/100)throw Error('الدرجة النهائية لا تطابق عواملها؛ حدّث النتائج.');
 return evaluation;
}
