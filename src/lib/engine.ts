// Motor del juego: aplica operaciones y todo lo que ocurre "solo" (órdenes pendientes, dividendos,
// splits y cierre de cortos arruinados) siempre con precios reales.
//
// Funciones puras y deterministas: la app y la tarea diaria llegan al mismo resultado, y repetirlas
// no duplica nada (cada evento tiene un id fijo). Si se cambian las reglas, hay que revisar también
// la validación del servidor (sg_save_game en supabase/migrations).

import type { GameSaveData, PendingOrder, Position, PositionType, TradeReason, TradeRecord } from '../types/market';
import { Bar, barAtOrBefore, DAY_MS, fxAt, MarketHistory, startOfUtcDay } from './history';
import { hasNoVolume } from './marketStatus';

const round2 = (v: number) => Math.round(v * 100) / 100;
const MAX_STEPS = 5000;

/** USD reservados en órdenes de compra pendientes */
export const reservedCash = (g: Pick<GameSaveData, 'pendingOrders'>): number =>
  g.pendingOrders.reduce((acc, o) => acc + (o.kind === 'OPEN' ? o.amount || 0 : 0), 0);

/** Precio (divisa nativa) al que un corto ha perdido todo lo invertido */
export const liquidationPrice = (p: Pick<Position, 'investedAmount' | 'shares'>, fx: number): number =>
  (2 * p.investedAmount) / (p.shares * fx);

const sortTrades = (trades: TradeRecord[]) => [...trades].sort((a, b) => b.timestamp - a.timestamp);

// ---------------------------------------------------------------------
// Operaciones básicas
// ---------------------------------------------------------------------

export interface OpenParams {
  /** Identificador común de la posición y la operación */
  uid: string;
  symbol: string;
  name: string;
  type: PositionType;
  currency: string;
  amount: number;
  price: number;
  fx: number;
  t: number;
  reason?: TradeReason;
}

function addPosition(g: GameSaveData, p: OpenParams): GameSaveData {
  const shares = p.amount / (p.price * p.fx);
  const position: Position = {
    id: `pos_${p.uid}`,
    symbol: p.symbol,
    name: p.name,
    type: p.type,
    shares,
    entryPrice: p.price,
    investedAmount: p.amount,
    openedAt: p.t,
    currency: p.currency,
    entryFx: p.fx,
  };
  const trade: TradeRecord = {
    id: `trade_${p.uid}`,
    symbol: p.symbol,
    name: p.name,
    type: p.type,
    action: p.type === 'LONG' ? 'OPEN_LONG' : 'OPEN_SHORT',
    shares,
    entryPrice: p.price,
    investedAmount: p.amount,
    timestamp: p.t,
    currency: p.currency,
    positionId: position.id,
    fx: p.fx,
    ...(p.reason ? { reason: p.reason } : {}),
  };
  return { ...g, positions: [position, ...g.positions], tradeHistory: sortTrades([trade, ...g.tradeHistory]) };
}

/** Abre una posición al precio indicado. null si no hay saldo suficiente. */
export function openPositionAt(g: GameSaveData, p: OpenParams): GameSaveData | null {
  if (!(p.amount > 0) || !(p.price > 0) || !(p.fx > 0)) return null;
  if (p.amount > g.cashAvailable + 0.005) return null;
  return addPosition({ ...g, cashAvailable: Math.max(0, round2(g.cashAvailable - p.amount)) }, p);
}

export interface CloseParams {
  tradeId: string;
  positionId: string;
  /** 0-1] */
  fraction: number;
  price: number;
  fx: number;
  t: number;
  reason?: TradeReason;
}

/** Resultado de cerrar una posición entera a ese precio (un corto no puede perder más de lo invertido) */
function pnlAt(pos: Position, price: number, fx: number): number {
  const notional = pos.shares * price * fx;
  const pnl = pos.type === 'LONG' ? notional - pos.investedAmount : pos.investedAmount - notional;
  return Math.max(-pos.investedAmount, pnl);
}

