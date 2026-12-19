'use client';

import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {Star,RefreshCw,Download,Bell,Database,Search,X,ChevronDown,BriefcaseBusiness,LogIn,LogOut,UserRound} from 'lucide-react';
import {Tabs,TabsList,TabsTrigger} from '@/components/ui/tabs';
import {Progress} from '@/components/ui/progress';
import {Dialog,DialogContent,DialogTitle,DialogDescription,DialogClose} from '@/components/ui/dialog';
import type {Snapshot} from '@/lib/engine';
import {type OpportunityEvaluation,type OpportunityState} from '@/lib/opportunity-engine';
import {canonicalRating} from '@/lib/canonical-rating';
import {OPPORTUNITY_SPEC} from '@/lib/opportunity-spec';
import {OPPORTUNITY_SEC_PROGRESS_DETAIL,scanProgress,type ScanRun} from '@/lib/scan-progress';
import {saveOffline} from '@/lib/offline';
import {price,percent,day} from './radar-format';
import {cardSession} from './card-session';
import CompanySheet,{type ProfileDescription} from './company-sheet';
import ScanReport from './scan-report';
import ScoreboardDialog from './scoreboard-view';
import {PreviousMethodNote,RatingScore,coverageText,ratingStatusText,snapshotDate,type ReleaseMethod} from './rating-display';
import {displayScore,ratingStatusOf,type RatingStatus} from '@/lib/rating-status';
import {apiJson} from '@/lib/client-json';
import PortfolioView from './portfolio-view';

type View='opportunity'|'favorites'|'portfolio';
/** Rated and partial companies first; every other standing is one tap away. */
type ListMode='scored'|'research'|'insufficient'|'not-rated';
const listStatuses:Record<ListMode,RatingStatus[]>={scored:['rated','partial'],research:['rated','partial'],insufficient:['insufficient'],'not-rated':['not-rated']};
type AccountSession={username:string};
type RankRelease={runId:string;revision:number;rubricHash:string;token:string}&ReleaseMethod;
type RadarData={release?:RankRelease|null;run:ScanRun|null;pausedForCapacity?:boolean;dataRun:ScanRun|null;dataRunId?:string;snapshots:Snapshot[];rankPositions?:number[];storedEvaluations?:Array<{opportunity?:OpportunityEvaluation}>;favorites:string[];portfolioCount?:number;coverage?:{runId:string;total:number;fields:Record<string,number>}|null;aggregatesReady?:boolean;summary:{total:number;ratings?:Record<RatingStatus,number>|null;opportunityRanked?:number|null;opportunityNeedsResearch?:number|null;opportunityExcluded?:number|null;opportunityWithEvidence?:number|null;stale?:boolean};page:{hasMore:boolean;offset?:number}};
type RatedRow={s:Snapshot;e:OpportunityEvaluation;rank:number|null};
type CardQuote={price?:number;dailyChange?:number;provenance?:Snapshot['provenance']};
const names:Record<View,string>={opportunity:'الفرص الاستثمارية',favorites:'المفضلة',portfolio:'محفظتي'};
const request=apiJson;
/** Status reads in a row that must fail before the page reports a problem. */
const STATUS_FAILURES_SHOWN=3;
const post=(data:unknown)=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
export function mergeRecentQuote(base:Snapshot,alternative:Snapshot):Snapshot {
 const result={...base,provenance:{...base.provenance}};
 for(const field of ['price','dailyChange'] as const){
  const incoming=alternative.provenance[field],current=base.provenance[field];
  if(!Number.isFinite(alternative[field])||!incoming?.periodEnd)continue;
  if(current?.periodEnd&&incoming.periodEnd<current.periodEnd)continue;
  // Only a strictly newer quote replaces the profile's: an equal one from a list
  // card carries trimmed provenance and would break the match with the rating.
  if(current?.periodEnd===incoming.periodEnd&&current.availableAt&&incoming.availableAt<=current.availableAt)continue;
  result[field]=alternative[field];
  result.provenance[field]=incoming;
 }
 return result;
}
export function isTickerSearch(value:string){return /^[A-Za-z0-9][A-Za-z0-9.^-]{0,15}$/.test(value.trim());}

