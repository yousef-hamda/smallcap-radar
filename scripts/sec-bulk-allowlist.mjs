import {createHash} from 'node:crypto';
/** What the nightly SEC bulk copy keeps. The worker reads nothing else, so any
 * concept added to the parsers in lib/ must also match here; a test derives the
 * list from those parsers and fails when one is missing. */
export const SEC_CONCEPT_ALLOWLIST={
 exact:new Set([
  // Balance sheet
  'Assets','AssetsCurrent','AssetsNet','Liabilities','LiabilitiesCurrent','CurrentAssets','CurrentLiabilities','Equity','EquityAttributableToOwnersOfParent','StockholdersEquity','StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest','MinorityInterest','Goodwill','IntangibleAssetsNetExcludingGoodwill','Inventories','InventoryNet','AccountsReceivableNetCurrent','RetainedEarningsAccumulatedDeficit',
  'CashAndCashEquivalents','CashAndCashEquivalentsAtCarryingValue','CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents','ShortTermInvestments','ContractWithCustomerLiability','ContractWithCustomerLiabilityCurrent','ContractWithCustomerLiabilityNoncurrent',
  // Debt
  'Borrowings','BorrowingsCurrent','BorrowingsNoncurrent','CurrentBorrowingsAndCurrentPortionOfNoncurrentBorrowings','CurrentPortionOfLongtermBorrowings','DebtAndCapitalLeaseObligations','DebtCurrent','LongtermBorrowings','NoncurrentPortionOfNoncurrentSecuredBankLoansReceived','NoncurrentPortionOfOtherNoncurrentBorrowings','ShortTermBorrowings','CommercialPaper','LinesOfCreditCurrent','NotesPayable','NotesPayableCurrent','SeniorNotes',
  // Income statement
  'CostOfRevenue','CostOfSales','FinanceCosts','GrossProfit','GrossProfitLoss','IncomeTaxExpenseBenefit','IncomeTaxExpenseContinuingOperations','InterestAndDebtExpense','OperatingExpenses','OperatingIncomeLoss','OperatingProfitLoss','ProfitLoss','ProfitLossFromOperatingActivities','Revenue','RevenueAndOperatingIncome','RevenueFromContractsWithCustomers','Revenues','RevenuesNetOfInterestExpense','NetIncomeLoss','NetIncomeLossAvailableToCommonStockholdersBasic','ResearchAndDevelopmentExpense','SellingGeneralAndAdministrativeExpense',
  'RemainingPerformanceObligation','RevenueRemainingPerformanceObligation','ShareBasedCompensation','AllocatedShareBasedCompensationExpense',
  // Banks and insurers
  'Deposits','InterestAndDividendIncomeOperating','InterestIncomeExpenseNet','NoninterestIncome','NoninterestExpense','PremiumsEarnedNet','PolicyholderBenefitsAndClaimsIncurredNet','BenefitsLossesAndExpenses','AllowanceForLoanAndLeaseLosses',
  // Sector rating models (lib/sec-opportunity.ts buildSecModelFacts)
  'ProfitLossAttributableToOwnersOfParent','ProfitLossBeforeTax','CostsAndExpenses','RegulatedAndUnregulatedOperatingRevenue','ElectricUtilityRevenue',
  'GainLossOnDispositionOfRealEstateDiscontinuedOperations','GainLossOnDispositionOfAssets1','GainLossOnDispositionOfAssets','PaymentsOfOrdinaryDividends',
  'FinancingReceivableCreditLossExpenseReversal','FinancingReceivableExcludingAccruedInterestCreditLossExpenseReversal','CreditLossExpenseReversal',
  'FinancingReceivableExcludingAccruedInterestAfterAllowanceForCreditLoss','FinancingReceivableAfterAllowanceForCreditLoss','FinancingReceivableExcludingAccruedInterestBeforeAllowanceForCreditLoss','NotesReceivableNet','LoansAndAdvancesToCustomers','DepositsFromCustomers',
  'PaymentsToAcquireOilAndGasPropertyAndEquipment','PaymentsToExploreAndDevelopOilAndGasProperties','PaymentsToAcquireOtherPropertyPlantAndEquipment','PaymentsForCapitalImprovements',
  'NoncontrollingInterests','RedeemableNoncontrollingInterestEquityCarryingAmount','PreferredStockValue','PreferredStockValueOutstanding','DebtSecuritiesAvailableForSaleCurrent','HeldToMaturitySecuritiesCurrent',
  // Cash flow
  'CashFlowsFromUsedInOperatingActivities','NetCashFlowsFromUsedInOperatingActivities','ProceedsFromIssuanceOfCommonStock','PaymentsForRepurchaseOfCommonStock',
  // Shares
  'CommonStockSharesOutstanding','CommonStockSharesIssued','EntityCommonStockSharesOutstanding','EntityPublicFloat','NumberOfSharesOutstanding','NumberOfSharesIssued','AdjustedWeightedAverageShares','WeightedAverageShares','BasicEarningsLossPerShare','DilutedEarningsLossPerShare',
 ]),
 patterns:[
  /^LongTermDebt/,/^LongTermNotes/,/^LoansAndLeasesReceivable/,/^FinancingReceivable.*Net/,/^ProvisionFor(?:Loan|Lease|Credit|Other)/,/^CryptoAssetFairValue/,/^InterestExpense/,/^Interest(?:AndDividend|AndFee)Income/,
  /^RevenueFromContractWithCustomer/,/^SalesRevenue/,/^CostOfGoodsAndServicesSold/,/^NetCashProvidedByUsedIn/,/^PaymentsToAcquirePropertyPlantAndEquipment/,/^PaymentsToAcquireProductiveAssets$/,/^PurchaseOfPropertyPlantAndEquipment/,/^PaymentsOfDividends/,/^DividendsPaid/,
  /^Depreciation/,/^AmortizationOfIntangibleAssets$/,/^RealEstate/,/^GainLossOnSale/,/^GainsLossesOnSalesOfInvestmentRealEstate/,/^ImpairmentOfRealEstate/,/^MarketableSecurities/,/^AvailableForSaleSecurities(?:DebtSecurities)?(?:Current)?$/,
  /^WeightedAverageNumberOf.*Shares/,/^EarningsPerShare/,/^IncomeLossFromContinuingOperations/,/^ExpenseFrom(?:Equitysettled)?Sharebased/i,/^ShareBasedCompensationArrangementByShareBasedPaymentAwardEquityInstrumentsOtherThanOptionsTotalCompensation/,
 ],
};
const NAMESPACES=['us-gaap','ifrs-full','dei'];
const RECENT_COLUMNS=['accessionNumber','filingDate','reportDate','acceptanceDateTime','form','items','primaryDocument','primaryDocDescription'];
const ISSUER_FIELDS=['cik','entityType','sic','sicDescription','name','tickers','exchanges','category','fiscalYearEnd','stateOfIncorporation'];
/** Changes whenever what a copy keeps changes. A copy made under another filter
 * is missing concepts the parsers now read, so the sync rebuilds it even when
 * SEC has not published a new archive. */
