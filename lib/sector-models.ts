import type {OpportunityFactorId} from './opportunity-spec';

/** Which financial model fits a company. Chosen only from the SEC SIC code;
 * quote-vendor sector labels are not classification evidence. */
/** 'asset-holding': most of the balance sheet is one held asset class (today:
 * digital assets reported under ASU 2023-08). No company model measures that. */
export type BusinessKind='operating'|'bank'|'insurer'|'reit'|'utility'|'financial'|'shell'|'asset-holding'|'unclassified';
/** Operating companies split again by their own results, not by industry. */
export type RatingModelId='operating'|'loss-making'|'bank'|'insurer'|'reit'|'utility'|'financial';
export type PeerFamily=Exclude<BusinessKind,'shell'|'asset-holding'|'unclassified'>;
export type Curve=ReadonlyArray<readonly [number,number]>;

export const BUSINESS_KIND_LABELS:Record<BusinessKind,string>={operating:'شركة تشغيلية',bank:'بنك',insurer:'شركة تأمين',reit:'صندوق استثمار عقاري',utility:'شركة مرافق',financial:'خدمات مالية وعقارية',shell:'شركة استحواذ بلا نشاط','asset-holding':'شركة تحتفظ بأصل واحد',unclassified:'نشاط غير مصنف'};
export const RATING_MODEL_LABELS:Record<RatingModelId,string>={operating:'نموذج الشركات التشغيلية',  'loss-making':'نموذج الشركات الخاسرة',bank:'نموذج البنوك',insurer:'نموذج شركات التأمين',reit:'نموذج صناديق العقار',utility:'نموذج المرافق',financial:'نموذج الخدمات المالية والعقارية'};

export function businessKindForSic(sic:number|null|undefined):BusinessKind {
 if(!Number.isInteger(sic)||sic!<=0||sic!>9999)return 'unclassified';
 if(sic===6770)return 'shell';
 if(sic===6798)return 'reit';
 // 6021/6022/6029 commercial banks, 6035/6036 savings institutions.
 if(sic!>=6020&&sic!<=6039)return 'bank';
 if(sic!>=6300&&sic!<=6399)return 'insurer';
 // Waste, sanitary and remediation services sit in SIC 495x but have ordinary
 // unregulated operating economics.
 if(sic!>=4900&&sic!<=4999)return sic!>=4950&&sic!<=4959?'operating':'utility';
 // 6794 patent owners and lessors (licensors, franchisors) earn operating
 // revenue from their rights, not from a balance sheet of financial assets.
 if(sic===6794)return 'operating';
 if(sic!>=6000&&sic!<=6999)return 'financial';
 // Government and non-operating establishments have no applicable model.
 if(sic!>=9000)return 'unclassified';
 return 'operating';
}

/** SIC as recorded by classifySecIssuerModel in the sourced issuer evidence. */
export function sicFromEvidenceTag(tag:string|undefined):number|null{
 const value=Number(tag?.match(/^SIC (\d{1,4}):/)?.[1]);
 return Number.isInteger(value)&&value>0?value:null;
}

/** Monotonic piecewise-linear grade on 0–10. A small change in the input can
 * only make a small change in the grade; outside the ends the grade is flat. */
/** A value that is not a finite number has no grade, never the top one. */
export function gradeOnCurve(curve:Curve,value:number):number|null {
 if(!Number.isFinite(value))return null;
 if(value<=curve[0][0])return curve[0][1];
 for(let index=1;index<curve.length;index++){
  const [x1,y1]=curve[index];
  if(value<=x1){const [x0,y0]=curve[index-1];return y0+(y1-y0)*(value-x0)/(x1-x0);}
 }
 return curve[curve.length-1][1];
}
export function curveDirection(curve:Curve):1|-1{return curve[curve.length-1][1]>=curve[0][1]?1:-1;}

/** Fixed standards. Yields (x ÷ price) are used instead of multiples because
 * they stay continuous and ordered through zero and negative values. */