/** Cierra (entera o en parte) una posición al precio indicado. null si ya no existe. */
export function closePositionAt(g: GameSaveData, c: CloseParams): GameSaveData | null {
  const pos = g.positions.find((p) => p.id === c.positionId);
  if (!pos || !(c.price > 0) || !(c.fx > 0)) return null;
  const isFull = c.fraction >= 0.999;
  const fraction = isFull ? 1 : c.fraction;
  const pnl = pnlAt(pos, c.price, c.fx);
  const trade: TradeRecord = {
    id: c.tradeId,
    symbol: pos.symbol,
    name: pos.name,
    type: pos.type,
    action: pos.type === 'LONG' ? 'CLOSE_LONG' : 'CLOSE_SHORT',
    shares: pos.shares * fraction,
    entryPrice: pos.entryPrice,
    exitPrice: c.price,
    investedAmount: pos.investedAmount * fraction,
    realizedPnL: pnl * fraction,
    realizedPnLPercent: pos.investedAmount > 0 ? (pnl / pos.investedAmount) * 100 : 0,
    timestamp: c.t,
    currency: pos.currency,
    positionId: pos.id,
    fx: c.fx,
    ...(c.reason ? { reason: c.reason } : {}),
  };
  return {
    ...g,
    cashAvailable: round2(g.cashAvailable + (pos.investedAmount + pnl) * fraction),
    positions: isFull
      ? g.positions.filter((p) => p.id !== pos.id)
      : g.positions.map((p) =>
          p.id === pos.id ? { ...p, shares: p.shares * (1 - fraction), investedAmount: p.investedAmount * (1 - fraction) } : p
        ),
    // Al cerrar del todo, sus órdenes de cierre ya no tienen sentido
    pendingOrders: isFull ? g.pendingOrders.filter((o) => o.positionId !== pos.id) : g.pendingOrders,
    tradeHistory: sortTrades([trade, ...g.tradeHistory]),
  };
}

/** Añade una orden pendiente (las de compra reservan el dinero). null si no hay saldo o la posición no existe. */
export function addOrder(g: GameSaveData, order: PendingOrder): GameSaveData | null {
  if (order.kind === 'OPEN') {
    const amount = order.amount || 0;
    if (!(amount > 0) || amount > g.cashAvailable + 0.005) return null;
    return { ...g, cashAvailable: Math.max(0, round2(g.cashAvailable - amount)), pendingOrders: [...g.pendingOrders, order] };
  }
  if (!g.positions.some((p) => p.id === order.positionId)) return null;
  return { ...g, pendingOrders: [...g.pendingOrders, order] };
}

/** Quita una orden pendiente y devuelve el dinero reservado. null si ya no existe. */
export function removeOrder(g: GameSaveData, orderId: string): GameSaveData | null {
  const order = g.pendingOrders.find((o) => o.id === orderId);
  if (!order) return null;
  return {
    ...g,
    cashAvailable: round2(g.cashAvailable + (order.kind === 'OPEN' ? order.amount || 0 : 0)),
    pendingOrders: g.pendingOrders.filter((o) => o.id !== orderId),
  };
}

/** Vuelve a empezar con el capital inicial. */
export function resetGame(g: GameSaveData, now: number): GameSaveData {
  return {
    ...g,
    startedAt: now,
    cashAvailable: g.initialCash,
    positions: [],
    tradeHistory: [],
    pendingOrders: [],
    dailyHistory: [],
    equityHistory: [{ t: now, v: g.initialCash }],
  };
}

// ---------------------------------------------------------------------
// Qué datos hacen falta
// ---------------------------------------------------------------------

export const needsIntraday = (o: PendingOrder) => o.execution === 'FIRST_TRADE' || o.execution === 'TRIGGER';

/** Símbolos que necesitan velas intradía y desde cuándo */
export function intradayNeeds(orders: PendingOrder[]): Map<string, number> {
  const map = new Map<string, number>();
  orders.filter(needsIntraday).forEach((o) => map.set(o.symbol, Math.min(map.get(o.symbol) ?? Infinity, o.createdAt)));
  return map;
}

// ---------------------------------------------------------------------
// Avance de la partida
// ---------------------------------------------------------------------

/** Hubo negociación real en la vela (los índices, divisas y criptos no dan volumen fiable) */
const isTraded = (symbol: string, b: Bar) => hasNoVolume(symbol) || b.volume === undefined || b.volume > 0;

/**
 * Velas para vigilar una orden: las intradía y, para los días que no cubren, las diarias completas.
 * null si las intradía aún no se han podido descargar (mejor esperar que ejecutar a un precio peor).
 */