export const SEC_BULK_FILTER_VERSION=createHash('sha256').update(JSON.stringify({exact:[...SEC_CONCEPT_ALLOWLIST.exact].sort(),patterns:SEC_CONCEPT_ALLOWLIST.patterns.map(String),NAMESPACES,RECENT_COLUMNS,ISSUER_FIELDS})).digest('hex').slice(0,12);
export const allowedConcept=concept=>SEC_CONCEPT_ALLOWLIST.exact.has(concept)||SEC_CONCEPT_ALLOWLIST.patterns.some(pattern=>pattern.test(concept));

/** Keep the SEC shape with fewer concepts. Returns null when the file belongs to
 * another issuer or nothing usable is left: the worker then asks SEC itself, so
 * a filter gap can never be read as "this company reports nothing". */
export function compactCompanyFacts(payload,cik){
 if(!payload||Number(payload.cik)!==cik||typeof payload.facts!=='object'||!payload.facts)return null;
 const facts={};let financial=0;
 for(const namespace of NAMESPACES){
  const kept={};
  for(const [concept,value] of Object.entries(payload.facts[namespace]??{}))if(allowedConcept(concept)&&value?.units){kept[concept]={units:value.units};if(namespace!=='dei')financial++;}
  if(payload.facts[namespace])facts[namespace]=kept;
 }
 return financial?{cik:payload.cik,entityName:payload.entityName,facts}:null;
}
export function compactSubmissions(payload,cik){
 const recent=payload?.filings?.recent;
 if(!payload||Number(payload.cik)!==cik||!Array.isArray(recent?.form)||!Array.isArray(recent?.accessionNumber))return null;
 return {...Object.fromEntries(ISSUER_FIELDS.filter(key=>key in payload).map(key=>[key,payload[key]])),filings:{recent:Object.fromEntries(RECENT_COLUMNS.filter(key=>Array.isArray(recent[key])).map(key=>[key,recent[key]]))}};
}