export const CURVES={
 salesYield:[[0,0],[.05,1.5],[.1,3.5],[1/6,5.5],[1/3,7.5],[1,9],[2,10]],
 fcfYield:[[0,0],[.1,10]],
 earningsYield:[[0,0],[.02,2],[.05,5],[.08,8],[.12,10]],
 ffoYield:[[0,0],[.04,3],[.06,5],[.08,7],[.12,10]],
 bookYield:[[0,0],[.2,1],[1/3,2],[.5,3.5],[2/3,5],[1,7],[1.5,9],[2,10]],
 // Cash share of cash plus debt: 0.5 is cash equal to debt.
 cashShare:[[0,0],[.5,5],[2/3,10]],
 margin:[[0,0],[.2,10]],
 runwayYears:[[0,0],[2,10]],
 monthsOfCash:[[0,0],[6,1],[12,3],[24,7],[36,9],[48,10]],
 cashConversion:[[0,0],[1.25,10]],
 grossMargin:[[0,0],[2/3,10]],
 growth:[[0,0],[.4,10]],
 steadyGrowth:[[-.05,0],[0,2],[.05,5],[.1,8],[.15,10]],
 marginChange:[[-.05,0],[0,5],[.05,10]],
 // (now − before) ÷ (|now| + |before|): 0 is unchanged.
 relativeChange:[[-.5,0],[0,5],[.5,10]],
 // A company with an operating loss can reach half marks at most.
 operatingLoss:[[-1,0],[-.5,1.5],[-.25,3],[0,5]],
 dilution:[[0,10],[.25,0]],
 returnOnEquity:[[0,0],[.05,2.5],[.1,5],[.15,7.5],[.2,10]],
 bankReturnOnAssets:[[0,0],[.005,3],[.01,6],[.015,9],[.02,10]],
 insurerReturnOnAssets:[[0,0],[.01,4],[.03,8],[.05,10]],
 utilityReturnOnAssets:[[0,0],[.02,4],[.035,7],[.05,10]],
 financialReturnOnAssets:[[0,0],[.02,3],[.05,6],[.1,10]],
 bankEquity:[[.04,0],[.07,4],[.09,6],[.12,9],[.15,10]],
 insurerEquity:[[.05,0],[.1,3],[.2,6],[.35,9],[.5,10]],
 loansToDeposits:[[.7,10],[.85,8],[1,5],[1.2,1],[1.3,0]],
 provisionRate:[[0,10],[.0025,8],[.005,6],[.01,3],[.02,0]],
 expenseRatio:[[.8,10],[.92,6],[1,2],[1.08,0]],
 utilityLeverage:[[.5,10],[.65,7],[.75,4],[.85,1],[.9,0]],
 reitLeverage:[[.35,10],[.5,7],[.6,5],[.75,2],[.95,0]],
 interestCoverage:[[1,0],[2,4],[3,6.5],[5,9],[7,10]],
 ffoMargin:[[0,0],[.2,3],[.4,6.5],[.6,10]],
 payout:[[.5,10],[.7,8],[.85,5],[1,2],[1.2,0]],
 worstYearReturn:[[-.05,0],[0,3],[.05,6],[.1,10]],
} as const satisfies Record<string,Curve>;

export type MetricId='sales-multiple'|'price-sales'|'fcf-yield'|'earnings-yield'|'ffo-yield'|'book-yield'|'cash-debt'|'fcf-margin'|'runway'|'months-of-cash'|'profit-margin'|'cash-conversion'|'gross-margin'|'margin-trend'|'growth'|'burn-trend'|'operating-loss'|'roe'|'roa'|'equity-assets'|'liabilities-assets'|'loans-deposits'|'provision-rate'|'expense-ratio'|'interest-coverage'|'ffo-margin'|'ffo-payout'|'worst-year'|'piotroski'|'dilution'|'financing-review'|'earnings-outcome'|'intrinsic-value-sensitivity'|'moving-average'|'range'|'trailing-return';
export type ComponentSpec={
 id:string;factor:Exclude<OpportunityFactorId,'catalysts'>;weight:number;label:string;metric:MetricId;
 /** Fixed standard. Absent when the metric already supplies a 0–10 grade. */
 curve?:Curve;
 /** Half of the grade comes from the industry percentile when there are enough peers. */
 peer?:true;
 /** Reported only by part of the industry. It counts when observed and is not
  * demanded otherwise; adding it can never lower the coverage percentage. */
 optional?:true;
};

