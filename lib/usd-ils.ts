import { db } from './storage';
import { convertInstantToUsd, fetchEcbDailySeries } from './ecb-fx';

/** Shekels per dollar for a trade date. `rateDate` is the publication day used:
 * weekends, holidays and a day not yet published use the rate before them. */
export type UsdIlsRate = { rate: number; rateDate: string; source: string };
type SavedRates = { from: string; checkedAt: number; rates: Record<string, number> };

const BOI_URL = 'https://edge.boi.gov.il/FusionEdgeServer/sdmx/v2/data/dataflow/BOI.STATISTICS/EXR/1.0/RER_USD_ILS';
const BOI_SOURCE = 'Bank of Israel representative rate', ECB_SOURCE = 'European Central Bank reference rates';
const CACHE_KEY = 'fx:usd-ils:boi:v1';
const DAY = 86_400_000;
// Long holiday closures stay inside this window; an older rate is not used.
const MAX_RATE_AGE_DAYS = 12;
const RECHECK_MS = 15 * 60_000, MAX_CSV_CHARS = 3_000_000;
// The portfolio never waits longer than this for a rate.
const LOOKUP_LIMIT_MS = 5_000, RETRY_PAUSE_MS = 5 * 60_000;
let boiRetryAfter = 0, ecbRetryAfter = 0;

const dayBefore = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

export function parseBoiUsdIls(csv: string): Record<string, number> | null {
  if (!csv || csv.length > MAX_CSV_CHARS) return null;
  const [head, ...lines] = csv.replace(/^﻿/, '').trim().split(/\r?\n/), columns = head.split(',');
  const at = (name: string) => columns.indexOf(name);
  const index = { base: at('BASE_CURRENCY'), counter: at('COUNTER_CURRENCY'), type: at('DATA_TYPE'), mult: at('UNIT_MULT'), date: at('TIME_PERIOD'), value: at('OBS_VALUE') };
  if (Object.values(index).some(position => position < 0)) return null;
  const rates: Record<string, number> = {};
  for (const line of lines) {
    const row = line.split(','), rate = Number(row[index.value]), date = row[index.date];
    if (row[index.base] !== 'USD' || row[index.counter] !== 'ILS' || row[index.type] !== 'OF00' || row[index.mult] !== '0' || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) return null;
    // Days without a published rate can carry an empty value.
    if (row[index.value] && Number.isFinite(rate) && rate > 0) rates[date] = rate;
  }
  return rates;
}

export function rateOn(tradeDate: string, rates: Record<string, number>, source: string): UsdIlsRate | null {
  for (let age = 0; age <= MAX_RATE_AGE_DAYS; age++) {
    const rateDate = dayBefore(tradeDate, age);
    if (rates[rateDate]) return { rate: rates[rateDate], rateDate, source };
  }
  return null;
}

async function readSaved(): Promise<SavedRates | null> {
  try {
    const row = await db().prepare('SELECT payload FROM raw_cache WHERE key=?').bind(CACHE_KEY).first() as any;
    const value = row ? JSON.parse(String(row.payload)) : null;
    return value && typeof value.from === 'string' && Number.isFinite(value.checkedAt) && value.rates && typeof value.rates === 'object' ? value : null;
  } catch { return null; }
}

async function fetchBoi(from: string, to: string) {
  const response = await fetch(`${BOI_URL}?startperiod=${from}&endperiod=${to}&format=csv`, { headers: { Accept: 'text/csv', 'User-Agent': 'SmallCapRadar/2.2' }, signal: AbortSignal.timeout(3_500) });
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  const rates = parseBoiUsdIls(await response.text());
  if (!rates) throw Error('unexpected response');
  return rates;
}

/** Historical rates never change, so one saved row serves every portfolio and
 * only the missing days are requested. A provider failure leaves a date out; it
 * never blocks the portfolio or substitutes an invented rate. */
export async function usdIlsRates(tradeDates: string[], now = Date.now()): Promise<Record<string, UsdIlsRate>> {
  const dates = [...new Set(tradeDates)].sort(), result: Record<string, UsdIlsRate> = {};
  if (!dates.length) return result;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, LOOKUP_LIMIT_MS); });
  // `result` only ever holds finished rates, so a timeout keeps those already found.
  try { await Promise.race([collectRates(dates, result, now), limit]); } finally { clearTimeout(timer); }
  return { ...result };
}

async function collectRates(dates: string[], result: Record<string, UsdIlsRate>, now: number) {
  const today = new Date(now).toISOString().slice(0, 10), from = dayBefore(dates[0], MAX_RATE_AGE_DAYS);
  let saved = await readSaved();
  const last = Object.keys(saved?.rates ?? {}).sort().at(-1) ?? '';
  const missingStart = !saved || saved.from > from;
  // A date is settled once a rate on or after it is known.
  const unsettled = dates.at(-1)! > last && now - (saved?.checkedAt ?? 0) > RECHECK_MS;
  if ((missingStart || unsettled) && now >= boiRetryAfter) {
    try {
      const start = missingStart ? from : dayBefore(last || from, 1), rates = { ...saved?.rates, ...await fetchBoi(start, today) };
      saved = { from: missingStart ? from : saved!.from, checkedAt: now, rates };
      await db().prepare('INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(CACHE_KEY, BOI_SOURCE, new Date(now).toISOString(), JSON.stringify(saved)).run();
    } catch (error) {
      boiRetryAfter = now + RETRY_PAUSE_MS;
      console.error('[portfolio] Bank of Israel rate request failed', error instanceof Error ? error.message.slice(0, 160) : 'unknown');
    }
  }
  for (const date of dates) { const rate = rateOn(date, saved?.rates ?? {}, BOI_SOURCE); if (rate) result[date] = rate; }
  const missing = dates.filter(date => !result[date]);
  if (missing.length && now >= ecbRetryAfter) {
    // Set before waiting, so a slow or failing source delays one request at most.
    ecbRetryAfter = now + RETRY_PAUSE_MS;
    const start = dayBefore(missing[0], MAX_RATE_AGE_DAYS), series = await fetchEcbDailySeries('ILS', start, missing.at(-1)!).catch(() => null);
    if (series) ecbRetryAfter = 0;
    for (const date of series ? missing : []) {
      const conversion = convertInstantToUsd(1, 'ILS', date, series!);
      if (conversion) result[date] = { rate: Math.round(1e4 / conversion.rate) / 1e4, rateDate: conversion.ratePeriodEnd, source: ECB_SOURCE };
    }
  }
}