export default function RadarApp(){
 const [view,setView]=useState<View>('opportunity'),[opportunityState]=useState<OpportunityState>('ranked'),[listMode,setListMode]=useState<ListMode>('scored'),[query,setQuery]=useState(''),[search,setSearch]=useState('');
 const [data,setData]=useState<RadarData|null>(null),[ratedRows,setRatedRows]=useState<RatedRow[]>([]),[favorites,setFavorites]=useState<string[]>([]);
 const [cardQuotes,setCardQuotes]=useState<Record<string,CardQuote>>({});
 const [loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState(''),[listError,setListError]=useState(''),[notice,setNotice]=useState('');
 const [selected,setSelected]=useState<Snapshot|null>(null),[selectedOpportunity,setSelectedOpportunity]=useState<OpportunityEvaluation|null>(null),[profileDescription,setProfileDescription]=useState<ProfileDescription|null>(null),[detailLoading,setDetailLoading]=useState(false),[detailError,setDetailError]=useState('');
 const [reportOpen,setReportOpen]=useState(false),[scoreboardOpen,setScoreboardOpen]=useState(false);
 const [preview,setPreview]=useState<OpportunityEvaluation|null>(null);
 const researchFit=listMode==='research';
 const [portfolioCount,setPortfolioCount]=useState(0);
 const [account,setAccount]=useState<AccountSession|null>(null),[accountOpen,setAccountOpen]=useState(false),[accountMode,setAccountMode]=useState<'login'|'signup'>('login'),[accountUsername,setAccountUsername]=useState(''),[accountPassword,setAccountPassword]=useState(''),[accountBusy,setAccountBusy]=useState(false),[accountLoading,setAccountLoading]=useState(true),[accountError,setAccountError]=useState(''),[accountLoadError,setAccountLoadError]=useState(''),[accountRevision,setAccountRevision]=useState(0);
 const [settings,setSettings]=useState(false),[notificationBusy,setNotificationBusy]=useState(false),[saving,setSaving]=useState<string|null>(null);
 const [publishSecret,setPublishSecret]=useState('');
 const [hasMore,setHasMore]=useState(false),[copied,setCopied]=useState('');
 const selection=useRef<AbortController|null>(null),lastView=useRef({view,search}),listRequest=useRef<AbortController|null>(null),refreshRef=useRef<((append?:boolean)=>Promise<void>)|null>(null);
 const releaseRef=useRef<RankRelease|null>(null);
 const cursor=useRef(0),loadingRequest=useRef(false),favoriteVersion=useRef(0),favoritePending=useRef(false),lastResume=useRef(0),projectionRetries=useRef(0);
 const progress=scanProgress(data?.run);
 const scanPaused=!!data?.pausedForCapacity&&progress.active;
 const refresh=useCallback(async(append=false)=>{
  listRequest.current?.abort();const controller=new AbortController();listRequest.current=controller;loadingRequest.current=true;
  const {view,search}=lastView.current,offset=append?cursor.current:0,version=favoriteVersion.current;
  try{
   const stateParam=view==='opportunity'?`&state=${opportunityState}`:'';
   const pin=append&&releaseRef.current?`&runId=${encodeURIComponent(releaseRef.current.runId)}&release=${encodeURIComponent(releaseRef.current.token)}`:'';
   const fitParam=view==='opportunity'&&researchFit?'&fit=research':'';
   const ratingParam=view==='opportunity'?`&rating=${researchFit?'scored':listMode}`:'';
   const payload=await request<RadarData>(`/api/radar?view=compact&strategy=${view==='opportunity'?'opportunity':view}&q=${encodeURIComponent(search)}&limit=40&offset=${offset}${stateParam}${fitParam}${ratingParam}${pin}`,{signal:controller.signal});
   if(controller.signal.aborted)return;
   const snapshots=payload.snapshots;
   // The portfolio has its own data view. Its radar request updates shared
   // header counts, but must not publish stock-list rows without their ratings.
   const pageRows:RatedRow[]=view==='portfolio'?[]:snapshots.map((s,index)=>({s,e:canonicalRating(s,payload.storedEvaluations?.[index]?.opportunity),rank:payload.rankPositions?.[index]??null}));
   projectionRetries.current=0;if(payload.aggregatesReady===false&&view==='opportunity'){window.setTimeout(()=>{if(!controller.signal.aborted&&!document.hidden)void refreshRef.current?.(false)},15000)}releaseRef.current=payload.release??null;setData(payload);if(version===favoriteVersion.current&&!favoritePending.current)setFavorites(payload.favorites);setPortfolioCount(payload.portfolioCount??0);setHasMore(payload.page.hasMore);cursor.current=offset+snapshots.length;setListError('');setError('');
   if(view!=='portfolio'){
    setRatedRows(old=>append?[...old,...pageRows.filter(row=>!old.some(previous=>previous.s.symbol===row.s.symbol))]:pageRows);
    void saveOffline({savedAt:new Date().toISOString(),view,query:search,offset,pageSize:40,hasMore:payload.page.hasMore,run:payload.dataRun,release:payload.release,snapshots:payload.snapshots,evaluations:payload.storedEvaluations,ranks:payload.rankPositions}).catch(()=>{});
    if(!append)setCardQuotes({});
    if(snapshots.length){
     // A slow market-data provider must never hold the saved list hostage.
     void request<{quotes:Record<string,CardQuote>;errors?:string[]}>(`/api/favorite-quotes?symbols=${encodeURIComponent(snapshots.map(s=>s.symbol).join(','))}`,{signal:controller.signal}).then(result=>{
      if(controller.signal.aborted)return;
      setCardQuotes(previous=>append?{...previous,...result.quotes}:result.quotes);
      if(view==='favorites'&&result.errors?.length&&!Object.keys(result.quotes).length)setNotice('تعذّر تحديث أسعار المفضلة؛ عُرضت آخر لقطة محفوظة.');
     }).catch(()=>{if(!controller.signal.aborted&&view==='favorites')setNotice('تعذّر تحديث أسعار المفضلة؛ عُرضت آخر لقطة محفوظة.')});
    }
   }
  }catch(e){if(!controller.signal.aborted){const message=e instanceof Error?e.message:'تعذّر تحميل البيانات';if((e as any)?.code==='evaluation_pending'){window.setTimeout(()=>{if(!controller.signal.aborted)void refreshRef.current?.(false)},5_000)}else if((e as any)?.code==='projection_pending'&&projectionRetries.current<8){projectionRetries.current++;window.setTimeout(()=>{if(!controller.signal.aborted)void refreshRef.current?.(false)},Math.min(10_000,1200*projectionRetries.current))}else{setListError(message);setError(message)}}}
  finally{if(!controller.signal.aborted){setLoading(false);loadingRequest.current=false;}}
 },[opportunityState,listMode,researchFit]);
 useEffect(()=>{refreshRef.current=refresh},[refresh]);
 useEffect(()=>{lastView.current={view,search};cursor.current=0;queueMicrotask(()=>{setLoading(true);setRatedRows([]);void refresh()});return()=>listRequest.current?.abort()},[view,search,opportunityState,listMode,refresh]);
 useEffect(()=>{
  if(!progress.active)return;
  // One failed status read during a long scan tick is routine; the next one
  // a few seconds later usually succeeds, so only a run of failures is shown.
  let pending=false,failures=0;const controller=new AbortController();
  const timer=window.setInterval(async()=>{
   if(pending||document.hidden)return;pending=true;
   try{
    const payload=await request<{run:ScanRun|null;pausedForCapacity:boolean}>('/api/radar?status=1',{signal:controller.signal});
    if(controller.signal.aborted)return;
    failures=0;
    setData(old=>old?{...old,run:payload.run,pausedForCapacity:payload.pausedForCapacity}:old);
    if(payload.run&&!payload.pausedForCapacity&&scanProgress(payload.run).active&&Date.now()-Date.parse(payload.run.updated_at)>15_000&&Date.now()>Number(payload.run.lease_until||0)&&Date.now()-lastResume.current>15_000){
     lastResume.current=Date.now();void request('/api/background-scan/resume',post({runId:payload.run.id})).catch(()=>{});
    }
    const next=scanProgress(payload.run);
    if(!next.active){setNotice(next.phase);await refresh();}
   }catch(e){if(!controller.signal.aborted&&++failures>=STATUS_FAILURES_SHOWN)setError(e instanceof Error?e.message:'تعذّر تحديث حالة الفحص');}
   finally{pending=false;}
  },data?.pausedForCapacity?15_000:2500);
  return()=>{window.clearInterval(timer);controller.abort();};
 },[progress.active,refresh,data?.pausedForCapacity]);
 useEffect(()=>{if('serviceWorker'in navigator)void navigator.serviceWorker.register('/sw.js').catch(()=>{});return()=>selection.current?.abort()},[]);
 const loadAccount=useCallback(async()=>{
  setAccountLoading(true);setAccountLoadError('');
  try{const value=await request<{account:AccountSession|null}>('/api/account');setAccount(value.account)}
  catch(error){setAccountLoadError(error instanceof Error?error.message:'تعذّر التحقق من الحساب.')}
  finally{setAccountLoading(false)}
 },[]);
 useEffect(()=>{
  let active=true;
  void request<{account:AccountSession|null}>('/api/account').then(value=>{if(active)setAccount(value.account)}).catch(error=>{if(active)setAccountLoadError(error instanceof Error?error.message:'تعذّر التحقق من الحساب.')}).finally(()=>{if(active)setAccountLoading(false)});
  return()=>{active=false};
 },[]);
 useEffect(()=>{
  if(view==='portfolio')return;
  const hiddenAt={value:null as number|null};
  const refreshWhenVisible=()=>{
   if(document.visibilityState!=='visible'||loadingRequest.current)return;
   if(hiddenAt.value!=null&&Date.now()-hiddenAt.value<60_000)return;
   hiddenAt.value=null;
   if(view==='opportunity'){
    // Background metadata refresh must preserve loaded canonical ranking pages.
    // An active scan's completion or an explicit refresh replaces the snapshot.
    void request<{run:ScanRun|null;pausedForCapacity:boolean}>('/api/radar?status=1').then(payload=>setData(old=>old?{...old,run:payload.run,pausedForCapacity:payload.pausedForCapacity}:old)).catch(()=>{});
    // Refresh displayed completed-session quotes without replacing the saved
    // research scores or the user's current rank page. Keep this bounded to
    // the first two loaded pages; later pages refresh when explicitly loaded.
    const symbols=ratedRows.slice(0,80).map(({s})=>s.symbol);
    if(symbols.length)void request<{quotes:Record<string,CardQuote>}>(`/api/favorite-quotes?symbols=${encodeURIComponent(symbols.join(','))}`).then(payload=>setCardQuotes(current=>({...current,...payload.quotes}))).catch(()=>{});
    return;
   }
   void refresh();
  };
  const onVisibility=()=>{if(document.visibilityState==='hidden')hiddenAt.value=Date.now();else refreshWhenVisible()};
  const timer=window.setInterval(refreshWhenVisible,10*60_000);
  document.addEventListener('visibilitychange',onVisibility);
  return()=>{window.clearInterval(timer);document.removeEventListener('visibilitychange',onVisibility)};
 },[refresh,view,ratedRows]);

 async function scan(mode:'quick'|'full'='full'){
  setBusy(true);setError('');
  try{const p=await request<{run:ScanRun}>('/api/background-scan/start',post({mode}));setData(old=>old?{...old,run:p.run}:{run:p.run,dataRun:null,snapshots:[],favorites:[],summary:{total:0,opportunityRanked:0,opportunityNeedsResearch:0,opportunityExcluded:0},page:{hasMore:false}});setNotice('بدأ الفحص على الخادم. يمكنك إغلاق التطبيق والعودة لنفس الجولة.');await refresh()}
  catch(e){setError(e instanceof Error?e.message:'تعذّر بدء الفحص')}finally{setBusy(false)}
 }
 async function favorite(s:Snapshot){
  if(favoritePending.current)return;favoritePending.current=true;favoriteVersion.current++;setSaving(s.symbol);setError('');
  try{const saved=!favorites.includes(s.symbol);const p=await request<{favorites:string[]}>('/api/radar',post({action:'favorite',symbol:s.symbol,saved,...(saved?{snapshot:s}:{})}));setFavorites(p.favorites);if(view==='favorites')await refresh()}
  catch(e){setError(e instanceof Error?e.message:'تعذّر حفظ المفضلة')}finally{favoritePending.current=false;favoriteVersion.current++;setSaving(null)}
 }
 async function accountAction(event:React.FormEvent){
  event.preventDefault();setAccountBusy(true);setError('');setAccountError('');
  try{
   const value=await request<{account:AccountSession|null}>('/api/account',post({action:accountMode,username:accountUsername,password:accountPassword}));
   setAccount(value.account);setAccountPassword('');setAccountOpen(false);setAccountRevision(version=>version+1);await refresh();setNotice(accountMode==='signup'?'تم إنشاء الحساب ومزامنة بيانات هذا الجهاز.':'تم تسجيل الدخول ومزامنة بياناتك.');
  }catch(error){const message=error instanceof Error?error.message:'تعذّر تسجيل الحساب.';setAccountError(message);setError(message)}finally{setAccountBusy(false)}
 }
 async function logout(){
  setAccountBusy(true);setError('');setAccountError('');
  try{await request('/api/account',post({action:'logout'}));setAccount(null);setAccountRevision(version=>version+1);await refresh();setNotice('تم تسجيل الخروج.')}catch(error){const message=error instanceof Error?error.message:'تعذّر تسجيل الخروج.';setAccountError(message);setError(message)}finally{setAccountBusy(false)}
 }
 function syncCardQuote(profile:Snapshot){
  if(Number.isFinite(profile.price)&&Number.isFinite(profile.dailyChange)&&profile.provenance.price?.tag?.includes('last completed session close'))setCardQuotes(current=>{
   const previous=current[profile.symbol];
   const newest=previous?mergeRecentQuote(profile,{...profile,...previous,provenance:{...profile.provenance,...previous.provenance}}):profile;
   return {...current,[profile.symbol]:{price:newest.price??undefined,dailyChange:newest.dailyChange??undefined,provenance:{price:newest.provenance.price,dailyChange:newest.provenance.dailyChange}}};
  });
  setRatedRows(current=>current.map(row=>row.s.symbol!==profile.symbol?row:{...row,s:mergeRecentQuote(row.s,profile)}));
 }
 async function openCompany(s:Snapshot){
  selection.current?.abort();const controller=new AbortController();selection.current=controller;
  setSelected(s);setSelectedOpportunity(null);setPreview(ratedRows.find(row=>row.s.symbol===s.symbol)?.e??null);setProfileDescription(null);setDetailLoading(true);setDetailError('');
  const pin=data?.release?`&runId=${encodeURIComponent(data.release.runId)}&release=${encodeURIComponent(data.release.token)}`:'';
  try{const p=await request<{snapshot:Snapshot;evaluation:OpportunityEvaluation;profileDescription?:ProfileDescription|null;stale?:boolean;chartHistory?:{stale:boolean;availableAt:string}|null;historyUnavailable?:boolean}>(`/api/company?symbol=${encodeURIComponent(s.symbol)}&includeHistory=1${pin}`,{signal:controller.signal});if(!controller.signal.aborted){if(!p.stale)syncCardQuote(p.snapshot);setSelected(previous=>previous?.symbol===p.snapshot.symbol?mergeRecentQuote(p.snapshot,previous):p.snapshot);setSelectedOpportunity(canonicalRating(p.snapshot,p.evaluation));setProfileDescription(p.profileDescription??null);setDetailError(p.stale?'تعذّر تحديث بيانات الشركة؛ هذه نسخة محفوظة بتاريخ سابق.':p.chartHistory?.stale?`تعذّر تحديث الرسم السعري؛ عُرض آخر تاريخ محفوظ حتى ${p.chartHistory.availableAt.slice(0,10)}.`:p.historyUnavailable?'تعذّر جلب التاريخ السعري الآن؛ أعد المحاولة.':'')}}
  catch(e){if(!controller.signal.aborted)setDetailError(e instanceof Error?e.message:'تعذّر تحديث الملف')}
  finally{if(!controller.signal.aborted)setDetailLoading(false)}
 }
 function closeCompany(){selection.current?.abort();setSelected(null);setSelectedOpportunity(null);setPreview(null);setProfileDescription(null);setDetailLoading(false)}
 async function copy(symbol:string){try{await navigator.clipboard.writeText(symbol);setCopied(symbol);window.setTimeout(()=>setCopied(''),1500)}catch{setNotice('تعذّر النسخ؛ يمكنك تحديد الرمز ونسخه يدويًا.')}}
 async function lookup(){
  setSearch(query.trim());
  if(!isTickerSearch(query))return;
  const found=ratedRows.find(row=>row.s.symbol===query.trim().toUpperCase());if(found){await openCompany(found.s);return;}
  const symbol=query.trim().toUpperCase();
  await openCompany({symbol,name:symbol,asOf:new Date().toISOString(),provenance:{}});
 }
 async function notifications(testOnly=false){
  setNotificationBusy(true);setError('');
  try{
   if(!('Notification'in window)||!('serviceWorker'in navigator)||!('PushManager'in window))throw Error('على iPhone افتح الموقع في Safari، أضفه للشاشة الرئيسية، ثم افتحه من الأيقونة لتفعيل الإشعارات.');
   if(!testOnly&&await Notification.requestPermission()!=='granted')throw Error('لم يُمنح إذن الإشعارات؛ راجع إعدادات المتصفح.');
   const registration=await Promise.race([navigator.serviceWorker.ready,new Promise<never>((_,reject)=>window.setTimeout(()=>reject(Error('تعذّر تجهيز الإشعارات؛ أعد فتح التطبيق ثم حاول مجددًا.')),10000))]);let subscription=await registration.pushManager.getSubscription();
   if(testOnly&&!subscription)throw Error('فعّل الإشعارات أولًا، ثم اختبر وصولها.');
   if(!testOnly){
    const key=await request<{publicKey:string}>('/api/push/key');
    if(!key.publicKey)throw Error('مفتاح الإشعارات غير مضبوط على الخادم.');
    const normalized=key.publicKey.replace(/-/g,'+').replace(/_/g,'/');
    const bytes=Uint8Array.from(atob(normalized.padEnd(Math.ceil(normalized.length/4)*4,'=')),c=>c.charCodeAt(0));
    subscription=subscription||await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:bytes});
    await request('/api/push/subscribe',post(subscription));setNotice('حُفظ الاشتراك. اضغط اختبار الإشعار للتحقق من وصوله إلى جهازك.');
   }else {await request('/api/push/test',post({endpoint:subscription!.endpoint}));setNotice('قبل مزود الإشعارات رسالة الاختبار؛ تأكد من وصولها على جهازك.');}
  }catch(e){setError(e instanceof Error?e.message:'تعذّر إرسال الإشعار')}finally{setNotificationBusy(false)}
 }
 function exportData(){const pin=data?.release?('&runId='+encodeURIComponent(data.release.runId)+'&release='+encodeURIComponent(data.release.token)):'';const link=document.createElement('a');link.href='/api/export?kind=data'+pin;link.download='radar-opportunity-universe.json';link.click()}
 async function importFile(file?:File){if(!file)return;if(!publishSecret){setError('أدخل مفتاح نشر المشغّل لاستيراد النتائج.');return;}setBusy(true);try{if(file.size>4_000_000)throw Error('الحد الأقصى 4 MB');const value=JSON.parse(await file.text());const records=Array.isArray(value)?value:Array.isArray(value.results)?value.results.map((row:{snapshot:Snapshot})=>row.snapshot):value.snapshots;await request('/api/radar',{...post({action:'import',records}),headers:{'Content-Type':'application/json','x-radar-import':publishSecret}});setPublishSecret('');await refresh();setNotice('حُفظت اللقطة وأُعيد تقييمها.')}catch(e){setError(e instanceof Error?e.message:String(e))}finally{setBusy(false)}}
 // Keep the API state filter invariant at the rendering boundary too.
 const visibleEvaluated=useMemo(()=>view==='favorites'?ratedRows:view==='opportunity'?ratedRows.filter(({e})=>listStatuses[listMode].includes(ratingStatusOf(e))):[],[ratedRows,view,listMode]);
 const ratings=data?.summary.ratings,scoredCount=ratings?ratings.rated+ratings.partial:data?.summary.total??0;
 const selectedCardQuote=selected?cardQuotes[selected.symbol]:null;
 const selectedCardPriceSource=selectedCardQuote?.provenance?.price;
 const selectedCompletedClose=selectedCardPriceSource?.tag?.includes('last completed session close')&&selectedCardPriceSource.periodEnd&&Number.isFinite(selectedCardQuote?.price)?{price:selectedCardQuote!.price!,periodEnd:selectedCardPriceSource.periodEnd,source:selectedCardPriceSource.source}:null;
 return <div className="radar-app" dir="rtl">
  <header className="radar-header"><div className="header-inner">
   <div className="header-line"><div className="brand"><h1>رادار الشركات الصغيرة</h1><p>{(data?.summary.total??0).toLocaleString('en-US')} شركة مفحوصة · {day(data?.dataRun?.updated_at)}</p></div>
   <div className="header-actions"><button className={`favorite-pill ${view==='favorites'?'chosen':''}`} onClick={()=>setView('favorites')} aria-label={`المفضلة: ${favorites.length}`}><Star size={18} fill={view==='favorites'?'currentColor':'none'}/><span>{favorites.length}</span></button><button className={`account-pill ${account?'signed-in':''}`} onClick={()=>setAccountOpen(true)} aria-label={account?`الحساب ${account.username}`:accountLoading?'جارٍ التحقق من الحساب':'فتح مزامنة الحساب'}><UserRound size={17}/><span>{account?.username||(accountLoading?'جارٍ التحقق':'مزامنة')}</span></button><button className="scan-button" onClick={()=>scan()} disabled={busy||progress.active}><RefreshCw size={16} className={busy||progress.active?'spin':''}/>{busy?'جارٍ البدء':progress.active?'جارٍ الفحص':'فحص السوق'}</button></div></div>
   <form className="search-box" onSubmit={e=>{e.preventDefault();void lookup()}}><Search size={18}/><input aria-label="ابحث برمز السهم أو اسم الشركة" placeholder="ابحث برمز السهم أو اسم الشركة" value={query} onChange={e=>{setQuery(e.target.value);if(!e.target.value)setSearch('')}}/><button disabled={!query.trim()||busy}>بحث</button></form>
  </div></header>
  <main className="radar-main">
   {(error||notice)&&<div className={`message ${error?'error':''}`} role={error?'alert':'status'}><span>{error||notice}</span><button aria-label="إغلاق الرسالة" onClick={()=>{setError('');setNotice('')}}><X size={16}/></button></div>}
   {data?.summary.stale&&<div className="message" role="status"><span>{(data.release as ReleaseMethod|undefined)?.previousMethod?'بيانات السوق المعروضة من الفحص السابق. يمكن تحديثها بفحص جديد.':'درجات جميع الأسهم محفوظة بالنموذج الحالي. يمكن تحديث بيانات السوق بفحص جديد.'}</span><button onClick={()=>scan()} disabled={busy||progress.active}>تحديث الآن</button></div>}
   {(data?.run||busy)&&<section className="scan-panel" aria-label="تقدم فحص السوق"><div className="scan-heading"><b>{busy&&!data?.run?'تجهيز الفحص':scanPaused?'الفحص متوقف مؤقتًا لحماية مساحة التخزين':progress.phase}</b><strong dir="ltr">{progress.percent.toFixed(2)}<small> / 100.00%</small></strong></div><Progress value={progress.percent} aria-label="تقدم فحص السوق" aria-valuetext={`${progress.percent.toFixed(2)} بالمئة، ${scanPaused?'متوقف مؤقتًا بسبب مساحة التخزين':progress.phase}`}/><div className="scan-meta"><span>{(([4,5,10,11].includes(data?.run?.stage??-1)?data?.run?.offset:data?.run?.processed)??0).toLocaleString('en-US')} / {(data?.run?.total??0).toLocaleString('en-US')} في المرحلة</span><span>{scanPaused?'المؤشر محفوظ وسيُستأنف تلقائيًا بعد توفير مساحة':progress.active?'الفحص مستمر على الخادم':data?.run?.failed?`${data.run.failed} شركة تعذّر جلب بياناتها`:'النتائج محفوظة'}</span></div>{scanPaused&&<p className="muted" role="status">لم تتأكد مساحة تخزين فعلية كافية لمتابعة الفحص. النتائج المحفوظة باقية، وسيُستأنف المؤشر بعد عودة السعة الآمنة.</p>}{data?.run?.error&&<p className="muted">{data.run.error}</p>}<details><summary>تفاصيل التقدم</summary><p>النسبة تمثل مراحل العمل المنجزة، وليست نسبة الوقت المتبقي. تتحرك فقط مع تقدم محفوظ من الخادم؛ {OPPORTUNITY_SEC_PROGRESS_DETAIL}</p>{data?.run?.stage===5&&<p>عداد هذه المرحلة هو موضع المرور على قائمة المُصدرين، وليس عدد طلبات Company Facts. الطلبات تُرسل فقط للمُصدرين ذوي البيانات الناقصة؛ الطلبات المؤقتة المتبقية: {(data.run.retryPending??0).toLocaleString('en-US')}.</p>}<p dir="ltr">{data?.run?.id}</p><p>آخر تحديث: {data?.run?.updated_at||'بانتظار الخادم'}</p></details></section>}
   {(data?.run||data?.dataRun)&&<p><button className="text-button" onClick={()=>{setReportOpen(true);setSettings(true)}}>عرض نتائج الجولة وأسباب حالة كل شركة</button>{' '}<button className="text-button" onClick={()=>setScoreboardOpen(true)}>سجل النتائج بعد النشر</button>{data?.run&&data?.dataRun&&data.run.id!==data.dataRun.id&&<span> · القوائم تعرض آخر نتيجة محفوظة؛ تقرير الجولة يعرض الفحص الأحدث.</span>}</p>}
   <Tabs value={view} onValueChange={v=>{setView(v as View);setQuery('');setSearch('')}} dir="rtl" className="main-tabs"><TabsList aria-label="القوائم الرئيسية">{(['opportunity','favorites','portfolio'] as View[]).map(v=><TabsTrigger key={v} value={v} className={v}>{v==='portfolio'&&<BriefcaseBusiness size={16}/>} {names[v]} <span>({v==='portfolio'?portfolioCount:v==='favorites'?favorites.length:data?.summary.total??0})</span></TabsTrigger>)}</TabsList></Tabs>
   {view==='portfolio'?<PortfolioView key={accountRevision} onOpenCompany={snapshot=>void openCompany(snapshot) } onCountChange={setPortfolioCount}/>:<>
   <section className={`strategy-brief ${view}`}>
    {view==='favorites'?<><div className="section-line"><h2>المفضلة ({favorites.length})</h2><button className="text-button" onClick={()=>setView('opportunity')}>عودة للفرص</button></div><p>قائمتك الخاصة. الحفظ لا يجعل السهم مؤهلًا أو يغيّر ترتيبه.</p></>:<>
   {view==='opportunity'&&<><PreviousMethodNote release={data?.release}/><p>{researchFit?'قائمة بحث أولية من الأسهم التي تجتاز شروط العرض، بترتيبها في القائمة الكاملة نفسه.':'الشركات ذات البيانات الكافية أولًا، ثم ذات البيانات الجزئية، وداخل كل مجموعة من الدرجة الأعلى إلى الأدنى.'} الدرجة من 100 تلخص البيانات المتاحة عن الشركة، وليست احتمال ربح ولا توقعًا للسعر.</p>
     <div className="research-fit-switch" role="group" aria-label="الشركات المعروضة">{([['scored','لها درجة',ratings?scoredCount:null],['research','قائمة بحث أولية',null],['insufficient','بلا بيانات كافية',ratings?.insufficient??null],['not-rated','غير مقيَّمة',ratings?.['not-rated']??null]] as const).map(([mode,label,total])=><button type="button" key={mode} aria-pressed={listMode===mode} onClick={()=>setListMode(mode)}>{label}{total!=null&&<> <span dir="ltr">{total.toLocaleString('en-US')}</span></>}</button>)}</div>
     {ratings&&<p className="rating-totals">المجموع {(data?.summary.total??0).toLocaleString('en-US')} ورقة مالية: {ratings.rated.toLocaleString('en-US')} بيانات كافية، {ratings.partial.toLocaleString('en-US')} بيانات جزئية، {ratings.insufficient.toLocaleString('en-US')} بلا بيانات كافية، {ratings['not-rated'].toLocaleString('en-US')} غير مقيَّمة.</p>}
     {researchFit&&<details className="research-fit-details"><summary>قائمة بحث أولية وليست فرص شراء مؤكدة · عرض الشروط</summary><p>شركات تشغيلية بأسهم عادية ومدرجة حاليًا، قيمتها السوقية حتى 5 مليارات دولار، مع إيرادات سنوية مرتبطة بالمُصدر من SEC، وسيولة مرصودة لا تقل عن 150 ألف دولار يوميًا، وإشارة تقييم موجبة، ودون خطر تمويل شديد أو مرتفع معروف. الرقم على كل بطاقة هو رتبتها الأصلية في القائمة الكاملة. بيانات السوق قد تكون حقوق استخدامها غير محسومة.</p></details>}
     {data?.aggregatesReady===false&&<div className="message" role="status">يجري تجهيز ملخص البيانات وتغطية المصادر في الخلفية؛ ستظهر الأعداد عند اكتمالهما.</div>}
    <details><summary>كيف يعمل الترتيب والدرجة؟</summary><p>لكل عامل وزن معلن، وتظهر درجته ووزنه وما بُني عليه وما نقصه داخل ملف الشركة. عند تساوي الدرجات يُستخدم رمز السهم بترتيب ثابت.</p><p>تغطية البيانات بجانب الدرجة تبيّن كم توفر من المدخلات المطلوبة. من 80% تُعد البيانات كافية، ومن 60% جزئية، ودون ذلك لا تُعرض درجة. أدوات الشراء والأسهم الممتازة والوحدات والحقوق لا تُقيَّم لأنها ليست أسهم شركات عادية.</p><p>نقص البيانات ليس حكمًا على الشركة. التقييم أداة بحث، وليس توقعًا للعائد أو توصية استثمارية.</p></details></>}

    </>}
   </section>
   <div className="utility-row"><span>{loading?'جارٍ تحميل القائمة…':`${visibleEvaluated.length} نتيجة معروضة${view==='opportunity'&&researchFit?' · بحث أولي':''}${search?` · ${search}`:''}`}</span><div><button onClick={()=>void refresh()} disabled={loading} aria-label="تحديث القائمة"><RefreshCw size={17} className={loading?'spin':''}/></button><button onClick={exportData} aria-label={view==='opportunity'&&researchFit?'تصدير الترتيب الكامل':'تصدير النتائج'}><Download size={17}/></button><button onClick={()=>setSettings(true)} aria-label="الإشعارات ومركز البيانات"><Bell size={17}/><Database size={17}/></button></div></div>
   {data?.run&&data.dataRunId&&data.run.id!==data.dataRunId&&<p className="muted">نعرض آخر نتيجة محفوظة حتى ينتهي الفحص الجديد؛ لن تُستبدل بنتيجة لا تزال قيد المعالجة.</p>}
   {loading?<div className="list-loading" role="status"><RefreshCw className="spin"/> جارٍ تحميل القائمة المحفوظة…</div>:visibleEvaluated.length?<ul className="stock-list">{visibleEvaluated.map(({s,e,rank})=>{const session=cardSession(s,cardQuotes[s.symbol]);const {price:sessionPrice,dailyChange:sessionChange,priceDate,changeDate,completedClose,hasPrice}=session;const hasChange=sessionChange!=null;return <li className={`stock-card opportunity ${favorites.includes(s.symbol)?'saved':''}`} key={s.symbol}>
    <button type="button" className="card-open" aria-label={`فتح ملف ${s.symbol}${displayScore(e)==null?`، ${ratingStatusText[ratingStatusOf(e)]}`:rank!=null?`، الرتبة ${rank} من ${scoredCount}`:''}`} onClick={()=>void openCompany(s)}/>
    <div className="opportunity-card-head"><div><div className="stock-identity"><b dir="ltr">{s.symbol}</b><button type="button" className="copy-button" onClick={()=>copy(s.symbol)} aria-label={`نسخ ${s.symbol}`}>{copied===s.symbol?'تم':'نسخ'}</button><button type="button" className={`star-button ${favorites.includes(s.symbol)?'saved':''}`} onClick={()=>favorite(s)} disabled={saving===s.symbol} aria-label={`${favorites.includes(s.symbol)?'إزالة':'إضافة'} ${s.symbol} ${favorites.includes(s.symbol)?'من':'إلى'} المفضلة`}><Star size={21} fill={favorites.includes(s.symbol)?'currentColor':'none'}/></button></div><p dir="auto">{s.nameAr||s.name}</p><small className="card-rank">{displayScore(e)==null?'خارج الترتيب لأن السهم بلا درجة':rank!=null?`المرتبة #${rank.toLocaleString('en-US')} من ${scoredCount.toLocaleString('en-US')} سهمًا لها درجة`:'الرتبة الأصلية غير متاحة'}</small></div><RatingScore evaluation={e} securityType={s.securityType}/></div>
    <div className="card-session"><div><span>{completedClose?'إغلاق آخر جلسة مكتملة':'السعر في اللقطة'}</span>{priceDate&&<time dir="ltr">{day(priceDate)}</time>}<b dir="ltr">{hasPrice?price(sessionPrice):'—'}</b></div><div><span>{hasChange?'تغير آخر جلسة':'تغير آخر جلسة غير متاح'}</span>{hasChange&&<time dir="ltr">{day(changeDate)}</time>}<strong className={hasChange?(sessionChange!>=0?'pass':'fail'):'muted'} dir="ltr">{hasChange?percent(sessionChange):'—'}</strong></div></div>
    <p className="card-context">{e.researchState==='excluded'?'ملاحظة سلامة · ':e.researchState==='needs-research'?'أدلة تحتاج مراجعة · ':''}{e.dataCoveragePct===undefined&&`${coverageText(e)} · `}مراجعة المصادر {e.coveragePct.toFixed(0)}% · لقطة البيانات <time dir="ltr">{day(snapshotDate(s))}</time>{day(snapshotDate(s))!==day(s.asOf)&&<> · حدّ التقييم <time dir="ltr">{day(s.asOf)}</time></>}</p>
   </li>})}</ul>:listError?<section className="empty-state" role="alert"><h2>تعذّر تحميل القائمة المحفوظة</h2><p>{listError}</p><button className="scan-button" onClick={()=>void refresh()}>إعادة المحاولة</button></section>:<section className="empty-state"><h2>{view==='favorites'?'لم تضف أي سهم إلى المفضلة':search?'لا توجد نتائج مطابقة':view==='opportunity'&&researchFit?'لا توجد شركات تطابق شروط البحث الأولي الحالية':view==='opportunity'&&data?.dataRun?'لا توجد أوراق في هذه الفئة':view==='opportunity'?'لا توجد لقطة أسهم محفوظة':'لم تُنشأ لقطة سوق بعد'}</h2><p>{view==='favorites'?'اضغط النجمة بجانب السهم لحفظه هنا.':search?'ابحث برمز سهم لفتح ملفه، أو امسح البحث لرؤية القائمة.':view==='opportunity'&&researchFit?'قد ينقص دليل SEC المرتبط بالمُصدر أو السيولة أو التقييم، أو توجد إشارة تمويل مرتفعة. غياب السهم هنا لا يعني أنه غير واعد؛ راجع ترتيب جميع الأسهم وفجوات الأدلة في ملفه.':data?.dataRun?'اختر فئة أخرى من الأزرار أعلاه.':'ابدأ فحص السوق. ستظهر الحالات التي تحتاج بحثًا بوضوح، ولن تُعرض درجات الفئات القديمة.'}</p>{!data?.dataRun&&view!=='favorites'&&<button className="scan-button" onClick={()=>scan()} disabled={busy||progress.active}>فحص السوق</button>}</section>}
   {hasMore&&!loading&&<button className="load-more" onClick={()=>refresh(true)}>عرض المزيد <ChevronDown size={16}/></button>}
   <footer className="radar-footer"><h3>ما لا تفعله هذه الأداة</h3><p>الدرجة تلخص البيانات المتاحة وتُرتّب الأسهم التي لها بيانات كافية، ولا تمثّل وعدًا بالعائد. تُجمع نماذج Form 4 في الفحص الآلي وتُحفظ مع مصادرها؛ كل حقيقة ناقصة تبقى غير متاحة. احتمال العائد لم يُقَس بعد باختبار تاريخي مستقل.</p><button onClick={()=>setSettings(true)}>المنهجية والمصادر وسجل التدقيق</button></footer>
   </>}
  </main>
  <ScoreboardDialog open={scoreboardOpen} onOpenChange={setScoreboardOpen}/>
  <CompanySheet snapshot={selected} release={data?.release} opportunityEvaluation={selectedOpportunity} preview={preview} profileDescription={profileDescription} cardCompletedClose={selectedCompletedClose} loading={detailLoading} error={detailError} onClose={closeCompany} onRetry={()=>selected&&openCompany(selected)} favorite={selected?favorites.includes(selected.symbol):false} onFavorite={()=>selected&&favorite(selected)} onCopy={()=>selected&&copy(selected.symbol)}/>
  <Dialog open={accountOpen} onOpenChange={open=>{setAccountOpen(open);if(!open)setAccountError('')}}><DialogContent className="account-dialog" dir="rtl"><DialogTitle>{account?'حساب المزامنة':'مزامنة بياناتك بين الأجهزة'}</DialogTitle><DialogDescription>{account?'المحفظة والمفضلة محفوظتان على هذا الحساب ويمكن فتحهما من الهاتف والكمبيوتر.':'أنشئ حسابًا بكلمة مرور حتى تظهر المحفظة والمفضلة نفسها على كل أجهزتك.'}</DialogDescription>{accountLoadError&&<div className="message error" role="alert"><span>{accountLoadError}</span><button onClick={()=>void loadAccount()}>إعادة المحاولة</button></div>}{accountError&&<div className="message error" role="alert">{accountError}</div>}{accountLoading?<p role="status">جارٍ التحقق من حالة الحساب…</p>:accountLoadError?null:account?<div className="account-status"><div><UserRound size={22}/><b dir="ltr">{account.username}</b></div><p>آخر التغييرات تُحفظ على الخادم وتظهر بعد تسجيل الدخول بهذا الحساب.</p><button className="account-submit" onClick={()=>void logout()} disabled={accountBusy}><LogOut size={17}/>{accountBusy?'جارٍ التنفيذ…':'تسجيل الخروج'}</button></div>:<form className="account-form" onSubmit={accountAction}><div className="account-mode" role="group" aria-label="نوع الحساب"><button type="button" aria-pressed={accountMode==='login'} className={accountMode==='login'?'active':''} onClick={()=>setAccountMode('login')}>تسجيل الدخول</button><button type="button" aria-pressed={accountMode==='signup'} className={accountMode==='signup'?'active':''} onClick={()=>setAccountMode('signup')}>إنشاء حساب</button></div><label>اسم المستخدم<input required minLength={3} maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9._-]{2,31}" autoComplete="username" value={accountUsername} onChange={event=>setAccountUsername(event.target.value)} placeholder="مثال: yousef" dir="ltr"/></label><label>كلمة المرور<input required minLength={8} maxLength={128} type="password" autoComplete={accountMode==='login'?'current-password':'new-password'} value={accountPassword} onChange={event=>setAccountPassword(event.target.value)} placeholder="8 أحرف على الأقل" dir="ltr"/></label><p>بياناتك الحالية على هذا الجهاز ستُنقل إلى الحساب عند الإنشاء أو تسجيل الدخول.</p><button className="account-submit" disabled={accountBusy}>{accountBusy?<RefreshCw className="spin" size={17}/>:accountMode==='login'?<LogIn size={17}/>:<UserRound size={17}/>} {accountBusy?'جارٍ الحفظ…':accountMode==='login'?'دخول ومزامنة':'إنشاء ومزامنة'}</button></form>}</DialogContent></Dialog>
  <Dialog open={settings} onOpenChange={setSettings}><DialogContent className="settings-dialog" dir="rtl" showCloseButton={false}><DialogClose className="absolute top-4 left-4" aria-label="إغلاق مركز البيانات"><X size={20}/></DialogClose><DialogTitle>مركز البيانات والإشعارات</DialogTitle><DialogDescription>حالة المصادر والفحص، وأدوات حفظ النتائج ومراجعتها.</DialogDescription>
   <div className="settings-scroll">{(error||notice)&&<div className={`message ${error?'error':''}`} role={error?'alert':'status'}>{error||notice}</div>}<section><h3>إشعار اكتمال الفحص</h3><p>على iPhone: افتح الموقع في Safari ← أضف إلى الشاشة الرئيسية ← افتحه من الأيقونة ← فعّل الإشعارات ← وافق على الإذن ← اختبر الإشعار.</p><div className="action-pair"><button onClick={()=>notifications()} disabled={notificationBusy}>تفعيل الإشعارات</button><button onClick={()=>notifications(true)} disabled={notificationBusy}>اختبار الإشعار</button></div><small>قبول الإرسال من المزود ليس دليل وصول على الهاتف.</small></section>
   <section><h3>منهجية الفرص الاستثمارية الموحدة</h3><dl className="data-grid"><div><dt>نسخة التقييم</dt><dd dir="ltr">{OPPORTUNITY_SPEC.version}</dd></div><div><dt>المدة الافتراضية</dt><dd>{OPPORTUNITY_SPEC.defaultHorizonMonths} أشهر</dd></div><div><dt>الدرجة</dt><dd>نهائية من 100</dd></div><div><dt>اكتمال حساب المعادلة</dt><dd>100% من الأوزان الثابتة</dd></div></dl><div className="coverage-chips">{OPPORTUNITY_SPEC.factors.map(f=><span key={f.id}>{f.label}: {f.weight}%</span>)}</div><p className="muted">اكتمال حساب المعادلة يعني تطبيق الأوزان الثابتة على كل تقييم؛ لا يعني اكتمال بيانات السهم. تظهر تغطية المدخلات ومراجعة المصادر لكل سهم على بطاقته.</p><p className="muted">التحقق التاريخي لنموذج الفرص الموحد لم يكتمل. لا نعرض احتمال عائد، ولا نعتبر نتائج الفئات السابقة اعتمادًا لهذا النموذج.</p></section>
   <section><h3>حالة البحث والاختبار</h3><p>الموفرون المجانيون ومصادر SEC يجري ربطها بعوامل التقييم. يلزم اختبار زمني point-in-time يشمل الشركات المشطوبة، الأحداث المستقبلية الناضجة، وتكاليف التداول قبل إعلان أي اعتماد.</p><p className="muted">لا تُفسّر النتيجة على أنها نصيحة استثمارية أو ضمان أداء.</p></section>
   {reportOpen&&(data?.run||data?.dataRun)&&<ScanReport key={`${data?.dataRun?.id??data?.run?.id}:opportunity`} runId={(data?.dataRun?.id??data?.run?.id)!} releaseToken={data?.release?.token} onOpen={symbol=>{setSettings(false);void openCompany({symbol,name:symbol,asOf:new Date().toISOString(),provenance:{}})}}/>}
   <section><h3>تغطية آخر فحص</h3><dl className="data-grid"><div><dt>دليل السوق</dt><dd>{data?.run?.universe_total??'—'}</dd></div><div><dt>أسعار متاحة</dt><dd>{data?.run?.quote_coverage??'—'}</dd></div><div><dt>شركات لها أساسيات</dt><dd>{data?.run?.fundamental_coverage??'—'}</dd></div><div><dt>طلبات غير مكتملة</dt><dd>{data?.run?.failed??'—'}</dd></div></dl>{data?.coverage&&<><p>تغطية الحقول من {data.coverage.total.toLocaleString('en-US')} لقطة محفوظة:</p><div className="coverage-chips">{([['revenue','إيرادات'],['netIncome','صافي الدخل'],['fcf','FCF'],['cash','نقد'],['debt','دين'],['medianDollarVolume20d','سيولة 20 يومًا'],['return12m','عائد سنة'],['low52w','قاع 52 أسبوعًا'],['ma30w','MA30W'],['dilution','تخفيف']] as const).map(([key,label])=><span key={key}>{label}: {Math.round(data.coverage!.fields[key]/Math.max(1,data.coverage!.total)*100)}%</span>)}</div></>}<p>{data?.run?.source||'لا يوجد فحص بعد'}</p><p>الحقول غير المتاحة تبقى غير مثبتة. راجع مصدر كل قيمة وتاريخ توفرها داخل ملف الشركة؛ عدم وجود رقم لا يتحول إلى صفر.</p><div className="action-pair"><button onClick={()=>scan('quick')} disabled={busy||progress.active}>فحص عينة 12 سهمًا</button><button onClick={()=>refresh()}>تحديث الحالة</button></div></section>
   <section><h3>التصدير والاستيراد الإداري</h3><div className="export-links"><a href="/api/export?kind=audit" download>سجل التدقيق</a><a href="/api/export?kind=spec" download>مواصفة المحرك</a><a href="/api/export?kind=schema" download>قالب البيانات</a></div><p className="file-import">نشر ملف في ترتيب السوق يؤثر على جميع الزوار؛ أدخل مفتاح المشغّل. لا يُحفظ المفتاح في المتصفح.</p><label className="file-import">مفتاح النشر<input type="password" autoComplete="off" value={publishSecret} onChange={event=>setPublishSecret(event.target.value)} dir="ltr"/></label><label className="file-import">استيراد لقطات موثقة<input type="file" accept="application/json" disabled={busy||!publishSecret} onChange={e=>importFile(e.target.files?.[0])}/></label></section>
   <section><h3>خصوصية المفضلة</h3><p>المفضلة منفصلة لكل هوية دخول، أو لكل متصفح للزائر غير المسجل، ومحفوظة على الخادم. لم تُنقل عناصر القائمة المشتركة السابقة إلى قائمتك. حذف ملفات تعريف الارتباط للزائر غير المسجل يفقده مفتاح قائمته.</p></section></div>
  </DialogContent></Dialog>
 </div>;
}
