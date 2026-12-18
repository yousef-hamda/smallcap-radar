'use client';
import {useEffect,useState,type CSSProperties} from 'react';
import {X} from 'lucide-react';
import {Dialog,DialogClose,DialogContent,DialogDescription,DialogTitle} from '@/components/ui/dialog';
import {apiJson} from '@/lib/client-json';
import type {HorizonResult,Scoreboard} from '@/lib/scoreboard';
import {percent} from './radar-format';

const groupNames=['الخُمس الأعلى رتبة','الخُمس الثاني','الخُمس الثالث','الخُمس الرابع','الخُمس الأدنى رتبة'];
const count=(value:number)=>value.toLocaleString('en-US');
const missingNames={stopped:'توقف التداول',gap:'لا إغلاق في أحد اليومين',noHistory:'لم يصل تاريخ سعري',splitsUnverified:'تعديل التجزئة غير مؤكد'} as const;

/** Values and bars share one table, so the chart reads the same without sight. */
export function HorizonTable({result}:{result:HorizonResult}){
 const reach=Math.max(...result.groups.map(group=>Math.abs(group.mean??0)),Math.abs(result.spyMean??0),0.01);
 const at=(value:number)=>50+value/reach*46;
 return <table className="ladder"><caption className="sr-only">متوسط التغير السعري ووسيطه لكل خُمس من القائمة بعد {result.horizon} جلسة</caption>
  <thead><tr><th scope="col">ترتيب السهم يوم النشر</th><th scope="col">مقارنة بالصفر ومؤشر SPY</th><th scope="col">المتوسط</th><th scope="col">الوسيط</th></tr></thead>
  <tbody>{result.groups.map((group,index)=><tr key={index}><th scope="row">{groupNames[index]}<small>{count(group.stocks)} قياس</small></th>
   <td><div className="ladder-track" aria-hidden="true"><i className="ladder-zero"/>{result.spyMean!=null&&<i className="ladder-spy" style={{'--at':`${at(result.spyMean)}%`} as CSSProperties}/>}{group.mean!=null&&<i className={`ladder-bar ${group.mean>=0?'up':'down'}`} style={{'--from':`${Math.min(50,at(group.mean))}%`,'--size':`${Math.abs(at(group.mean)-50)}%`} as CSSProperties}/>}</div></td>
   <td><span dir="ltr">{percent(group.mean)}</span><small className="ladder-median">الوسيط <span dir="ltr">{percent(group.median)}</span></small></td><td dir="ltr">{percent(group.median)}</td></tr>)}</tbody></table>;
}
function Horizon({result,shortDates,shortWindows}:{result:HorizonResult;shortDates:number;shortWindows:number}){
 if(!result.dates)return <section className="horizon waiting"><h3>بعد {result.horizon} جلسة تداول</h3><p>{result.nextDue?<>أول نتيجة مستحقة نحو <time dir="ltr">{result.nextDue}</time>.</>:'يبدأ العد مع أول قائمة محفوظة.'}</p></section>;
 return <section className="horizon"><h3>بعد {result.horizon} جلسة تداول</h3>
  {!result.enough&&<p className="short-record" role="note"><b>سجل قصير، لا يكفي للحكم</b> يلزم {shortDates} تاريخًا منفصلًا على الأقل (المتوفر {count(result.dates)})، و{shortWindows} فترات لا تتداخل (المتوفر {count(result.separateWindows)}).</p>}
  <HorizonTable result={result}/>
  <p className="ladder-key"><i aria-hidden="true"/> خط SPY للتواريخ نفسها: <span dir="ltr">{percent(result.spyMean)}</span></p>
  <dl className="data-grid">
   <div><dt>الخُمس الأعلى ناقص الأدنى</dt><dd dir="ltr">{percent(result.topMinusBottom)}</dd></div>
   <div><dt>أسهم تفوقت على SPY</dt><dd dir="ltr">{result.beatSpy==null?'غير متاح':`${(result.beatSpy*100).toFixed(1)}%`}</dd></div>
   <div><dt>ارتباط الدرجة بالتغير (سبيرمان)</dt><dd dir="ltr">{result.spearman==null?'غير متاح':result.spearman.toFixed(3)}</dd></div>
   <div><dt>تواريخ منفصلة</dt><dd dir="ltr">{count(result.dates)}</dd></div>
   <div><dt>قياسات لها سعر لاحق</dt><dd dir="ltr">{count(result.observations)}</dd></div>
   <div><dt>لا يوجد سعر لاحق</dt><dd dir="ltr">{count(result.missing)}</dd></div>
  </dl>
  {result.missing>0&&<p className="muted">{(Object.keys(missingNames) as Array<keyof typeof missingNames>).filter(name=>result.missingReasons[name]>0).map(name=>`${missingNames[name]}: ${count(result.missingReasons[name])}`).join('، ')}. هذه الأسهم محسوبة هنا وخارج المتوسطات، وقد تكون نتائجها أسوأ من غيرها.</p>}
 </section>;
}
export function ScoreboardBody({board}:{board:Scoreboard}){
 const first=board.horizons.find(result=>result.horizon===20)??board.horizons[0];
 return <>
  {!board.lists?<section className="empty-state"><h3>لم تُحفظ أي قائمة بعد</h3><p>تُحفظ أول قائمة عند اكتمال نشر التقييمات التالي. تظهر أول نتيجة بعد 20 جلسة تداول من حفظها، أي بعد نحو شهر.</p></section>:<>
   <section className="record-days"><h3>{count(board.lists)} {board.lists===1?'قائمة محفوظة':'قوائم محفوظة'} منذ <time dir="ltr">{board.firstDate}</time></h3>
    <div className="day-strip" role="img" aria-label={`لكل يوم محفوظ ثلاث خانات للنتائج. ${board.horizons.map(result=>`بعد ${result.horizon} جلسة: ${result.dates} تاريخ مقيس`).join('، ')}`}>{board.days.map(day=><span key={day.date} title={day.date}>{board.horizons.map(result=><i key={result.horizon} className={day.measured.includes(result.horizon)?'measured':''}/>)}</span>)}</div>
    <p className="muted">كل عمود يوم محفوظ، وخاناته من الأعلى: بعد 20 و60 و126 جلسة. الخانة الملونة اكتمل قياسها.</p>
    {board.latest&&<p className="muted">في آخر قائمة {count(board.latest.total)} ورقة: {count(board.latest.rated)} بدرجة كاملة البيانات، {count(board.latest.partial)} بدرجة جزئية البيانات، {count(board.latest.insufficient)} بلا بيانات كافية، {count(board.latest.notRated)} غير مقيَّمة.</p>}
    {!first.dates&&first.nextDue&&<p><b>أول النتائج مستحقة نحو <time dir="ltr">{first.nextDue}</time>.</b> العطل قد تؤخرها أيامًا.</p>}
   </section>
   {board.horizons.map(result=><Horizon key={result.horizon} result={result} shortDates={board.minimumDates} shortWindows={board.minimumWindows}/>)}
  </>}
  <details className="audit-details"><summary>كيف يُحسب السجل؟</summary>
   <p>تُحفظ القائمة مرة في كل يوم تداول، ولا تُعدّل درجة بعد نشرها. سعر الدخول هو إغلاق أول جلسة بعد يوم النشر، فلا يُستخدم سعر كان معروفًا قبله.</p>
   <p>يُؤخذ السعران من جلب واحد معدّل للتجزئة. التغير سعري فقط، قبل التكاليف والضرائب ومن دون التوزيعات.</p>
   <p>الأخماس بحسب الرتبة المنشورة، وتشمل الأسهم التي لها درجة. تُحسب الأرقام لكل تاريخ وحده ثم يؤخذ متوسط التواريخ، بما في ذلك الوسيط.</p>
   <p>فترات القوائم المتقاربة تتداخل، فلا تُعد أدلة مستقلة. يبقى السجل قصيرًا حتى يجتمع {board.minimumDates} تاريخًا منفصلًا و{board.minimumWindows} فترات لا تتداخل.</p>
  </details>
 </>;
}
export default function ScoreboardDialog({open,onOpenChange}:{open:boolean;onOpenChange:(open:boolean)=>void}){
 const [board,setBoard]=useState<Scoreboard|null>(null),[error,setError]=useState(''),[attempt,setAttempt]=useState(0);
 useEffect(()=>{
  if(!open)return;const controller=new AbortController();
  void apiJson<Scoreboard>('/api/scoreboard',{signal:controller.signal}).then(value=>{setBoard(value);setError('');}).catch(reason=>{if(!controller.signal.aborted)setError(reason instanceof Error?reason.message:'تعذّر تحميل سجل النتائج.');});
  return()=>controller.abort();
 },[open,attempt]);
 return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="settings-dialog scoreboard-dialog" dir="rtl" showCloseButton={false}><DialogClose className="absolute top-4 left-4" aria-label="إغلاق سجل النتائج"><X size={20}/></DialogClose>
  <DialogTitle>سجل النتائج بعد النشر</DialogTitle><DialogDescription>ماذا حدث لأسعار الأسهم بعد نشر درجاتها. سجل لما مضى، ولا يعني أن الدرجة تتنبأ بالربح.</DialogDescription>
  <div className="settings-scroll" tabIndex={0} role="region" aria-label="محتوى سجل النتائج">{error?<div className="message error" role="alert"><span>{error}</span><button onClick={()=>{setError('');setAttempt(value=>value+1);}}>إعادة المحاولة</button></div>:board?<ScoreboardBody board={board}/>:<p role="status">جارٍ تحميل السجل…</p>}</div>
 </DialogContent></Dialog>;
}
