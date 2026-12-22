// Estado del mercado de un activo y cómo se puede operar con él ahora mismo.
// Sin APIs del navegador (lo usa también la tarea diaria).

import type { StockQuote } from '../types/market';

export type MarketStatus = 'OPEN' | 'CLOSED' | 'DELAYED';

const STALE_AFTER_MS = 20 * 60 * 1000;

export function isAlwaysOpen(quote: Pick<StockQuote, 'instrumentType' | 'symbol'>): boolean {
  return quote.instrumentType === 'CRYPTOCURRENCY' || /-(USD|EUR|USDT)$/.test(quote.symbol);
}

/** Activos de los que Yahoo no da volumen (o no es fiable): índices, divisas y criptomonedas. */
export function hasNoVolume(symbol: string, instrumentType?: string): boolean {
  return (
    /^\^/.test(symbol) ||
    /=[XF]$/.test(symbol) ||
    /-(USD|EUR|USDT)$/.test(symbol) ||
    ['INDEX', 'CURRENCY', 'CRYPTOCURRENCY', 'MUTUALFUND', 'FUTURE'].includes(instrumentType || '')
  );
}

export function getMarketStatus(quote: StockQuote, now: number = Date.now()): MarketStatus {
  const lastTick = quote.marketTime ?? quote.fetchedAt;
  if (isAlwaysOpen(quote)) {
    return now - lastTick > STALE_AFTER_MS ? 'DELAYED' : 'OPEN';
  }
  const hasSession = !!quote.sessionStart && !!quote.sessionEnd;
  const open = hasSession
    ? now >= quote.sessionStart! && now < quote.sessionEnd!
    : quote.marketState === 'REGULAR' && now - quote.fetchedAt < STALE_AFTER_MS;
  if (!open) return 'CLOSED';
  return now - lastTick > STALE_AFTER_MS ? 'DELAYED' : 'OPEN';
}

/** No consta ninguna negociación en la sesión (p. ej. el día que una empresa sale a bolsa, antes de su primer cruce). */
export function hasNotTraded(quote: StockQuote): boolean {
  return quote.volumeRaw === 0 && !hasNoVolume(quote.symbol, quote.instrumentType);
}

/**
 * Cómo se ejecuta una operación pedida ahora:
 *  - NOW: al precio actual.
 *  - OPEN: mercado cerrado; al precio de apertura de la próxima sesión.
 *  - FIRST_TRADE: aún no hay ninguna negociación real reciente (salida a bolsa, valor parado o
 *    datos con mucho retraso); al primer precio negociado después de crear la orden.
 */
export type ExecutionMode = 'NOW' | 'OPEN' | 'FIRST_TRADE';

export function executionMode(quote: StockQuote, now: number = Date.now()): ExecutionMode {
  const status = getMarketStatus(quote, now);
  if (hasNotTraded(quote)) return 'FIRST_TRADE';
  if (status === 'CLOSED') return 'OPEN';
  if (status === 'DELAYED') return 'FIRST_TRADE';
  if (!isAlwaysOpen(quote) && quote.sessionStart && quote.marketTime && quote.marketTime < quote.sessionStart) return 'FIRST_TRADE';
  return 'NOW';
}
