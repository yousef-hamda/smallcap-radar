import type {OpportunityEvaluation} from '@/lib/opportunity-engine';
import type {OpportunityAvailabilityReport} from '@/lib/opportunity-proxies';
import {displayScore,ratingStatusOf,type RatingStatus} from '@/lib/rating-status';

export const ratingStatusText:Record<RatingStatus,string>={rated:'بيانات كافية',partial:'بيانات جزئية',insufficient:'لا تتوفر بيانات كافية','not-rated':'غير مقيَّم'};
const securityReason:Record<string,string>={
 warrant:'هذه أداة شراء أسهم (Warrant)، وليست سهمًا في الشركة.',preferred:'هذا سهم ممتاز بعائد وشروط خاصة، وليس سهمًا عاديًا.',unit:'هذه وحدة تجمع سهمًا وأدوات أخرى، وليست سهمًا منفردًا.',
 right:'هذا حق اكتتاب مؤقت، وليس سهمًا في الشركة.',fund:'هذا صندوق استثمار، وليس شركة تشغيلية.',debt:'هذه ورقة دين، وليست سهمًا في الشركة.',
};
/** Why a listing has no rating, in plain words. */
export const notRatedReason=(securityType?:string)=>securityReason[securityType??'']??'هذه الورقة ليست سهم شركة يمكن تقييمه بهذا النموذج.';
type Rated=Pick<OpportunityEvaluation,'score'|'ratingStatus'|'dataCoveragePct'|'modelInputCoveragePct'>;
export const scoreText=(evaluation:Rated)=>{const score=displayScore(evaluation);return score==null?ratingStatusText[ratingStatusOf(evaluation)]:`${score.toFixed(2)} / 100`;};
/** Ratings saved before the status contract keep the figure they were shown with. */
export const coverageText=(evaluation:Rated)=>evaluation.dataCoveragePct!==undefined?`تغطية البيانات ${evaluation.dataCoveragePct.toFixed(0)}%`:`مدخلات التقييم الآلي ${(evaluation.modelInputCoveragePct??0).toFixed(0)}%`;

/** The score, or the reason there is none. A missing score never reads as 0. */
export function RatingScore({evaluation,securityType}:{evaluation:Rated;securityType?:string}){
 const score=displayScore(evaluation),status=ratingStatusOf(evaluation);
 if(score==null)return <div className="opportunity-score no-score"><b>{ratingStatusText[status]}</b><em>{status==='not-rated'?notRatedReason(securityType):coverageText(evaluation)}</em></div>;
 return <div className="opportunity-score"><strong>{score.toFixed(2)}</strong><span>/ 100</span><em>{evaluation.dataCoveragePct!==undefined?coverageText(evaluation):'درجة التقييم الموزونة'}</em>{status==='partial'&&<b className="partial-mark">{ratingStatusText.partial}</b>}</div>;
}

type Factor=OpportunityEvaluation['factors'][number]&{excluded?:boolean;missingInputs?:unknown};
/** A factor published outside the score carries `excluded`, or a zero weight. */
export const isExcludedFactor=(factor:OpportunityEvaluation['factors'][number])=>(factor as Factor).excluded===true||factor.weight===0;
/** What a grade used and what it lacked. The saved calculation is the authority
 * (`<component>:grade` is a number when used); the availability report fills in
 * only when a calculation lists no components. */
export function factorEvidence(factor:OpportunityEvaluation['factors'][number],componentLabels:Record<string,string>,inputLabels:Record<string,string>,report?:OpportunityAvailabilityReport|null){
 const label=(id:string)=>componentLabels[id]??inputLabels[id]??id,used=new Set<string>(),missing=new Set<string>();
 for(const input of factor.calculation?.inputs??[]){if(!input.name.endsWith(':grade'))continue;(typeof input.value==='number'?used:missing).add(label(input.name.slice(0,-':grade'.length)));}
 if(!used.size&&!missing.size)for(const component of report?.factors.find(item=>item.factorId===factor.id)?.components??[])(component.state==='usable'?used:missing).add(label(component.componentId));
 const named=(factor as Factor).missingInputs;if(Array.isArray(named))for(const item of named)if(typeof item==='string')missing.add(label(item));
 return {used:[...used],missing:[...missing].filter(item=>!used.has(item))};
}
