// Datos de mercado históricos (velas, dividendos y splits) e histórico diario de patrimonio.
// Funciones puras: las usan la app y la tarea diaria del servidor (scripts/daily-update.ts),
// así que ambas llegan exactamente al mismo resultado con los mismos datos de mercado.

import type { EquityPoint, GameSaveData, PendingOrder, TradeRecord } from '../types/market';
import { baseCurrency, fxSymbolFor, getFxRate } from './portfolio';

/** Vela: t = inicio (ms). Precios tal y como cotizaron ese día (sin ajustar por splits). */
export interface Bar {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** undefined si la fuente no da volumen */
  volume?: number;
}

/** Acciones nuevas por cada antigua (10 = split 10 a 1), con efecto desde `t` (apertura de la sesión) */
export interface SplitEvent {
  t: number;
  ratio: number;
}

/** Dividendo por acción en la divisa nativa; lo cobra quien tenía la acción antes de `t` */
export interface DividendEvent {
  t: number;
  amount: number;
}

export interface CorporateEvents {
  splits: SplitEvent[];
  dividends: DividendEvent[];
}

export type BarsBySymbol = Record<string, Bar[]>;
export type EventsBySymbol = Record<string, CorporateEvents>;

export interface MarketHistory {
  /** Velas diarias (t = apertura de la sesión) */
  daily: BarsBySymbol;
  /** Velas intradía de los símbolos con órdenes que las necesitan */
  intraday: BarsBySymbol;
  events: EventsBySymbol;
}

export const emptyMarketHistory = (): MarketHistory => ({ daily: {}, intraday: {}, events: {} });

export const DAY_MS = 24 * 60 * 60 * 1000;
const round2 = (v: number) => Math.round(v * 100) / 100;
const num = (v: unknown): v is number => typeof v === 'number' && isFinite(v);

export const startOfUtcDay = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;

const RANGES: [days: number, range: string][] = [
  [5, '5d'],
  [30, '1mo'],
  [90, '3mo'],
  [180, '6mo'],
  [365, '1y'],
  [730, '2y'],
  [1825, '5y'],
];

/** Rango de Yahoo que cubre desde `sinceMs` hasta hoy (velas diarias). */
export function yahooRangeSince(sinceMs: number, now: number = Date.now()): string {
  const days = (now - sinceMs) / DAY_MS + 3;
  return RANGES.find(([max]) => days <= max)?.[1] ?? '10y';
}

/** Velas intradía más finas que cubren desde `sinceMs` (Yahoo sólo guarda las de 5 min un mes). */
export function intradayParamsSince(sinceMs: number, now: number = Date.now()): { range: string; interval: string } {
  const days = (now - sinceMs) / DAY_MS;
  if (days <= 3) return { range: '5d', interval: '5m' };
  if (days <= 26) return { range: '1mo', interval: '5m' };
  return { range: yahooRangeSince(sinceMs, now) === '3mo' ? '3mo' : days <= 175 ? '6mo' : days <= 360 ? '1y' : '2y', interval: '60m' };
}

/** Producto de los splits posteriores a `t`. Yahoo divide los precios antiguos por este factor. */
export function splitFactorAfter(splits: SplitEvent[], t: number): number {
  return splits.reduce((acc, s) => (s.t > t ? acc * s.ratio : acc), 1);
}

function parseBars(result: any): Bar[] {
  const ts: number[] = result?.timestamp || [];
  const q = result?.indicators?.quote?.[0] || {};
  const bars: Bar[] = [];
  for (let i = 0; i < ts.length; i++) {
    const close = q.close?.[i];
    if (!num(close) || close <= 0) continue;
    const open = num(q.open?.[i]) && q.open[i] > 0 ? q.open[i] : close;
    const high = num(q.high?.[i]) ? q.high[i] : Math.max(open, close);
    const low = num(q.low?.[i]) && q.low[i] > 0 ? q.low[i] : Math.min(open, close);
    bars.push({ t: ts[i] * 1000, open, high, low, close, volume: num(q.volume?.[i]) ? q.volume[i] : undefined });
  }
  return bars.sort((a, b) => a.t - b.t);
}

const scaleBar = (b: Bar, f: number): Bar =>
  f === 1 ? b : { ...b, open: b.open * f, high: b.high * f, low: b.low * f, close: b.close * f };