function barsForOrder(symbol: string, from: number, m: MarketHistory): Bar[] | null {
  const intraday = m.intraday[symbol];
  if (!intraday) return null;
  const intradayDay = intraday.length > 0 ? startOfUtcDay(intraday[0].t) : Infinity;
  const daily = (m.daily[symbol] ?? []).filter((b) => b.t > from && startOfUtcDay(b.t) < intradayDay);
  return [...daily, ...intraday.filter((b) => b.t >= from)];
}

interface Fill {
  t: number;
  price: number;
  reason: TradeReason;
}

/** Primera ejecución posible de una orden con los datos disponibles */
function findFill(o: PendingOrder, m: MarketHistory, now: number): Fill | null {
  if (!needsIntraday(o)) {
    // Apertura de la primera sesión posterior a la orden
    const bar = m.daily[o.symbol]?.find((b) => b.t > o.createdAt && b.t <= now && isTraded(o.symbol, b));
    return bar ? { t: bar.t, price: bar.open, reason: 'OPEN' } : null;
  }

  const from = Math.max(o.createdAt, o.adjustedThrough ?? 0);
  for (const b of barsForOrder(o.symbol, from, m) ?? []) {
    if (b.t > now) break;
    if (!isTraded(o.symbol, b)) continue;
    if (o.execution === 'FIRST_TRADE') return { t: b.t, price: b.open, reason: 'FIRST_TRADE' };
    const { price, dir, label } = o.trigger!;
    // Si abre ya pasado el precio, se ejecuta a la apertura (como en la bolsa real)
    if (dir === 'BELOW' && b.low <= price) return { t: b.t, price: Math.min(b.open, price), reason: label };
    if (dir === 'ABOVE' && b.high >= price) return { t: b.t, price: Math.max(b.open, price), reason: label };
  }
  return null;
}

/** Momento (desde `since`) en que un corto perdió todo lo invertido */
function findLiquidation(p: Position, since: number, m: MarketHistory, now: number): Fill | null {
  if (p.type !== 'SHORT') return null;
  for (const b of m.daily[p.symbol] ?? []) {
    if (b.t > now) break;
    const dayEnd = startOfUtcDay(b.t) + DAY_MS - 1;
    if (dayEnd < since) continue;
    const fx = fxAt(p.currency || 'USD', b.t, m.daily);
    if (!fx) continue;
    const limit = liquidationPrice(p, fx);
    if (b.t < p.openedAt) {
      // Día de la apertura: el máximo pudo ser antes de abrir; sólo cuenta el último precio
      if (b.close >= limit) return { t: Math.min(now, dayEnd), price: b.close, reason: 'LIQUIDATION' };
      continue;
    }
    // Un máximo muy alejado de apertura y cierre es un dato erróneo, no un precio negociado
    const body = Math.max(b.open, b.close);
    if (body >= limit || (b.high >= limit && b.high <= body * 1.5)) {
      return { t: b.t, price: Math.max(b.open, limit), reason: 'LIQUIDATION' };
    }
  }
  return null;
}

/**
 * Último dividendo o split ya aplicado a la posición. Se mira también en las operaciones: si una versión
 * antigua de la app guardó la partida sin la marca `eventsThrough`, no se deben aplicar dos veces.
 */
function appliedThrough(p: Position, trades: TradeRecord[]): number {
  let t = Math.max(p.openedAt, p.eventsThrough ?? 0);
  for (const tr of trades) {
    if ((tr.action === 'DIVIDEND' || tr.action === 'SPLIT') && tr.positionId === p.id && tr.timestamp > t) t = tr.timestamp;
  }
  return t;
}

type Step = { t: number; priority: number; apply: (g: GameSaveData) => GameSaveData };

function applySplit(g: GameSaveData, pos: Position, t: number, ratio: number): GameSaveData {
  const shares = pos.shares * ratio;
  const trade: TradeRecord = {
    id: `split_${pos.id}_${t}`,
    symbol: pos.symbol,
    name: pos.name,
    type: pos.type,
    action: 'SPLIT',
    shares,
    entryPrice: pos.entryPrice / ratio,
    investedAmount: 0,
    timestamp: t,
    currency: pos.currency,
    positionId: pos.id,
    ratio,
  };
  return {
    ...g,
    positions: g.positions.map((p) => (p.id === pos.id ? { ...p, shares, entryPrice: p.entryPrice / ratio, eventsThrough: t } : p)),
    tradeHistory: sortTrades([trade, ...g.tradeHistory]),
  };
}