type Row=[factor:ComponentSpec['factor'],id:string,weight:number,label:string,curve?:Curve,flags?:'peer'|'optional-peer',metric?:MetricId];
const table=(rows:Row[]):readonly ComponentSpec[]=>rows.map(([factor,id,weight,label,curve,flags,metric])=>({factor,id,weight,label,metric:metric??id as MetricId,...(curve?{curve}:{}),...(flags?{peer:true as const}:{}),...(flags==='optional-peer'?{optional:true as const}:{})}));
const technical:Row[]=[
 ['technicalTiming','moving-average',40,'السعر مقابل متوسط 30 أسبوعًا'],['technicalTiming','range',30,'موضع السعر ضمن نطاق السنة'],['technicalTiming','trailing-return',30,'عائد السعر خلال 12 شهرًا'],
];
// Insider-purchase materiality (30 of 100) has no working denominator source for
// any listing, so it left this table; the two measured parts keep 40:30.
const management:Row[]=[
 ['management','dilution-discipline',40,'انضباط إصدار الأسهم',CURVES.dilution,undefined,'dilution'],['management','earnings-outcome',30,'آخر ربع مقابل الربع نفسه قبل سنة (SEC)',CURVES.relativeChange],
];
const balanceSheetRisk=(leverage:Row):Row[]=>[leverage,['downsideRisk','dilution',30,'زيادة عدد الأسهم خلال سنة',CURVES.dilution],['downsideRisk','worst-year',30,'أضعف سنة من آخر ثلاث سنوات',CURVES.worstYearReturn]];

/** Each table maps one kind of company into the same seven scored factors.
 * Weights are shares inside a factor; the factor weights live in the spec. */
