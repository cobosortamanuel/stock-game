export type TimeRange = '1H' | '1D' | '1W' | '1M' | '1Y' | '5Y' | 'ALL';

export type PositionType = 'LONG' | 'SHORT';

export interface ChartPoint {
  timestamp: number;
  dateStr: string;
  price: number;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  volume?: number;
}

export interface StockQuote {
  symbol: string;
  name: string;
  /** Precio en la divisa nativa del activo (ver `currency`) */
  price: number;
  change: number;
  changePercent: number;
  open: number;
  high: number;
  low: number;
  prevClose: number;
  volume: string;
  /** Volumen numérico. 0 = sin negociación en la sesión; undefined = la fuente no lo indica */
  volumeRaw?: number;
  marketCap: string;
  week52High?: number;
  week52Low?: number;
  currency: string;
  exchange: string;
  instrumentType?: string;
  /** Momento de la última cotización (ms) */
  marketTime?: number;
  /** Inicio y fin de la sesión regular actual/última (ms) */
  sessionStart?: number;
  sessionEnd?: number;
  /** Estado según Yahoo: REGULAR, PRE, POST, CLOSED... (sólo en algunas fuentes) */
  marketState?: string;
  /** Cuándo se descargó esta cotización (ms) */
  fetchedAt: number;
}

/** Posición tal y como se guarda (sin valores derivados de precios). */
export interface Position {
  id: string;
  symbol: string;
  name: string;
  type: PositionType; // LONG = compra, SHORT = venta en corto
  shares: number;
  /** Precio de entrada en la divisa nativa */
  entryPrice: number;
  /** Capital invertido en USD */
  investedAmount: number;
  openedAt: number;
  /** Divisa nativa del activo. Posiciones antiguas: se asume USD. */
  currency?: string;
  /** USD por unidad de divisa nativa en la apertura */
  entryFx?: number;
  /** Último dividendo o split ya aplicado a la posición (ms) */
  eventsThrough?: number;
}

/** Posición con valores calculados a partir de la cotización actual. */
export interface PositionView extends Position {
  currentPrice: number;
  currentValue: number;
  unrealizedPnL: number;
  unrealizedPnLPercent: number;
  dayPnL: number;
  /** false si no hay ninguna cotización (se usa el precio de entrada) */
  hasPrice: boolean;
}

export interface TradeRecord {
  id: string;
  symbol: string;
  name: string;
  type: PositionType;
  action: 'OPEN_LONG' | 'CLOSE_LONG' | 'OPEN_SHORT' | 'CLOSE_SHORT' | 'DIVIDEND' | 'SPLIT';
  /** Acciones de la operación (en SPLIT, las que quedan después) */
  shares: number;
  /** Precio de entrada (en DIVIDEND, el importe por acción) */
  entryPrice: number;
  exitPrice?: number;
  investedAmount: number;
  realizedPnL?: number;
  realizedPnLPercent?: number;
  timestamp: number;
  currency?: string;
  /** Posición a la que afecta (las operaciones antiguas no lo guardaban) */
  positionId?: string;
  /** USD por unidad de divisa nativa usados en esta operación */
  fx?: number;
  /** SPLIT: acciones nuevas por cada antigua */
  ratio?: number;
  /** Por qué se ejecutó, si no fue una operación manual inmediata */
  reason?: TradeReason;
}

export type TradeReason = 'OPEN' | 'FIRST_TRADE' | 'LIMIT' | 'STOP_LOSS' | 'TAKE_PROFIT' | 'LIQUIDATION';

/** Punto del historial de patrimonio: t = ms, v = patrimonio en USD */
export interface EquityPoint {
  t: number;
  v: number;
}

/** Orden pendiente: se ejecuta sola, con precios reales, cuando se cumple su condición. */
export interface PendingOrder {
  id: string;
  kind: 'OPEN' | 'CLOSE';
  symbol: string;
  name: string;
  type: PositionType;
  currency: string;
  createdAt: number;
  /**
   * Cuándo se ejecuta: OPEN (o vacío) = a la apertura de la próxima sesión;
   * FIRST_TRADE = al primer precio negociado; TRIGGER = al llegar a un precio.
   */
  execution?: 'OPEN' | 'FIRST_TRADE' | 'TRIGGER';
  /** TRIGGER: precio (divisa nativa) y desde qué lado se alcanza */
  trigger?: { price: number; dir: 'BELOW' | 'ABOVE'; label: 'LIMIT' | 'STOP_LOSS' | 'TAKE_PROFIT' };
  /** TRIGGER: último split ya aplicado al precio (ms) */
  adjustedThrough?: number;
  /** OPEN: USD reservados para la compra / venta en corto */
  amount?: number;
  /** CLOSE: posición a cerrar y fracción (0-1] */
  positionId?: string;
  fraction?: number;
}

export interface SearchResult {
  symbol: string;
  name: string;
  exchange: string;
  type: string;
  sector?: string;
  industry?: string;
}

export interface GameSummary {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  initialCash: number;
  cashAvailable: number;
  cashInvested: number;
  totalNetWorth: number;
  totalPnL: number;
  totalPnLPercent: number;
  positionsCount: number;
  hasPin: boolean;
}

export interface GameSaveData extends GameSummary {
  /** Inicio de la partida actual: la creación o el último reinicio (ms) */
  startedAt: number;
  positions: Position[];
  tradeHistory: TradeRecord[];
  watchlist: string[];
  equityHistory: EquityPoint[];
  pendingOrders: PendingOrder[];
  /** Patrimonio al cierre de cada día (lo calcula el servidor; sólo lectura en la app) */
  dailyHistory: EquityPoint[];
}
