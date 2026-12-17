import { db, ensureSchema } from './storage';
import { companyBySymbol, yahooBulkQuotes, type Company } from './providers';
import { type Snapshot } from './engine';
import { calculatePortfolio, type PortfolioQuote, type PortfolioTransaction } from './portfolio';
import { secUserAgentCacheVersion } from './sec-user-agent';
import { usdIlsRates } from './usd-ils';

type PortfolioResult={transactions:PortfolioTransaction[];quotes:Record<string,PortfolioQuote>;[key:string]:unknown};
const portfolioCache=new Map<string,{expiresAt:number;value:PortfolioResult}>();
const PORTFOLIO_CACHE_TTL=15_000;
const PORTFOLIO_CACHE_LIMIT=64;
// Quotes are display data. Keep new observations in a bounded process cache
// instead of writing a SQLite row every time a portfolio is opened.
const portfolioQuoteCache=new Map<string,{expiresAt:number;quote:Company}>();
const PORTFOLIO_QUOTE_TTL=5*60_000;
const PORTFOLIO_QUOTE_CACHE_LIMIT=256;
function rememberQuote(quote:Company,now:number){
 portfolioQuoteCache.delete(quote.ticker);
 portfolioQuoteCache.set(quote.ticker,{expiresAt:now+PORTFOLIO_QUOTE_TTL,quote});
 while(portfolioQuoteCache.size>PORTFOLIO_QUOTE_CACHE_LIMIT)portfolioQuoteCache.delete(portfolioQuoteCache.keys().next().value!);
}
export function invalidatePortfolioCache(owner?:string){
  if(owner){portfolioCache.delete(owner);return;}
  portfolioCache.clear();
}

const parseMetadata = (value: unknown) => {
  try { return value ? JSON.parse(String(value)) : {}; } catch { return {}; }
};

