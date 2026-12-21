import type {Snapshot} from './engine';
import type {OpportunityEvaluation} from './opportunity-engine';
import {opportunityFactorPoints,opportunityPointsTotal,RATING_TIER,ratingStatusForCoverage} from './rating-status';
const ids=['valuation','catalysts','financialStrength','earningsQuality','competitivePosition','downsideRisk','management','technicalTiming'];
const weights=[25,20,15,12,10,10,5,3];
/** Browser rendering trusts the published contract, not the bundle's local rubric
 * version. It never recalculates compact cards with missing facts.
 * Evaluations without `ratingStatus` predate the status contract and keep the
 * fixed-weight arithmetic check. Newer ones are checked against the status
 * contract: a known status that agrees with the data coverage, and, when the
 * card carries effective weights, points and a total that add up exactly. */
export function canonicalRating(snapshot:Snapshot,value:unknown):OpportunityEvaluation {
 const evaluation=value as OpportunityEvaluation|undefined;
 if(!evaluation||evaluation.asOf!==snapshot.asOf||!evaluation.hash||!evaluation.evaluationHash?.startsWith(evaluation.hash+':')||!evaluation.snapshotHash||!Array.isArray(evaluation.factors))throw Error('التقييم النهائي المحفوظ غير متاح أو غير متطابق؛ حدّث النتائج.');
 if(evaluation.ratingStatus!==undefined){
  const status=evaluation.ratingStatus,coverage=evaluation.dataCoveragePct,scored=status==='rated'||status==='partial';
  // Thin trading ranks a rated share with the partial ones (same rule as the
  // server's ratingArithmeticValid); it never applies to insufficient data.
  const thin=evaluation.ratingLimit==='thin-trading';
  if(evaluation.ratingLimit!==undefined&&!(thin&&status==='partial'))throw Error('حالة التقييم المحفوظة غير صالحة؛ حدّث النتائج.');
  const expected=(value:number)=>{const byCoverage=ratingStatusForCoverage(value);return thin&&byCoverage!=='insufficient'?'partial':byCoverage;};
  const inRange=(value:unknown,limit:number):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=limit;
  // Only a security that is not a company share may lack a coverage figure;
  // every other status must be the one its coverage gives.
  if(typeof status!=='string'||!Object.hasOwn(RATING_TIER,status)||!inRange(evaluation.score,100)
   ||(status==='not-rated'?coverage!==undefined&&!inRange(coverage,100):!inRange(coverage,100)||expected(coverage)!==status)
   ||!scored&&evaluation.score!==0)throw Error('حالة التقييم المحفوظة غير صالحة؛ حدّث النتائج.');
  const factors=evaluation.factors;
  if(factors.some(factor=>!inRange(factor?.score,10)||!inRange(factor?.points,100)||!scored&&factor.points!==0))throw Error('قيم عوامل التقييم غير متطابقة؛ حدّث النتائج.');
  if(factors.length&&factors.every(factor=>factor.effectiveWeight!==undefined)){
   const total=factors.reduce((sum,factor)=>sum+Math.round((factor.effectiveWeight??NaN)*100),0);
   if(factors.some(factor=>!inRange(factor.effectiveWeight,100)||factor.excluded!==undefined&&factor.excluded!==(factor.effectiveWeight===0)||scored&&factor.points!==opportunityFactorPoints(factor.score,factor.effectiveWeight!))
    ||scored&&(total!==10_000||evaluation.score!==opportunityPointsTotal(factors)))throw Error('الدرجة النهائية لا تطابق عواملها؛ حدّث النتائج.');
  }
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