/** Convierte /v8/finance/chart (interval=1d) en velas diarias y eventos, en precios reales de cada día. */
export function parseDailyChart(chartJson: any): { bars: Bar[]; events: CorporateEvents } {
  const result = chartJson?.chart?.result?.[0];
  const splits: SplitEvent[] = Object.values(result?.events?.splits || {})
    .map((s: any) => ({ t: s.date * 1000, ratio: s.numerator / s.denominator }))
    .filter((s) => num(s.t) && num(s.ratio) && s.ratio > 0 && s.ratio !== 1)
    .sort((a, b) => a.t - b.t);
  const dividends: DividendEvent[] = Object.values(result?.events?.dividends || {})
    .map((d: any) => ({ t: d.date * 1000, amount: d.amount }))
    .filter((d) => num(d.t) && num(d.amount) && d.amount > 0)
    .map((d) => ({ ...d, amount: d.amount * splitFactorAfter(splits, d.t) }))
    .sort((a, b) => a.t - b.t);
  const bars = parseBars(result).map((b) => scaleBar(b, splitFactorAfter(splits, b.t)));
  return { bars, events: { splits, dividends } };
}

/**
 * Convierte velas intradía a precios reales. Yahoo no siempre ajusta las intradía por splits,
 * así que se elige la escala que encaja con el cierre real de ese día.
 */
export function parseIntradayChart(chartJson: any, daily: Bar[] = [], splits: SplitEvent[] = []): Bar[] {
  return parseBars(chartJson?.chart?.result?.[0]).map((b) => {
    const factor = splitFactorAfter(splits, b.t);
    if (factor === 1) return b;
    const day = daily.find((d) => startOfUtcDay(d.t) === startOfUtcDay(b.t));
    if (!day) return scaleBar(b, factor);
    const err = (f: number) => Math.abs(Math.log((b.close * f) / day.close));
    return err(factor) <= err(1) ? scaleBar(b, factor) : b;
  });
}

export function barAtOrBefore(bars: Bar[] | undefined, t: number): Bar | undefined {
  if (!bars) return undefined;
  let found: Bar | undefined;
  for (const b of bars) {
    if (b.t > t) break;
    found = b;
  }
  return found;
}

/** USD por unidad de `currency` en el instante t, según las velas de tipo de cambio. */
export function fxAt(currency: string, t: number, bars: BarsBySymbol): number | undefined {
  const fxSymbol = fxSymbolFor(currency);
  if (!fxSymbol) return getFxRate(currency, {});
  const bar = barAtOrBefore(bars[fxSymbol], t) ?? bars[fxSymbol]?.[0];
  if (!bar) return undefined;
  return getFxRate(currency, { [baseCurrency(currency)]: bar.close });
}

/** Símbolos (y tipos de cambio) necesarios para el histórico y las órdenes de una partida. */
export function symbolsNeeded(game: Pick<GameSaveData, 'tradeHistory' | 'positions' | 'pendingOrders'>): string[] {
  const set = new Set<string>();
  const add = (symbol: string, currency?: string) => {
    set.add(symbol);
    const fx = fxSymbolFor(currency || 'USD');
    if (fx) set.add(fx);
  };
  game.tradeHistory.forEach((t) => add(t.symbol, t.currency));
  game.positions.forEach((p) => add(p.symbol, p.currency));
  game.pendingOrders.forEach((o) => add(o.symbol, o.currency));
  return Array.from(set);
}

/**
 * Recalcula el patrimonio al final de cada día (UTC) desde `start` hasta `now`,
 * reproduciendo las operaciones y valorando con los cierres reales de cada día.
 * Los splits salen de los datos de mercado; los dividendos, de las operaciones ya cobradas.
 * El último punto es el valor en `now`.
 */
