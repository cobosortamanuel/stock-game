import { StockQuote, ChartPoint, TimeRange, SearchResult } from '../types/market';
import { MARKET_CATEGORIES, POPULAR_SYMBOLS } from '../data/catalog';
import {
  Bar,
  CorporateEvents,
  emptyMarketHistory,
  intradayParamsSince,
  MarketHistory,
  parseDailyChart,
  parseIntradayChart,
  yahooRangeSince,
} from '../lib/history';

export { executionMode, getMarketStatus, isAlwaysOpen } from '../lib/marketStatus';
export type { ExecutionMode, MarketStatus } from '../lib/marketStatus';

export { MARKET_CATEGORIES, POPULAR_SYMBOLS };

const CATEGORY_BY_SYMBOL = new Map(POPULAR_SYMBOLS.map((s) => [s.symbol, s.category]));

/** Categoría de la app para un resultado de búsqueda de Yahoo. */
export function mapYahooToCategory(item: { sector?: string; industry?: string; type?: string; symbol?: string; category?: string }): string {
  if (item.category && item.category !== 'OTHER') return item.category;
  const symbol = (item.symbol || '').toUpperCase();
  const known = CATEGORY_BY_SYMBOL.get(symbol);
  if (known) return known;

  const industry = (item.industry || '').toLowerCase();
  const sector = (item.sector || '').toLowerCase();
  const type = (item.type || '').toLowerCase();
  const has = (text: string, ...words: string[]) => words.some((w) => text.includes(w));

  if (type === 'cryptocurrency' || /-(USD|EUR|USDT)$/.test(symbol)) return 'CRYPTO';
  if (type === 'etf' || type === 'index' || symbol.startsWith('^')) return 'INDICES';
  if (has(industry, 'gaming', 'multimedia')) return 'GAMING';
  if (has(industry, 'auto', 'vehicle')) return 'AUTO';
  if (has(industry, 'entertainment', 'broadcasting', 'streaming', 'telecom', 'publishing') || has(sector, 'communication')) return 'MEDIA';
  if (has(sector, 'financial') || has(industry, 'bank', 'credit', 'insurance')) return 'BANKING';
  if (has(sector, 'health') || has(industry, 'biotech', 'drug', 'pharma', 'medical')) return 'HEALTH';
  if (has(sector, 'energy', 'utilities', 'basic materials') || has(industry, 'oil', 'gas', 'uranium')) return 'ENERGY';
  if (has(sector, 'industrial') || has(industry, 'defense', 'aerospace', 'airline')) return 'INDUSTRY';
  if (has(sector, 'consumer') || has(industry, 'retail', 'apparel', 'beverage', 'restaurant')) return 'CONSUMER';
  if (has(sector, 'technology') || has(industry, 'semiconductor', 'software', 'electronics')) return 'TECH';
  return 'OTHER';
}

// =====================================================================
// Acceso a la API de mercado
// =====================================================================

const SUPABASE_FUNCTION_URL = 'https://vvxfewktdsltzsxfumio.supabase.co/functions/v1/market';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_RXWhW8Lu_vIehqKQJAPsQw_GkvczmaZ';

interface Endpoint {
  url: string;
  headers: Record<string, string>;
}

/**
 * Producción (GitHub Pages): función "market" de Supabase.
 * Desarrollo (npm run dev): /api/market del servidor de Vite, que ejecuta el mismo código en local.
 * VITE_MARKET_API_URL permite apuntar a otro proxy si algún día hiciera falta.
 */
