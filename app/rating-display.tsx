import type {OpportunityEvaluation} from '@/lib/opportunity-engine';
import {RATING_COMPONENT_LABELS,type OpportunityAvailabilityReport} from '@/lib/opportunity-proxies';
import {displayScore,ratingStatusOf,type RatingStatus} from '@/lib/rating-status';

export const ratingStatusText:Record<RatingStatus,string>={rated:'بيانات كافية',partial:'بيانات جزئية',insufficient:'لا تتوفر بيانات كافية','not-rated':'غير مقيَّم'};
const securityReason:Record<string,string>={
 warrant:'هذه أداة شراء أسهم (Warrant)، وليست سهمًا في الشركة.',preferred:'هذا سهم ممتاز بعائد وشروط خاصة، وليس سهمًا عاديًا.',unit:'هذه وحدة تجمع سهمًا وأدوات أخرى، وليست سهمًا منفردًا.',
 right:'هذا حق اكتتاب مؤقت، وليس سهمًا في الشركة.',fund:'هذا صندوق استثمار، وليس شركة تشغيلية.',debt:'هذه ورقة دين، وليست سهمًا في الشركة.',
};
/** Why a listing has no rating, in plain words. */
export const notRatedReason=(securityType?:string)=>securityReason[securityType??'']??'هذه الورقة ليست سهم شركة يمكن تقييمه بهذا النموذج.';
type Rated=Pick<OpportunityEvaluation,'score'|'ratingStatus'|'dataCoveragePct'|'modelInputCoveragePct'|'ratingLimit'>&{ratingNote?:string;factors?:ReadonlyArray<Pick<OpportunityEvaluation['factors'][number],'weight'|'excluded'|'effectiveWeight'>>};
export const scoreText=(evaluation:Rated)=>{const score=displayScore(evaluation);return score==null?ratingStatusText[ratingStatusOf(evaluation)]:`${score.toFixed(2)} / 100`;};
/** The mark beside a score that ranks with partial ratings, and why. */
export const partialMarkText=(evaluation:Pick<Rated,'ratingLimit'>)=>evaluation.ratingLimit==='thin-trading'?'تداول ضعيف':ratingStatusText.partial;
/** Ratings saved before the status contract keep the figure they were shown with. */
export const coverageText=(evaluation:Rated)=>evaluation.dataCoveragePct!==undefined?`تغطية البيانات ${evaluation.dataCoveragePct.toFixed(0)}%`:`مدخلات التقييم الآلي ${(evaluation.modelInputCoveragePct??0).toFixed(0)}%`;

/** The score, or the reason there is none. A missing score never reads as 0. */
export function RatingScore({evaluation,securityType}:{evaluation:Rated;securityType?:string}){
 const score=displayScore(evaluation),status=ratingStatusOf(evaluation),outside=evaluation.factors?.filter(factor=>isExcludedFactor(factor as Factor)).length??0;
 if(score==null)return <div className="opportunity-score no-score"><b>{ratingStatusText[status]}</b><em>{status==='not-rated'?evaluation.ratingNote||notRatedReason(securityType):coverageText(evaluation)}</em></div>;
 return <div className="opportunity-score"><div className="score-line"><strong>{score.toFixed(2)}</strong><span>/ 100</span></div><em>{evaluation.dataCoveragePct!==undefined?coverageText(evaluation):'درجة التقييم الموزونة'}{outside>0&&` · ${outside} من ${evaluation.factors!.length} عوامل خارج الدرجة`}</em>{status==='partial'&&<b className="partial-mark">{partialMarkText(evaluation)}</b>}</div>;
}

type Factor=OpportunityEvaluation['factors'][number];
/** Outside the score: `excluded`, or no share of this listing's score. Older
 * saved ratings have neither field and count every factor at its weight. */