export function transactionFromRow(row: any): PortfolioTransaction {
  return {
    id: String(row.id),
    symbol: String(row.symbol),
    companyName: String(row.company_name),
    side: row.side === 'sell' ? 'sell' : 'buy',
    quantity: Number(row.quantity),
    price: Number(row.price),
    fees: Number(row.fees || 0),
    tradeDate: String(row.trade_date),
    note: String(row.note || ''),
    metadata: parseMetadata(row.metadata),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function readPortfolioTransactions(owner: string) {
  await ensureSchema();
  const rows = (await db().prepare('SELECT * FROM portfolio_transactions WHERE owner=? ORDER BY trade_date ASC, CASE side WHEN \'buy\' THEN 0 ELSE 1 END ASC, created_at ASC, id ASC').bind(owner).all()).results as any[];
  return rows.map(transactionFromRow);
}

// Cloudflare D1 rejects a statement with more than 100 bound variables ("too
// many SQL variables"), far below SQLite's own default. Keep lookups under it.
const D1_LOOKUP_CHUNK=80;
function placeholders(count: number) { return Array.from({ length: count }, () => '?').join(','); }

async function snapshotMap(symbols: string[]) {
  const snapshots = new Map<string, Snapshot>();
  if (!symbols.length) return snapshots;
  const latestRows = (await db().prepare(`SELECT symbol,payload FROM (
    SELECT symbol,payload,ROW_NUMBER() OVER(PARTITION BY symbol ORDER BY as_of DESC,id DESC) AS row_number
    FROM fundamental_snapshots WHERE symbol IN (${placeholders(symbols.length)})
  ) WHERE row_number=1`).bind(...symbols).all()).results as any[];
  for (const row of latestRows) {
    try { snapshots.set(String(row.symbol), JSON.parse(String(row.payload))); } catch { /* corrupted cache is ignored */ }
  }
  const keys = symbols.flatMap(symbol => [`deep:${secUserAgentCacheVersion()}:${symbol}`, `deep:v21:${symbol}`, `deep:v20:${symbol}`, `deep:v19:${symbol}`, `deep:v18:${symbol}`, `deep:v17:${symbol}`, `deep:v16:${symbol}`, `deep:v15:${symbol}`, `deep:v14:${symbol}`, `deep:v13:${symbol}`, `deep:v12:${symbol}`, `deep:v11:${symbol}`, `deep:v10:${symbol}`, `deep:v9:${symbol}`, `deep:v8:${symbol}`, `deep:v7:${symbol}`, `deep:v6:${symbol}`, `deep:v5:${symbol}`, `deep:v4:${symbol}`]);
  // Every symbol has many historical deep-cache versions, so as few as six
  // holdings exceed D1's per-statement variable limit without chunking.
  const deepRows:any[]=[];
  for(let offset=0;offset<keys.length;offset+=D1_LOOKUP_CHUNK){
    const chunk=keys.slice(offset,offset+D1_LOOKUP_CHUNK);
    deepRows.push(...(await db().prepare(`SELECT key,payload,retrieved_at FROM raw_cache WHERE key IN (${placeholders(chunk.length)})`).bind(...chunk).all()).results as any[]);
  }
  deepRows.sort((left,right)=>String(left.retrieved_at).localeCompare(String(right.retrieved_at)));
  for (const row of deepRows) {
    try {
      const snapshot = JSON.parse(String(row.payload)) as Snapshot;
      if (snapshot?.symbol && symbols.includes(snapshot.symbol)) snapshots.set(snapshot.symbol, snapshot);
    } catch { /* corrupted cache is ignored */ }
  }
  return snapshots;
}

export async function readPortfolioQuotes(symbols: string[], options: { forceRefresh?: boolean } = {}) {
  await ensureSchema();
  const unique = [...new Set(symbols.map(symbol => symbol.toUpperCase()))].slice(0, 80);
  const snapshots = await snapshotMap(unique), now = Date.now();
  const liveQuotes = new Map<string, Company>();
  const staleQuotes = new Map<string, Company>();
  if (unique.length) {
    if(!options.forceRefresh)for(const symbol of unique){
      const cached=portfolioQuoteCache.get(symbol);
      if(cached&&cached.expiresAt>now)liveQuotes.set(symbol,cached.quote);
    }
    // Read legacy persisted quotes for a warm-start fallback. Future quote
    // refreshes stay in memory and do not increase volume usage.
    const keys = unique.map(symbol => `portfolio-quote:v1:${symbol}`);
    const cachedRows = (await db().prepare(`SELECT key,retrieved_at,payload FROM raw_cache WHERE key IN (${placeholders(keys.length)})`).bind(...keys).all()).results as any[];
    for (const row of cachedRows) {
      try {
        const quote = JSON.parse(String(row.payload)) as Company;
        if (!unique.includes(quote?.ticker)||quote.quoteSource !== 'Yahoo bulk quote live'||!Number.isFinite(quote.price)||quote.price! <= 0) continue;
        staleQuotes.set(quote.ticker,quote);
        if(!options.forceRefresh&&!liveQuotes.has(quote.ticker)&&now-Date.parse(String(row.retrieved_at))<=PORTFOLIO_QUOTE_TTL)liveQuotes.set(quote.ticker,quote);
      } catch { /* corrupted cache is ignored */ }
    }
    const missing = unique.filter(symbol => !liveQuotes.has(symbol)).map(companyBySymbol).filter((company): company is Company => !!company);
    if (missing.length) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const refreshed = await Promise.race([
        // A provider error should not hide saved holdings or their last quote.
        yahooBulkQuotes(missing).catch(() => []),
        new Promise<Company[]>(resolve => { timeout = setTimeout(() => resolve([]), 4_000); }),
      ]).finally(() => { if (timeout) clearTimeout(timeout); });
      for (const quote of refreshed) {
        if (quote.quoteSource !== 'Yahoo bulk quote live' || !Number.isFinite(quote.price) || quote.price! <= 0) continue;
        liveQuotes.set(quote.ticker, quote);
        rememberQuote(quote,Date.now());
      }
    }
  }
  const quotes: Record<string, PortfolioQuote> = {};
  for (const symbol of unique) {
    const company = companyBySymbol(symbol);
    const snapshot = snapshots.get(symbol);
    const fallback=staleQuotes.get(symbol);
    const snapshotDate=Date.parse(snapshot?.provenance?.price?.availableAt||snapshot?.asOf||'');
    const fallbackDate=Date.parse(fallback?.quoteAvailableAt||'');
    const live = liveQuotes.get(symbol)||(Number.isFinite(fallbackDate)&&(!Number.isFinite(snapshotDate)||fallbackDate>=snapshotDate)?fallback:undefined);
    const price = live?.price != null && Number.isFinite(live.price) && live.price > 0
      ? live.price
      : snapshot?.price != null && Number.isFinite(snapshot.price) && snapshot.price > 0
      ? snapshot.price
      : company?.price != null && Number.isFinite(company.price) && company.price > 0 ? company.price : null;
    quotes[symbol] = {
      symbol,
      name: snapshot?.name || company?.name || symbol,
      nameAr: snapshot?.nameAr,
      price,
      dailyChange: live?.intradayChange ?? live?.dailyChange ?? snapshot?.dailyChange ?? company?.dailyChange ?? null,
      asOf: live?.quoteAvailableAt || snapshot?.provenance?.price?.availableAt || snapshot?.asOf || company?.quoteAvailableAt || null,
      source: live?.quoteSource || snapshot?.provenance?.price?.source || company?.quoteSource,
      sector: live?.sector || snapshot?.sector || company?.sector,
      industry: live?.industry || snapshot?.industry || company?.industry,
      exchange: snapshot?.exchange || company?.exchange,
      snapshot,
    };
  }
  return quotes;
}

export async function canonicalPortfolioAsset(symbol: string) {
  const normalized = symbol.trim().toUpperCase();
  const company = companyBySymbol(normalized);
  const snapshot = (await snapshotMap([normalized])).get(normalized);
  if (!company && !snapshot) return null;
  return {
    symbol: normalized,
    name: snapshot?.name || company!.name,
    metadata: {
      exchange: snapshot?.exchange || company?.exchange,
      sector: snapshot?.sector || company?.sector,
      industry: snapshot?.industry || company?.industry,
      website: snapshot?.website,
    },
  };
}

export async function readPortfolio(owner: string, options: { forceRefresh?: boolean } = {}) {
  const cached=portfolioCache.get(owner);
  if(!options.forceRefresh&&cached&&cached.expiresAt>Date.now())return cached.value;
  if(cached&&!options.forceRefresh)portfolioCache.delete(owner);
  const transactions = await readPortfolioTransactions(owner);
  const [quotes, rates] = await Promise.all([
    readPortfolioQuotes(transactions.map(transaction => transaction.symbol), options),
    usdIlsRates(transactions.map(transaction => transaction.tradeDate)).catch(() => ({} as Awaited<ReturnType<typeof usdIlsRates>>)),
  ]);
  const calculated = calculatePortfolio(transactions, quotes);
  const compactQuotes = Object.fromEntries(Object.entries(quotes).map(([symbol, quote]) => {
    const compact = { ...quote };
    delete compact.snapshot;
    return [symbol, compact];
  }));
  const value={ transactions: [...transactions].reverse().map(transaction => ({ ...transaction, usdIls: rates[transaction.tradeDate] ?? null })), quotes: compactQuotes, ...calculated, asOf: new Date().toISOString() };
  if(portfolioCache.size>=PORTFOLIO_CACHE_LIMIT)portfolioCache.delete(portfolioCache.keys().next().value!);
  portfolioCache.set(owner,{expiresAt:Date.now()+PORTFOLIO_CACHE_TTL,value});
  return value;
}
