// Estadísticas de una partida y clasificación (funciones puras).

import type { EquityPoint, PositionView, TradeRecord } from '../types/market';
import { equityValueAt } from './portfolio';

export const isClose = (t: TradeRecord) => t.action === 'CLOSE_LONG' || t.action === 'CLOSE_SHORT';

export interface TradeStats {
  closed: number;
  wins: number;
  /** 0-100 */
  winRate: number;
  realized: number;
  dividends: number;
  best: TradeRecord | null;
  worst: TradeRecord | null;
  averageWin: number | null;
  averageLoss: number | null;
}

export function tradeStats(trades: TradeRecord[]): TradeStats {
  const closed = trades.filter(isClose);
  const pnl = (t: TradeRecord) => t.realizedPnL || 0;
  const sum = (list: TradeRecord[]) => list.reduce((acc, t) => acc + pnl(t), 0);
  const wins = closed.filter((t) => pnl(t) > 0);
  const losses = closed.filter((t) => pnl(t) < 0);
  const byPnl = [...closed].sort((a, b) => pnl(b) - pnl(a));
  return {
    closed: closed.length,
    wins: wins.length,
    winRate: closed.length > 0 ? (wins.length / closed.length) * 100 : 0,
    realized: sum(closed),
    dividends: sum(trades.filter((t) => t.action === 'DIVIDEND')),
    best: byPnl[0] ?? null,
    // Con una sola operación, sería la misma que la mejor
    worst: byPnl.length > 1 ? byPnl[byPnl.length - 1] : null,
    averageWin: wins.length > 0 ? sum(wins) / wins.length : null,
    averageLoss: losses.length > 0 ? sum(losses) / losses.length : null,
  };
}

export interface AllocationItem {
  key: string;
  label: string;
  value: number;
  /** 0-100 sobre el patrimonio */
  percent: number;
  isCash: boolean;
}

/** Reparto del patrimonio: cada valor (sumando sus posiciones), el efectivo y lo reservado en órdenes. */
export function allocation(positions: PositionView[], cash: number, reserved: number, maxItems: number = 8): AllocationItem[] {
  const total = positions.reduce((acc, p) => acc + p.currentValue, 0) + cash + reserved;
  if (total <= 0) return [];
  const bySymbol = new Map<string, number>();
  positions.forEach((p) => bySymbol.set(p.symbol, (bySymbol.get(p.symbol) ?? 0) + p.currentValue));
  const sorted = Array.from(bySymbol, ([symbol, value]) => ({ key: symbol, label: symbol, value, isCash: false })).sort((a, b) => b.value - a.value);
  const shown = sorted.length > maxItems ? sorted.slice(0, maxItems - 1) : sorted;
  const rest = sorted.slice(shown.length);
  const items = [
    ...shown,
    ...(rest.length > 0
      ? [{ key: '__rest__', label: `Otras ${rest.length}`, value: rest.reduce((acc, i) => acc + i.value, 0), isCash: false }]
      : []),
    ...(reserved > 0 ? [{ key: '__reserved__', label: 'Reservado en órdenes', value: reserved, isCash: true }] : []),
    { key: '__cash__', label: 'Disponible', value: cash, isCash: true },
  ];
  return items.map((i) => ({ ...i, percent: (i.value / total) * 100 }));
}

/** Rentabilidad (%) desde `from`; si la partida empezó después, desde su capital inicial. */
export function returnSince(history: EquityPoint[], initialCash: number, netWorth: number, from: number | null): number {
  const base = from !== null && history.length > 0 && history[0].t <= from ? equityValueAt(history, from) : initialCash;
  return base > 0 ? ((netWorth - base) / base) * 100 : 0;
}
