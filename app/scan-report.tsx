'use client';
import {useEffect,useState} from 'react';
import {apiJson} from '@/lib/client-json';
import {statusText} from './radar-format';
import type {OpportunityEvaluation} from '@/lib/opportunity-engine';
import {ratingStatusOf,type RatingStatus} from '@/lib/rating-status';
import {coverageText,factorStanding,ratingStatusText,scoreText} from './rating-display';

type Report={run:{id:string;status:string;stage:number};strategy:'opportunity';aggregatesReady?:boolean;counts:{total:number;passed:number;failed:number;unknown:number;withEvidence?:number;ratings?:Record<RatingStatus,number>|null;stale?:boolean}|null;blockers:{id:string;label:string;status:'FAIL'|'UNKNOWN';count:number}[];rows:{symbol:string;name:string;asOf:string;acquiredAt?:string;rank?:number;evaluation:Pick<OpportunityEvaluation,'state'|'score'|'ratingStatus'|'dataCoveragePct'|'coveragePct'|'modelInputCoveragePct'|'factors'|'checks'>}[];page:{offset:number;hasMore:boolean}};
export default function ScanReport({runId,releaseToken,onOpen}:{runId:string;releaseToken?:string;onOpen:(symbol:string)=>void}){
 const [offset,setOffset]=useState(0),[refresh,setRefresh]=useState(0),[report,setReport]=useState<Report|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(true);
 useEffect(()=>{
  const controller=new AbortController();let retry:ReturnType<typeof setTimeout>|undefined;
  void apiJson<Report>(`/api/scan-report?runId=${encodeURIComponent(runId)}&strategy=opportunity&offset=${offset}${releaseToken?`&release=${encodeURIComponent(releaseToken)}`:''}`,{signal:controller.signal}).then(value=>{setReport(value);setError('');if(value.aggregatesReady===false){const stillRunning=value.run.status==='running'||(value.run.status==='partial'&&value.run.stage<13);retry=setTimeout(()=>{setLoading(true);setRefresh(current=>current+1);},stillRunning?10_000:5_000);}}).catch(e=>{if(controller.signal.aborted)return;if(e?.code==='evaluation_pending'){setError('جارٍ تجهيز نسخة التقييم المحفوظة؛ سيُعاد تحميل التقرير تلقائيًا.');retry=setTimeout(()=>{setLoading(true);setRefresh(current=>current+1);},5_000);}else setError(e.message);}).finally(()=>{if(!controller.signal.aborted)setLoading(false);});
  return()=>{controller.abort();if(retry)clearTimeout(retry);};
 },[runId,offset,releaseToken,refresh]);
 function page(next:number){setLoading(true);setOffset(next);}
 return <section aria-label="تقرير نتائج الجولة"><h3>الدرجات النهائية وملاحظات البحث</h3><p>هذا سجل كل ورقة مالية في الجولة، سواء لها درجة أم لا. ملاحظات المصادر والسلامة مستقلة عن ترتيب الدرجات، وقد تتكرر للسهم الواحد.</p>
  {error&&<p role="alert">{error}</p>}{loading&&<p role="status">جارٍ تحميل التقرير…</p>}
  {report&&report.run.id===runId&&report.page.offset===offset&&!loading&&<>{(report.run.status==='running'||(report.run.status==='partial'&&report.run.stage<13))&&<p role="status">هذه الجولة لا تزال قيد التنفيذ؛ الأعداد والصفوف مؤقتة حتى تنتهي.</p>}{report.aggregatesReady===false?<p role="status">جارٍ إعداد الأعداد الدقيقة للتقرير؛ ستظهر بعد اكتمال الدفعة الحالية.</p>:report.counts&&<><p>{report.counts.total} شركة محفوظة · {report.counts.withEvidence??0} لها أدلة مصدرية{report.counts.ratings?` · ${report.counts.ratings.rated} بيانات كافية · ${report.counts.ratings.partial} بيانات جزئية أو تداول ضعيف · ${report.counts.ratings.insufficient} بلا بيانات كافية · ${report.counts.ratings['not-rated']} غير مقيَّمة`:''}{report.counts.stale?' · أُعيد تقييم اللقطة المحفوظة بالنموذج الحالي':''}</p>
   <details open><summary>ملاحظات المصادر والسلامة</summary><ul>{report.blockers.map(b=><li key={`${b.id}:${b.status}`}>{b.label}: {statusText[b.status]} — {b.count} شركة</li>)}</ul></details>
   {report.rows.map(row=>{const evaluation=row.evaluation;return <details key={row.symbol}><summary><b dir="ltr">#{row.rank} · {row.symbol}</b> — {ratingStatusText[ratingStatusOf(evaluation)]} — {row.name}</summary><p>تاريخ اللقطة: <bdi dir="ltr">{row.acquiredAt??row.asOf}</bdi> · حدّ التقييم: <bdi dir="ltr">{row.asOf}</bdi> · الدرجة: {scoreText(evaluation)} · {coverageText(evaluation)} · مراجعة المصادر: {evaluation.coveragePct.toFixed(1)}%</p><ul>{evaluation.factors.map(factor=>{const standing=factorStanding(evaluation,factor);return <li key={factor.id}>{factor.label} ({standing.weight}): {standing.grade?`${factor.points.toFixed(3)} نقطة · ${factor.proxy&&!factor.evidenced?'درجة خوارزمية · مدخلات التقييم الآلي '+(factor.modelInputCoveragePct??0).toFixed(0)+'%':'مراجعة المصادر '+factor.coveragePct.toFixed(1)+'%'} · نتيجة ${standing.grade} · ${factor.sources.length} مصدر`:`خارج الدرجة · ${standing.reason}`} — {factor.rationale}</li>})}</ul><button onClick={()=>onOpen(row.symbol)}>فتح الملف الحالي</button></details>})}
   <div className="action-pair"><button disabled={offset===0} onClick={()=>page(Math.max(0,offset-25))}>السابق</button><span>{offset+1}–{offset+report.rows.length}</span><button disabled={!report.page.hasMore} onClick={()=>page(offset+25)}>التالي</button></div></>}</>}
 </section>;
}