function getEndpoints(): Endpoint[] {
  const env = (import.meta as any).env || {};
  const supabase: Endpoint = {
    url: SUPABASE_FUNCTION_URL,
    headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${SUPABASE_PUBLISHABLE_KEY}` },
  };
  if (env.VITE_MARKET_API_URL) return [{ url: env.VITE_MARKET_API_URL, headers: {} }, supabase];
  if (env.DEV) return [{ url: new URL('api/market', document.baseURI).toString(), headers: {} }, supabase];
  return [supabase];
}

let preferredEndpoint = 0;

/** Llama a la API de mercado probando los endpoints en orden. Devuelve el JSON o null. */
async function marketRequest(
  params: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
  /** Saltarse la caché del navegador (precio para operar) */
  noStore: boolean = false
): Promise<any | null> {
  const endpoints = getEndpoints();
  for (let i = preferredEndpoint; i < endpoints.length; i++) {
    const ep = endpoints[i];
    const url = new URL(ep.url);
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const anyFn = (AbortSignal as any).any;
      const combined: AbortSignal = signal && anyFn ? anyFn([signal, timeout]) : signal || timeout;
      const res = await fetch(url.toString(), { headers: ep.headers, signal: combined, cache: noStore ? 'no-store' : 'default' });
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        // Este endpoint no existe aquí (p. ej. GitHub Pages devuelve HTML): usar el siguiente a partir de ahora
        if (i === preferredEndpoint && i < endpoints.length - 1) preferredEndpoint = i + 1;
        continue;
      }
      // Fallo del servidor: probar el siguiente endpoint. Error 4xx: la petición no tiene datos.
      if (res.status >= 500) continue;
      if (!res.ok) return null;
      return await res.json();
    } catch (err) {
      if (signal?.aborted) throw err;
      // Timeout o error de red: probar el siguiente endpoint
    }
  }
  return null;
}

// =====================================================================
// Conversión de datos de Yahoo
// =====================================================================

const pricePrecision = (price: number) => (Math.abs(price) < 0.01 ? 6 : Math.abs(price) < 1 ? 4 : 2);
const round = (value: number, digits: number) => Number(value.toFixed(digits));

function quoteFromMeta(meta: any, isDailyRange: boolean): StockQuote | null {
  const price: number | undefined = meta?.regularMarketPrice ?? meta?.previousClose;
  if (!price || !meta?.symbol) return null;

  // Cierre anterior real (chartPreviousClose sólo es el cierre de ayer si el rango es de 1 día)
  let prevClose: number | undefined = meta.previousClose;
  if (prevClose === undefined && isDailyRange) prevClose = meta.chartPreviousClose;
  if (prevClose === undefined && typeof meta.regularMarketChangePercent === 'number') {
    prevClose = price / (1 + meta.regularMarketChangePercent / 100);
  }
  if (prevClose === undefined) prevClose = price;

  // Los tipos de cambio necesitan más decimales (1.1143 no puede quedarse en 1.11)
  const precision = meta.instrumentType === 'CURRENCY' ? 6 : pricePrecision(price);
  const change = price - prevClose;
  const changePercent = prevClose ? (change / prevClose) * 100 : 0;
  const regular = meta.currentTradingPeriod?.regular;

  return {
    symbol: meta.symbol,
    name: meta.longName || meta.shortName || meta.symbol,
    price: round(price, precision),
    change: round(change, precision),
    changePercent: round(changePercent, 2),
    open: meta.regularMarketOpen ?? price,
    high: meta.regularMarketDayHigh ?? price,
    low: meta.regularMarketDayLow ?? price,
    prevClose: round(prevClose, precision),
    volume: meta.regularMarketVolume ? Number(meta.regularMarketVolume).toLocaleString('es-ES') : 'N/A',
    volumeRaw: typeof meta.regularMarketVolume === 'number' ? meta.regularMarketVolume : undefined,
    marketCap: meta.marketCap ? formatCurrency(meta.marketCap, meta.currency || 'USD', true) : 'N/A',
    week52High: meta.fiftyTwoWeekHigh,
    week52Low: meta.fiftyTwoWeekLow,
    currency: meta.currency || 'USD',
    exchange: meta.fullExchangeName || meta.exchangeName || '',
    instrumentType: meta.instrumentType,
    marketTime: meta.regularMarketTime ? meta.regularMarketTime * 1000 : undefined,
    sessionStart: regular?.start ? regular.start * 1000 : undefined,
    sessionEnd: regular?.end ? regular.end * 1000 : undefined,
    fetchedAt: Date.now(),
  };
}

function getTimeRangeParams(range: TimeRange, symbol: string): { range: string; interval: string } {
  const isCrypto = /-(USD|EUR|USDT)$/.test(symbol);
  switch (range) {
    case '1H':
      return { range: '1d', interval: '2m' };
    case '1D':
      return { range: isCrypto ? '2d' : '1d', interval: '5m' };
    case '1W':
      return { range: '5d', interval: '15m' };
    case '1M':
      return { range: '1mo', interval: '60m' };
    case '1Y':
      return { range: '1y', interval: '1d' };
    case '5Y':
      return { range: '5y', interval: '1wk' };
    case 'ALL':
      return { range: 'max', interval: '1mo' };
    default:
      return { range: '1d', interval: '5m' };
  }
}

const stockDataCache = new Map<string, { data: { quote: StockQuote; chart: ChartPoint[] }; timestamp: number }>();
const CACHE_TTL_MS = 60_000;

/** Cotización + gráfica de un símbolo (datos reales; null si no hay datos). La gráfica viene vacía si aún no ha cotizado. */
export async function fetchStockData(
  symbol: string,
  range: TimeRange = '1D',
  signal?: AbortSignal,
  forceRefresh: boolean = false
): Promise<{ quote: StockQuote; chart: ChartPoint[] } | null> {
  const cleanSymbol = symbol.trim().toUpperCase();
  const cacheKey = `${cleanSymbol}_${range}`;

  if (!forceRefresh) {
    const cached = stockDataCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) return cached.data;
  }

  const params = getTimeRangeParams(range, cleanSymbol);
  const data = await marketRequest({ symbol: cleanSymbol, range: params.range, interval: params.interval }, 8000, signal);
  const result = data?.chart?.result?.[0];
  if (!result?.meta || String(result.meta.symbol || '').toUpperCase() !== cleanSymbol) return null;

  const quote = quoteFromMeta(result.meta, params.range === '1d' || params.range === '2d');
  if (!quote) return null;

  const timestamps: number[] = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const closes: (number | null)[] = q.close || [];
  const precision = quote.instrumentType === 'CURRENCY' ? 6 : pricePrecision(quote.price);

  let chart: ChartPoint[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const close = closes[i];
    if (close === null || close === undefined || isNaN(close)) continue;
    const ts = timestamps[i] * 1000;
    const date = new Date(ts);
    const dateStr =
      range === '1H' || range === '1D'
        ? date.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })
        : range === '1W' || range === '1M'
        ? date.toLocaleDateString('es-ES', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : date.toLocaleDateString('es-ES', { month: 'short', day: 'numeric', year: range === '1Y' ? undefined : '2-digit' });
    chart.push({
      timestamp: ts,
      dateStr,
      price: round(close, precision),
      open: q.open?.[i] ?? undefined,
      high: q.high?.[i] ?? undefined,
      low: q.low?.[i] ?? undefined,
      close: round(close, precision),
      volume: q.volume?.[i] || 0,
    });
  }

  if (range === '1H') {
    const end = chart.length > 0 ? chart[chart.length - 1].timestamp : Date.now();
    chart = chart.filter((p) => p.timestamp >= end - 60 * 60 * 1000);
  }
  if (range === '1D' && chart.length > 288) chart = chart.slice(-288);

  const payload = { quote, chart };
  stockDataCache.set(cacheKey, { data: payload, timestamp: Date.now() });
  return payload;
}

/** Cotizaciones de varios símbolos en una sola petición (la API los divide en lotes). */
export async function fetchBatchQuotes(symbols: string[], noStore: boolean = false): Promise<Record<string, StockQuote>> {
  const quotes: Record<string, StockQuote> = {};
  const unique = Array.from(new Set(symbols.filter(Boolean)));
  if (unique.length === 0) return quotes;

  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += 100) chunks.push(unique.slice(i, i + 100));

  await Promise.all(
    chunks.map(async (chunk) => {
      try {
        const data = await marketRequest({ symbols: chunk.join(',') }, 8000, undefined, noStore);
        const results: any[] = data?.spark?.result || [];
        results.forEach((r) => {
          const quote = quoteFromMeta(r?.response?.[0]?.meta, true);
          if (quote) quotes[quote.symbol] = quote;
        });
      } catch {
        // sin datos para este lote
      }
    })
  );

  return quotes;
}

/** Búsqueda de símbolos: catálogo local + búsqueda global de Yahoo. */
export async function searchSymbols(query: string, signal?: AbortSignal): Promise<SearchResult[]> {
  const cleanQ = query.trim();
  if (!cleanQ) return [];

  const lowerQ = cleanQ.toLowerCase();
  const resultMap = new Map<string, SearchResult>();
  POPULAR_SYMBOLS.filter(
    (s) => s.symbol.toLowerCase().includes(lowerQ) || s.name.toLowerCase().includes(lowerQ) || s.sector.toLowerCase().includes(lowerQ)
  ).forEach((s) =>
    resultMap.set(s.symbol, {
      symbol: s.symbol,
      name: s.name,
      exchange: s.category === 'CRYPTO' ? 'Cripto' : '',
      type: s.category === 'CRYPTO' ? 'CRYPTOCURRENCY' : 'EQUITY',
      sector: s.sector,
    })
  );

  const data = await marketRequest({ q: cleanQ }, 5000, signal);
  const remote: any[] = Array.isArray(data?.quotes) ? data.quotes : [];
  remote
    .filter((q) => q.symbol && (q.shortname || q.longname) && q.quoteType !== 'OPTION' && q.quoteType !== 'FUTURE')
    .forEach((q) => {
      if (resultMap.has(q.symbol)) return;
      resultMap.set(q.symbol, {
        symbol: q.symbol,
        name: q.longname || q.shortname || q.symbol,
        exchange: q.exchDisp || q.exchange || '',
        type: q.quoteType || 'EQUITY',
        sector: q.sectorDisp || q.sector || (q.quoteType === 'CRYPTOCURRENCY' ? 'Cripto' : q.quoteType === 'ETF' ? 'ETF' : undefined),
        industry: q.industryDisp || q.industry,
      });
    });

  return Array.from(resultMap.values());
}

const RANGE_ORDER = ['5d', '1mo', '3mo', '6mo', '1y', '2y', '5y', '10y'];
const dailyCache = new Map<string, { bars: Bar[]; events: CorporateEvents; range: string; at: number }>();

/**
 * Velas, dividendos y splits reales para poner al día una partida.
 * `daily` / `intraday`: símbolo -> desde cuándo hacen falta. Lo que no se pueda descargar no aparece.
 */
export async function fetchMarketHistory(
  daily: Map<string, number>,
  intraday: Map<string, number> = new Map(),
  maxAgeMs: number = 4 * 60 * 1000
): Promise<MarketHistory> {
  const m = emptyMarketHistory();
  await Promise.all(
    Array.from(daily, async ([symbol, since]) => {
      const range = yahooRangeSince(since);
      let entry = dailyCache.get(symbol);
      if (!entry || Date.now() - entry.at > maxAgeMs || RANGE_ORDER.indexOf(entry.range) < RANGE_ORDER.indexOf(range)) {
        const data = await marketRequest({ symbol, range, interval: '1d' }, 10000).catch(() => null);
        const { bars, events } = parseDailyChart(data);
        if (bars.length === 0) return;
        entry = { bars, events, range, at: Date.now() };
        dailyCache.set(symbol, entry);
      }
      m.daily[symbol] = entry.bars;
      m.events[symbol] = entry.events;
    })
  );
  await Promise.all(
    Array.from(intraday, async ([symbol, since]) => {
      const data = await marketRequest({ symbol, ...intradayParamsSince(since) }, 10000).catch(() => null);
      if (data?.chart?.result?.[0]) m.intraday[symbol] = parseIntradayChart(data, m.daily[symbol], m.events[symbol]?.splits);
    })
  );
  return m;
}

/** Lista real de Yahoo (más negociadas, suben, bajan, cripto...). */
export async function fetchScreener(
  id: string,
  start: number = 0,
  count: number = 50
): Promise<{ total: number; quotes: StockQuote[] } | null> {
  const data = await marketRequest({ screener: id, start: String(start), count: String(count) }, 8000);
  if (!data || !Array.isArray(data.quotes)) return null;
  const now = Date.now();
  const quotes: StockQuote[] = [];
  data.quotes.forEach((q: any) => {
    const price = q.regularMarketPrice;
    if (!q.symbol || !(price > 0)) return;
    const prevClose = q.regularMarketPreviousClose ?? price - (q.regularMarketChange ?? 0);
    const precision = q.quoteType === 'CURRENCY' ? 6 : pricePrecision(price);
    const change = price - prevClose;
    quotes.push({
      symbol: q.symbol,
      name: q.longName || q.shortName || q.symbol,
      price: round(price, precision),
      change: round(change, precision),
      changePercent: round(prevClose ? (change / prevClose) * 100 : 0, 2),
      open: q.regularMarketOpen ?? price,
      high: q.regularMarketDayHigh ?? price,
      low: q.regularMarketDayLow ?? price,
      prevClose: round(prevClose, precision),
      volume: q.regularMarketVolume ? Number(q.regularMarketVolume).toLocaleString('es-ES') : 'N/A',
      volumeRaw: typeof q.regularMarketVolume === 'number' ? q.regularMarketVolume : undefined,
      marketCap: q.marketCap ? formatCurrency(q.marketCap, q.currency || 'USD', true) : 'N/A',
      week52High: q.fiftyTwoWeekHigh,
      week52Low: q.fiftyTwoWeekLow,
      currency: q.currency || 'USD',
      exchange: q.fullExchangeName || q.exchange || '',
      instrumentType: q.quoteType,
      marketTime: q.regularMarketTime ? q.regularMarketTime * 1000 : undefined,
      marketState: q.marketState,
      fetchedAt: now,
    });
  });
  return { total: Number(data.total) || quotes.length, quotes };
}

// =====================================================================
// Formato
// =====================================================================

const SUBUNIT_CURRENCIES: Record<string, string> = { GBp: 'GBX', GBX: 'GBX', ZAc: 'ZAc', ILA: 'ILA' };

/** Con `currency` da un precio (más decimales si es muy pequeño); sin ella, dinero de la partida en USD con céntimos. */
export const formatCurrency = (
  value: number,
  priceCurrency?: string,
  compact: boolean = false,
  noDecimals: boolean = false
): string => {
  const v = value === undefined || value === null || isNaN(value) ? 0 : value;
  const currency = priceCurrency ?? 'USD';

  if (SUBUNIT_CURRENCIES[currency]) {
    const digits = noDecimals ? 0 : 2;
    return `${v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${SUBUNIT_CURRENCIES[currency]}`;
  }

  const abs = Math.abs(v);
  try {
    if (compact && abs >= 100_000) {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency,
        notation: 'compact',
        maximumFractionDigits: 2,
      }).format(v);
    }
    const maxDigits = noDecimals ? 0 : priceCurrency === undefined ? 2 : abs > 0 && abs < 0.01 ? 6 : abs > 0 && abs < 1 ? 4 : 2;
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: noDecimals ? 0 : 2,
      maximumFractionDigits: maxDigits,
    }).format(v);
  } catch {
    return `${v.toFixed(noDecimals ? 0 : 2)} ${currency}`;
  }
};

export const formatPercent = (value: number, includeSign: boolean = true): string => {
  if (value === undefined || value === null || isNaN(value)) return '0.00%';
  const sign = includeSign && value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
};

export function formatTimeAgo(ts: number, now: number = Date.now()): string {
  const diff = Math.max(0, now - ts);
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'ahora mismo';
  if (min < 60) return `hace ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `hace ${h} h`;
  return `hace ${Math.floor(h / 24)} d`;
}

export const RANGE_LABELS: Record<TimeRange, string> = {
  '1H': '1H',
  '1D': '1D',
  '1W': '1S',
  '1M': '1M',
  '1Y': '1A',
  '5Y': '5A',
  ALL: 'Todo',
};