export const RATING_MODELS:Record<RatingModelId,readonly ComponentSpec[]>={
 operating:table([
  ['valuation','intrinsic-value-sensitivity',60,'القيمة الجوهرية المقدرة'],['valuation','sales-multiple',25,'المبيعات إلى قيمة المنشأة',CURVES.salesYield,'peer'],['valuation','fcf-yield',15,'عائد التدفق النقدي الحر',CURVES.fcfYield,'peer'],
  ['financialStrength','cash-debt',40,'النقد مقابل الدين',CURVES.cashShare,'peer'],['financialStrength','fcf-margin',40,'هامش التدفق النقدي الحر',CURVES.margin,'peer'],['financialStrength','runway',20,'سنوات تغطية النقد',CURVES.runwayYears],
  ['earningsQuality','profit-margin',21,'هامش صافي الربح',CURVES.margin,'peer'],['earningsQuality','fcf-margin',28,'هامش التدفق النقدي الحر',CURVES.margin,'peer'],['earningsQuality','cash-conversion',21,'تحول الربح إلى نقد',CURVES.cashConversion,'peer'],['earningsQuality','piotroski',30,'فحوص بيوتروسكي التسعة'],
  ['competitivePosition','gross-margin',50,'الهامش الإجمالي',CURVES.grossMargin,'peer'],['competitivePosition','margin-trend',30,'تغير هامش التشغيل',CURVES.marginChange,'peer'],['competitivePosition','growth',20,'نمو الإيرادات',CURVES.growth,'peer'],
  ['downsideRisk','cash-debt',40,'النقد مقابل الدين',CURVES.cashShare,'peer'],['downsideRisk','dilution',30,'زيادة عدد الأسهم خلال سنة',CURVES.dilution],['downsideRisk','financing-review',30,'مراجعة مخاطر التمويل'],
  ...management,...technical,
 ]),
 'loss-making':table([
  // Price/sales on the market value, not enterprise value: a loss-making
  // company's cash is already counted in strength and downside, and it is being
  // spent, so it must not also make the shares look cheap.
  ['valuation','price-sales',70,'المبيعات إلى القيمة السوقية',CURVES.salesYield,'peer'],['valuation','book-yield',30,'القيمة الدفترية إلى السعر',CURVES.bookYield,'peer'],
  ['financialStrength','months-of-cash',60,'أشهر تغطية النقد',CURVES.monthsOfCash],['financialStrength','cash-debt',40,'النقد مقابل الدين',CURVES.cashShare,'peer'],
  ['earningsQuality','burn-trend',40,'اتجاه حرق النقد',CURVES.relativeChange],['earningsQuality','operating-loss',30,'حجم الخسارة التشغيلية إلى الإيرادات',CURVES.operatingLoss,'peer'],['earningsQuality','piotroski',30,'فحوص بيوتروسكي التسعة'],
  ['competitivePosition','growth',50,'نمو الإيرادات',CURVES.growth,'peer'],['competitivePosition','gross-margin',50,'الهامش الإجمالي',CURVES.grossMargin,'peer'],
  ['downsideRisk','months-of-cash',40,'أشهر تغطية النقد',CURVES.monthsOfCash],['downsideRisk','dilution',30,'زيادة عدد الأسهم خلال سنة',CURVES.dilution],['downsideRisk','financing-review',30,'مراجعة مخاطر التمويل'],
  ...management,...technical,
 ]),
 bank:table([
  ['valuation','book-yield',60,'القيمة الدفترية إلى السعر',CURVES.bookYield,'peer'],['valuation','earnings-yield',40,'عائد الأرباح',CURVES.earningsYield,'peer'],
  ['financialStrength','equity-assets',60,'حقوق الملكية إلى الأصول',CURVES.bankEquity,'peer'],['financialStrength','loans-deposits',40,'القروض إلى الودائع',CURVES.loansToDeposits,'peer'],
  ['earningsQuality','roa',60,'العائد على الأصول',CURVES.bankReturnOnAssets,'peer'],['earningsQuality','provision-rate',40,'مخصصات الائتمان إلى القروض',CURVES.provisionRate,'peer'],
  ['competitivePosition','roe',60,'العائد على حقوق الملكية',CURVES.returnOnEquity,'peer'],['competitivePosition','growth',40,'نمو الإيرادات',CURVES.steadyGrowth,'peer'],
  ...balanceSheetRisk(['downsideRisk','equity-assets',40,'حقوق الملكية إلى الأصول',CURVES.bankEquity,'peer']),...management,...technical,
 ]),
 insurer:table([
  ['valuation','book-yield',60,'القيمة الدفترية إلى السعر',CURVES.bookYield,'peer'],['valuation','earnings-yield',40,'عائد الأرباح',CURVES.earningsYield,'peer'],
  ['financialStrength','equity-assets',100,'حقوق الملكية إلى الأصول',CURVES.insurerEquity,'peer'],
  ['earningsQuality','roa',60,'العائد على الأصول',CURVES.insurerReturnOnAssets,'peer'],['earningsQuality','expense-ratio',40,'المطالبات والمصروفات إلى الإيرادات',CURVES.expenseRatio,'optional-peer'],
  ['competitivePosition','roe',60,'العائد على حقوق الملكية',CURVES.returnOnEquity,'peer'],['competitivePosition','growth',40,'نمو الإيرادات',CURVES.steadyGrowth,'peer'],
  ...balanceSheetRisk(['downsideRisk','equity-assets',40,'حقوق الملكية إلى الأصول',CURVES.insurerEquity,'peer']),...management,...technical,
 ]),
 reit:table([
  ['valuation','ffo-yield',70,'عائد الأموال من العمليات FFO إلى السعر',CURVES.ffoYield,'peer'],['valuation','book-yield',30,'القيمة الدفترية إلى السعر',CURVES.bookYield,'peer'],
  ['financialStrength','liabilities-assets',60,'الالتزامات إلى الأصول',CURVES.reitLeverage,'peer'],['financialStrength','interest-coverage',40,'تغطية الفوائد',CURVES.interestCoverage,'peer'],
  ['earningsQuality','ffo-margin',60,'هامش FFO',CURVES.ffoMargin,'peer'],['earningsQuality','ffo-payout',40,'التوزيعات إلى FFO',CURVES.payout,'optional-peer'],
  ['competitivePosition','growth',60,'نمو الإيرادات',CURVES.steadyGrowth,'peer'],['competitivePosition','roe',40,'العائد على حقوق الملكية',CURVES.returnOnEquity,'peer'],
  ...balanceSheetRisk(['downsideRisk','liabilities-assets',40,'الالتزامات إلى الأصول',CURVES.reitLeverage,'peer']),...management,...technical,
 ]),
 utility:table([
  ['valuation','earnings-yield',60,'عائد الأرباح',CURVES.earningsYield,'peer'],['valuation','book-yield',40,'القيمة الدفترية إلى السعر',CURVES.bookYield,'peer'],
  ['financialStrength','liabilities-assets',50,'الالتزامات إلى الأصول',CURVES.utilityLeverage,'peer'],['financialStrength','interest-coverage',50,'تغطية الفوائد',CURVES.interestCoverage,'peer'],
  ['earningsQuality','roa',60,'العائد على الأصول',CURVES.utilityReturnOnAssets,'peer'],['earningsQuality','profit-margin',40,'هامش صافي الربح',CURVES.margin,'peer'],
  ['competitivePosition','roe',60,'العائد على حقوق الملكية',CURVES.returnOnEquity,'peer'],['competitivePosition','growth',40,'نمو الإيرادات',CURVES.steadyGrowth,'peer'],
  ...balanceSheetRisk(['downsideRisk','liabilities-assets',40,'الالتزامات إلى الأصول',CURVES.utilityLeverage,'peer']),...management,...technical,
 ]),
 financial:table([
  ['valuation','earnings-yield',60,'عائد الأرباح',CURVES.earningsYield,'peer'],['valuation','book-yield',40,'القيمة الدفترية إلى السعر',CURVES.bookYield,'peer'],
  ['financialStrength','equity-assets',100,'حقوق الملكية إلى الأصول',CURVES.insurerEquity,'peer'],
  ['earningsQuality','roa',50,'العائد على الأصول',CURVES.financialReturnOnAssets,'peer'],['earningsQuality','profit-margin',50,'هامش صافي الربح',CURVES.margin,'peer'],
  ['competitivePosition','roe',60,'العائد على حقوق الملكية',CURVES.returnOnEquity,'peer'],['competitivePosition','growth',40,'نمو الإيرادات',CURVES.growth,'peer'],
  ...balanceSheetRisk(['downsideRisk','equity-assets',40,'حقوق الملكية إلى الأصول',CURVES.insurerEquity,'peer']),...management,...technical,
 ]),
};