function applyDividend(g: GameSaveData, pos: Position, t: number, amount: number, fx: number): GameSaveData {
  // Quien está en corto paga el dividendo (como mucho, el saldo que tenga)
  const total = pos.shares * amount * fx;
  const cash = round2(pos.type === 'LONG' ? total : -Math.min(total, g.cashAvailable));
  const positions = g.positions.map((p) => (p.id === pos.id ? { ...p, eventsThrough: t } : p));
  if (cash === 0) return { ...g, positions };
  const trade: TradeRecord = {
    id: `div_${pos.id}_${t}`,
    symbol: pos.symbol,
    name: pos.name,
    type: pos.type,
    action: 'DIVIDEND',
    shares: pos.shares,
    entryPrice: amount,
    investedAmount: 0,
    realizedPnL: cash,
    timestamp: t,
    currency: pos.currency,
    positionId: pos.id,
    fx,
  };
  return { ...g, positions, cashAvailable: round2(g.cashAvailable + cash), tradeHistory: sortTrades([trade, ...g.tradeHistory]) };
}

function nextStep(g: GameSaveData, m: MarketHistory, now: number): Step | null {
  let best: Step | null = null;
  const consider = (s: Step) => {
    if (!best || s.t < best.t || (s.t === best.t && s.priority < best.priority)) best = s;
  };

  for (const pos of g.positions) {
    const since = appliedThrough(pos, g.tradeHistory);
    const ev = m.events[pos.symbol];
    // Si coinciden el mismo día, `amount` viene por acción nueva y se paga sobre las antiguas
    const div = ev?.dividends.find((d) => d.t > since && d.t <= now);
    const split = ev?.splits.find((s) => s.t > since && s.t <= now);
    if (div && split && div.t === split.t) {
      const fx = fxAt(pos.currency || 'USD', div.t, m.daily);
      if (fx) {
        consider({
          t: div.t,
          priority: 0,
          apply: (s) => {
            const afterDiv = applyDividend(s, pos, div.t, div.amount * split.ratio, fx);
            return applySplit(afterDiv, afterDiv.positions.find((p) => p.id === pos.id)!, split.t, split.ratio);
          },
        });
      }
    } else {
      const fx = div ? fxAt(pos.currency || 'USD', div.t, m.daily) : undefined;
      if (div && fx) consider({ t: div.t, priority: 0, apply: (s) => applyDividend(s, pos, div.t, div.amount, fx) });
      // Un dividendo anterior sin tipo de cambio todavía: esperar para no perderlo
      const waiting = div && !fx && split && div.t < split.t;
      if (split && !waiting) consider({ t: split.t, priority: 0, apply: (s) => applySplit(s, pos, split.t, split.ratio) });
    }

    const liq = findLiquidation(pos, since, m, now);
    if (liq) {
      consider({
        t: liq.t,
        priority: 2,
        apply: (s) => {
          const fx = fxAt(pos.currency || 'USD', liq.t, m.daily)!;
          return closePositionAt(s, {
            tradeId: `liq_${pos.id}`,
            positionId: pos.id,
            fraction: 1,
            price: Math.max(liq.price, liquidationPrice(pos, fx)),
            fx,
            t: liq.t,
            reason: 'LIQUIDATION',
          })!;
        },
      });
    }
  }

  for (const o of g.pendingOrders) {
    // La posición que iba a cerrar ya no existe: la orden se descarta
    if (o.kind === 'CLOSE' && !g.positions.some((p) => p.id === o.positionId)) {
      return { t: 0, priority: 0, apply: (s) => ({ ...s, pendingOrders: s.pendingOrders.filter((x) => x.id !== o.id) }) };
    }
    if (o.trigger) {
      const split = m.events[o.symbol]?.splits.find((s) => s.t > Math.max(o.createdAt, o.adjustedThrough ?? 0) && s.t <= now);
      if (split) {
        consider({
          t: split.t,
          priority: 0,
          apply: (s) => ({
            ...s,
            pendingOrders: s.pendingOrders.map((x) =>
              x.id === o.id ? { ...x, adjustedThrough: split.t, trigger: { ...x.trigger!, price: x.trigger!.price / split.ratio } } : x
            ),
          }),
        });
      }
    }
    const fill = findFill(o, m, now);
    if (!fill) continue;
    const pos = o.kind === 'CLOSE' ? g.positions.find((p) => p.id === o.positionId)! : null;
    const fx = fxAt(pos?.currency || o.currency, fill.t, m.daily);
    if (!fx || !(fill.price > 0)) continue;
    consider({
      t: fill.t,
      priority: 1,
      apply: (s) => {
        const without = { ...s, pendingOrders: s.pendingOrders.filter((x) => x.id !== o.id) };
        if (o.kind === 'OPEN') {
          // El dinero ya estaba reservado al crear la orden
          return addPosition(without, {
            uid: o.id,
            symbol: o.symbol,
            name: o.name,
            type: o.type,
            currency: o.currency,
            amount: o.amount!,
            price: fill.price,
            fx,
            t: fill.t,
            reason: fill.reason,
          });
        }
        return closePositionAt(without, {
          tradeId: `trade_${o.id}`,
          positionId: o.positionId!,
          fraction: o.fraction!,
          price: fill.price,
          fx,
          t: fill.t,
          reason: fill.reason,
        })!;
      },
    });
  }
  return best;
}