export function reconstructDailyHistory(params: {
  start: number;
  initialCash: number;
  trades: TradeRecord[];
  market: Pick<MarketHistory, 'daily' | 'events'>;
  now?: number;
}): EquityPoint[] {
  const now = params.now ?? Date.now();
  const { daily, events } = params.market;
  const trades = params.trades
    .filter((t) => t && t.action !== 'SPLIT' && isFinite(t.timestamp) && isFinite(t.shares) && isFinite(t.investedAmount))
    .sort((a, b) => a.timestamp - b.timestamp);

  type Holding = { symbol: string; type: string; shares: number; invested: number; currency: string; splitsThrough: number };
  let cash = params.initialCash;
  const holdings = new Map<string, Holding>();
  let ti = 0;
  const points: EquityPoint[] = [];

  /** Aplica a la posición los splits ocurridos hasta `t` */
  const catchUpSplits = (h: Holding, t: number) => {
    for (const s of events[h.symbol]?.splits ?? []) {
      if (s.t > h.splitsThrough && s.t <= t) h.shares *= s.ratio;
    }
    h.splitsThrough = Math.max(h.splitsThrough, t);
  };

  for (let day = startOfUtcDay(params.start); day <= now; day += DAY_MS) {
    const end = Math.min(day + DAY_MS - 1, now);

    while (ti < trades.length && trades[ti].timestamp <= end) {
      const t = trades[ti++];
      if (t.action === 'DIVIDEND') {
        cash += t.realizedPnL || 0;
        continue;
      }
      const key = `${t.symbol}|${t.type}`;
      const h = holdings.get(key) ?? {
        symbol: t.symbol,
        type: t.type,
        shares: 0,
        invested: 0,
        currency: t.currency || 'USD',
        splitsThrough: t.timestamp,
      };
      catchUpSplits(h, t.timestamp);
      if (t.action === 'OPEN_LONG' || t.action === 'OPEN_SHORT') {
        cash -= t.investedAmount;
        h.shares += t.shares;
        h.invested += t.investedAmount;
      } else {
        cash += t.investedAmount + (t.realizedPnL || 0);
        h.shares = Math.max(0, h.shares - t.shares);
        h.invested = Math.max(0, h.invested - t.investedAmount);
      }
      holdings.set(key, h);
    }

    let value = cash;
    for (const h of holdings.values()) {
      if (h.shares <= 1e-12) continue;
      catchUpSplits(h, end);
      const bar = barAtOrBefore(daily[h.symbol], end);
      const fx = fxAt(h.currency, end, daily);
      if (!bar || fx === undefined) {
        value += h.invested; // sin datos de mercado: a precio de coste
        continue;
      }
      const notional = h.shares * bar.close * fx;
      value += h.type === 'LONG' ? notional : Math.max(0, 2 * h.invested - notional);
    }
    points.push({ t: end, v: round2(value) });
  }
  return points;
}

export function sanitizePendingOrder(raw: any): PendingOrder | null {
  if (!raw || typeof raw !== 'object' || !raw.id || !raw.symbol) return null;
  if (raw.kind !== 'OPEN' && raw.kind !== 'CLOSE') return null;
  if (raw.type !== 'LONG' && raw.type !== 'SHORT') return null;
  if (!isFinite(raw.createdAt)) return null;
  if (raw.kind === 'OPEN' && !(raw.amount > 0)) return null;
  if (raw.kind === 'CLOSE' && (!raw.positionId || !(raw.fraction > 0))) return null;
  const isTrigger = raw.execution === 'TRIGGER';
  if (isTrigger && (!(raw.trigger?.price > 0) || !['BELOW', 'ABOVE'].includes(raw.trigger.dir))) return null;

  const order: PendingOrder = {
    id: String(raw.id),
    kind: raw.kind,
    symbol: String(raw.symbol),
    name: String(raw.name || raw.symbol),
    type: raw.type,
    currency: typeof raw.currency === 'string' ? raw.currency : 'USD',
    createdAt: raw.createdAt,
  };
  if (raw.kind === 'OPEN') order.amount = raw.amount;
  else {
    order.positionId = String(raw.positionId);
    order.fraction = Math.min(1, raw.fraction);
  }
  if (raw.execution === 'FIRST_TRADE') order.execution = 'FIRST_TRADE';
  if (isTrigger) {
    order.execution = 'TRIGGER';
    order.trigger = { price: raw.trigger.price, dir: raw.trigger.dir, label: raw.trigger.label || 'LIMIT' };
    if (isFinite(raw.adjustedThrough)) order.adjustedThrough = raw.adjustedThrough;
  }
  return order;
}

/** Une el histórico diario con los puntos intradía (sin duplicar) y ordena. */
export function mergeHistories(daily: EquityPoint[], intraday: EquityPoint[]): EquityPoint[] {
  const map = new Map<number, number>();
  daily.forEach((p) => map.set(p.t, p.v));
  intraday.forEach((p) => map.set(p.t, p.v));
  return Array.from(map, ([t, v]) => ({ t, v })).sort((a, b) => a.t - b.t);
}