export const isExcludedFactor=(factor:Factor)=>factor.excluded===true||factor.effectiveWeight===0||factor.weight===0;
/** The share of this listing's score, when the engine reports it. */
export const weightText=(factor:Factor)=>isExcludedFactor(factor)?`الوزن المعلن ${factor.weight}%`:factor.effectiveWeight!=null&&factor.effectiveWeight!==factor.weight?`الوزن الفعلي ${factor.effectiveWeight}% (المعلن ${factor.weight}%)`:`الوزن ${factor.weight}%`;
/** How one factor reads on a screen. A factor's grade and weight count only
 * when the listing has a score and the factor is part of it; otherwise it is
 * outside the score with the reason, never a number that could read as zero.
 * Older ratings without a status count every factor at its weight. */
export function factorStanding(evaluation:Pick<OpportunityEvaluation,'score'|'ratingStatus'>,factor:Factor){
 const listingScored=displayScore(evaluation)!=null,inScore=listingScored&&!isExcludedFactor(factor);
 const reason=inScore?null:!listingScored?'لا توجد درجة لهذا السهم، فهذا العامل للاطلاع فقط':factor.id==='catalysts'?'معلومة غير مؤكدة من الإفصاحات، لا تدخل في الدرجة':'لم تتوفر بيانات كافية لهذا العامل، فهو خارج الدرجة';
 return {inScore,reason,weight:inScore?weightText(factor):`الوزن المعلن ${factor.weight}%`,grade:inScore&&Number.isFinite(factor.score)?`${factor.score.toFixed(2)} / 10`:null};
}
export const componentLabel=(id:string,fallback:Record<string,string>={})=>RATING_COMPONENT_LABELS[id]??fallback[id]??id;
type Missing={name:string;reason:string|null};
/** What a grade used and what it lacked, with the reason when one is known.
 * The engine's `missingInputs` and the saved calculation (`<component>:grade`
 * is a number when used) come first; the availability report supplies reasons,
 * and the components only when a calculation lists none. */
export function factorEvidence(factor:Factor,fallbackLabels:Record<string,string>,report?:OpportunityAvailabilityReport|null,reasonLabel:(code:string)=>string=()=>''){
 const components=report?.factors?.find(item=>item.factorId===factor.id)?.components??[],usedIds=new Set<string>(),missingIds=new Set<string>();
 for(const input of factor.calculation?.inputs??[]){if(!input.name.endsWith(':grade'))continue;(typeof input.value==='number'?usedIds:missingIds).add(input.name.slice(0,-':grade'.length));}
 if(Array.isArray(factor.missingInputs))for(const id of factor.missingInputs)if(typeof id==='string')missingIds.add(id);
 if(!usedIds.size&&!missingIds.size)for(const component of components)(component.state==='usable'?usedIds:missingIds).add(component.componentId);
 const why=(id:string)=>{const texts=[...new Set((components.find(item=>item.componentId===id)?.reasons??[]).map(reason=>reason.text||reasonLabel(reason.code)).filter(Boolean))];return texts.length?texts.join('؛ '):null;};
 const label=(id:string)=>RATING_COMPONENT_LABELS[id]??components.find(item=>item.componentId===id)?.label??fallbackLabels[id]??id;
 return {used:[...usedIds].filter(id=>!missingIds.has(id)).map(label),missing:[...missingIds].map((id):Missing=>({name:label(id),reason:why(id)}))};
}
/** The listing's own data date: its capture time, else its run's cutoff. `asOf` alone is the rating cutoff. */
export const snapshotDate=(s:{asOf:string;acquiredAt?:string})=>s.acquiredAt??s.asOf;
/** Release fields the UI reads. `previousMethod` marks a release rated under the prior rubric. */
export type ReleaseMethod={previousMethod?:boolean;rubricVersion?:string};
export const PREVIOUS_METHOD_NOTE='التقييمات المعروضة محسوبة بالطريقة السابقة؛ تظهر الطريقة الجديدة بعد الفحص الكامل التالي.';
export function PreviousMethodNote({release}:{release?:ReleaseMethod|null}){
 if(release?.previousMethod!==true)return null;
 return <p className="method-note" role="note" data-testid="previous-method-note">{PREVIOUS_METHOD_NOTE}{release.rubricVersion&&<small> نسخة الطريقة: <bdi dir="ltr">{release.rubricVersion}</bdi></small>}</p>;
}