/**
 * Pone la partida al día: aplica, en orden cronológico, los dividendos y splits de sus posiciones,
 * las órdenes que ya se hayan podido ejecutar y el cierre de los cortos que lo han perdido todo.
 */
export function advanceGame(game: GameSaveData, m: MarketHistory, now: number = Date.now()): { game: GameSaveData; changes: number } {
  let g = game;
  let changes = 0;
  while (changes < MAX_STEPS) {
    const step = nextStep(g, m, now);
    if (!step) break;
    g = step.apply(g);
    changes++;
  }
  return { game: g, changes };
}

// ---------------------------------------------------------------------
// Verificación de precios (sólo la tarea diaria)
// ---------------------------------------------------------------------

export interface AuditIssue {
  tradeId: string;
  symbol: string;
  reason: 'PRICE' | 'DIVIDEND' | 'SPLIT' | 'FX';
}

const PRICE_TOLERANCE = 0.02;
const FX_TOLERANCE = 0.04;

/**
 * Comprueba que las operaciones posteriores a `since` se hicieron a precios que existieron de verdad.
 * Lo que no se puede comprobar por falta de datos no se marca.
 */
export function auditTrades(trades: TradeRecord[], m: MarketHistory, since: number): AuditIssue[] {
  const issues: AuditIssue[] = [];
  const flag = (t: TradeRecord, reason: AuditIssue['reason']) => issues.push({ tradeId: t.id, symbol: t.symbol, reason });
  for (const t of trades) {
    if (t.timestamp < since) continue;
    const bars = m.daily[t.symbol];
    if (!bars?.length || t.timestamp < bars[0].t) continue;

    const realFx = fxAt(t.currency || 'USD', t.timestamp, m.daily);
    if (realFx && t.fx && Math.abs(t.fx / realFx - 1) > FX_TOLERANCE) {
      flag(t, 'FX');
      continue;
    }
    if (t.action === 'SPLIT') {
      if (!m.events[t.symbol]?.splits.some((s) => s.t === t.timestamp && Math.abs(s.ratio / (t.ratio || 0) - 1) < 1e-6)) flag(t, 'SPLIT');
      continue;
    }
    if (t.action === 'DIVIDEND') {
      if (t.type === 'SHORT') continue;
      const ok = m.events[t.symbol]?.dividends.some((d) => {
        const split = m.events[t.symbol].splits.find((s) => s.t === d.t)?.ratio ?? 1;
        return d.t === t.timestamp && Math.abs((d.amount * split * t.shares * (realFx ?? 1)) / (t.realizedPnL || 1) - 1) < FX_TOLERANCE + 0.01 / Math.abs(t.realizedPnL || 1);
      });
      if (!ok) flag(t, 'DIVIDEND');
      continue;
    }
    const price = t.action.startsWith('OPEN') ? t.entryPrice : t.exitPrice;
    const bar = barAtOrBefore(bars, t.timestamp);
    // La sesión puede terminar algo después del último dato; más de un día sin sesión no es posible operar
    if (!price || !bar) continue;
    const inRange = price >= bar.low * (1 - PRICE_TOLERANCE) && price <= bar.high * (1 + PRICE_TOLERANCE);
    const sameSession = t.timestamp - bar.t < DAY_MS;
    if (!inRange || !sameSession) flag(t, 'PRICE');
  }
  return issues;
}