export type CalibratedFactor='valuation'|'financialStrength'|'earningsQuality'|'competitivePosition'|'downsideRisk';
/** Points taken off a factor grade (0–10) of a model whose curves are more
 * generous than the operating model's. In the 2026-12-20 list (run 5bd177e7,
 * 3,970 rated or partial shares) banks and insurers held 58 of the top 100
 * while they were 14% of rated shares: the median bank graded 2.4 higher on
 * valuation and 2.0 higher on downside risk than the median operating company.
 * - Each family is matched to the operating model at its 65th percentile of the
 *   factor grade before risk caps, the upper middle where the ranking is
 *   decided. Matching medians left 1 bank in the top 100 (families differ in
 *   spread); matching the 80th percentile left 18. At the 65th, each family's
 *   share of the top 250 is near its share of rated shares.
 * - Only the factors whose parts differ between models are calibrated;
 *   management and timing use the same inputs for every company.
 * - A family is only ever lowered: one below the reference may be weaker in
 *   fact (the financial model holds many loss-making firms), and raising it
 *   would lift weak companies. Loss-making companies are not calibrated.
 * - Values are rounded to 0.1 and change only with a new rubric version. */
export const MODEL_CALIBRATION:Readonly<Record<RatingModelId,Readonly<Record<CalibratedFactor,number>>>>={
 operating:{valuation:0,financialStrength:0,earningsQuality:0,competitivePosition:0,downsideRisk:0},
 'loss-making':{valuation:0,financialStrength:0,earningsQuality:0,competitivePosition:0,downsideRisk:0},
 bank:{valuation:-1.1,financialStrength:-1.1,earningsQuality:-0.8,competitivePosition:-0.7,downsideRisk:-1.5},
 insurer:{valuation:-0.7,financialStrength:-0.8,earningsQuality:-1.2,competitivePosition:-0.8,downsideRisk:-1.7},
 reit:{valuation:-0.3,financialStrength:-0.2,earningsQuality:-0.1,competitivePosition:0,downsideRisk:-0.2},
 utility:{valuation:0,financialStrength:0,earningsQuality:-0.4,competitivePosition:-0.2,downsideRisk:-1},
 financial:{valuation:0,financialStrength:-1.9,earningsQuality:0,competitivePosition:0,downsideRisk:-0.1},
};
export const MODEL_CALIBRATION_REFERENCE='run 5bd177e7 · 2026-12-20 · 65th percentile of factor grades before risk caps, against the operating model';

/** Ratios collected from every company of a family for the industry percentile. */
export function peerMetricsForFamily(family:PeerFamily):Array<{metric:MetricId;higherIsBetter:boolean}>{
 const models=family==='operating'?[...RATING_MODELS.operating,...RATING_MODELS['loss-making']]:RATING_MODELS[family];
 const seen=new Map<MetricId,boolean>();
 for(const item of models)if(item.peer&&item.curve)seen.set(item.metric,curveDirection(item.curve)===1);
 return [...seen].map(([metric,higherIsBetter])=>({metric,higherIsBetter}));
}
