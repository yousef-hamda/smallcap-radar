import test from 'node:test';
import assert from 'node:assert/strict';
import {auditOpportunityAvailability} from '../../.test-build/opportunity-proxies.mjs';
import {evaluateOpportunity} from '../../.test-build/opportunity-engine.mjs';

const asOf='2026-10-03T12:00:00Z';
const source=(overrides={})=>({source:'SEC fixture',url:'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json',periodStart:'2025-10-01',periodEnd:'2026-09-30',availableAt:'2026-10-01T00:00:00Z',retrievedAt:asOf,currency:'USD',scope:'consolidated',rightsStatus:'unknown',confidence:'high',...overrides});
const snapshot=()=>({symbol:'AUDIT',name:'Synthetic diagnostic fixture',asOf,securityType:'common',listingStatus:'current',price:10,marketCap:1000,revenue:100,fcf:20,netIncome:15,cash:100,debt:30,provenance:{price:source({periodStart:undefined,periodEnd:'2026-10-02',availableAt:'2026-10-02T20:00:00Z'}),marketCap:source({periodStart:undefined,periodEnd:'2026-10-02',availableAt:'2026-10-02T20:00:00Z'}),industryModel:source({periodStart:undefined,source:'SEC EDGAR submissions · issuer SIC classification',tag:'SIC 3571: Electronic Computers'}),revenue:source(),fcf:source(),netIncome:source(),cash:source({periodStart:undefined}),debt:source({periodStart:undefined})}});
const component=(report,factorId,componentId)=>report.factors.find(factor=>factor.factorId===factorId).components.find(item=>item.componentId===componentId);

test('availability inspection is score neutral and keeps supported zero grades distinct from missing grades',()=>{
 const row=snapshot();row.revenueGrowth=0;row.provenance.revenueGrowth=source();
 const before=evaluateOpportunity(row);
 const report=auditOpportunityAvailability(row);
 const after=evaluateOpportunity(row);
 assert.deepEqual(after,before);
 assert.equal(report.scoreNeutral,true);
 // Replaced: growth is a graded competitive component (zero growth is an
 // observed, low grade), insider materiality left the model, and catalysts
 // report only the reviewed-event requirement.
 assert.equal(component(report,'competitivePosition','growth').state,'usable');
 assert.equal(component(report,'catalysts','reviewed-material-event').state,'missing');
 assert.equal(report.factors.find(factor=>factor.factorId==='catalysts').applicable,false);
 assert.equal(component(report,'management','insider-purchase-materiality'),undefined);
 assert.equal(report.model,'operating');
});

test('diagnostics distinguish missing values, absent provenance, stale observations and wrong market source',()=>{
 const row=snapshot();
 row.debt=null;delete row.provenance.cash;
 row.price=10;row.provenance.price=source({periodStart:undefined,periodEnd:'2026-09-20',availableAt:'2026-09-20T20:00:00Z'});
 row.ma30w=9;row.provenance.ma30w=source({periodStart:undefined,periodEnd:'2026-10-02',availableAt:'2026-10-02T20:00:00Z',source:'Unrecognized market history'});
 const report=auditOpportunityAvailability(row);
 const balance=component(report,'financialStrength','cash-debt');
 assert(balance.reasons.some(reason=>reason.code==='missing-value'&&reason.input==='debt'));
 assert(balance.reasons.some(reason=>reason.code==='missing-provenance'&&reason.input==='cash'));
 const timing=component(report,'technicalTiming','moving-average');
 assert(timing.reasons.some(reason=>reason.code==='stale-price-observation'&&reason.input==='price'));
 assert(timing.reasons.some(reason=>reason.code==='wrong-market-source'&&reason.input==='ma30w'));
});

test('diagnostics identify future evidence, incompatible currency and non-consolidated scope',()=>{
 const row=snapshot();
 row.cash=100;row.debt=30;
 row.provenance.cash=source({periodStart:undefined,currency:'USD'});
 row.provenance.debt=source({periodStart:undefined,currency:'EUR'});
 row.fcf=20;row.revenue=100;
 row.provenance.fcf=source({scope:'segment'});
 row.provenance.netIncome=source({availableAt:'2026-10-04T00:00:00Z'});
 const report=auditOpportunityAvailability(row);
 assert(component(report,'financialStrength','cash-debt').reasons.some(reason=>reason.code==='incompatible-currency'));
 assert(component(report,'financialStrength','fcf-margin').reasons.some(reason=>reason.code==='non-consolidated-scope'&&reason.input==='fcf'));
 assert(component(report,'earningsQuality','profit-margin').reasons.some(reason=>reason.code==='future-evidence'&&reason.input==='netIncome'));
});

test('diagnostics identify malformed dates, future retrievals and unauditable source URLs',()=>{
 const row=snapshot();
 row.provenance.netIncome=source({periodEnd:'2026-02-30'});
 row.provenance.fcf=source({retrievedAt:'2026-10-04T00:00:00Z'});
 row.grossMargin=0.45;
 row.provenance.grossMargin=source({url:'http://example.test/facts'});
 const report=auditOpportunityAvailability(row);
 assert(component(report,'earningsQuality','profit-margin').reasons.some(reason=>reason.code==='invalid-evidence-date'&&reason.input==='netIncome'));
 assert(component(report,'earningsQuality','fcf-margin').reasons.some(reason=>reason.code==='future-retrieval'&&reason.input==='fcf'));
 assert(component(report,'competitivePosition','gross-margin').reasons.some(reason=>reason.code==='invalid-source-url'&&reason.input==='grossMargin'));
});

test('rights state is reported separately from numeric availability and no raw values are returned',()=>{
 const row=snapshot();
 const report=auditOpportunityAvailability(row);
 const ratio=component(report,'valuation','sales-multiple');
 assert(ratio.inputs.some(input=>input.key==='marketCap'||input.key==='revenue'));
 assert(ratio.inputs.every(input=>input.rightsStatus==='unknown'||input.rightsStatus===null));
 const serialized=JSON.stringify(report);
 assert(!serialized.includes(row.symbol));
 assert(!serialized.includes(row.name));
 assert(!serialized.includes('1000'));
});
