import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { GameSaveData, PendingOrder, StockQuote } from '../src/types/market';
import { addOrder, advanceGame, auditTrades, closePositionAt, openPositionAt, removeOrder, reservedCash, resetGame } from '../src/lib/engine';
import { Bar, DAY_MS, emptyMarketHistory, MarketHistory, parseDailyChart, parseIntradayChart, reconstructDailyHistory } from '../src/lib/history';
import { executionMode } from '../src/lib/marketStatus';
import { sanitizeEquityHistory, summarizePortfolio } from '../src/lib/portfolio';

const DAY0 = Date.UTC(2026, 10, 16); // lunes
const OPEN = 14.5 * 3600_000;
const at = (day: number, hours = 0) => DAY0 + day * DAY_MS + OPEN + hours * 3600_000;
const bar = (t: number, open: number, close = open, high = Math.max(open, close), low = Math.min(open, close), volume = 1000): Bar => ({ t, open, high, low, close, volume });

const newGame = (over: Partial<GameSaveData> = {}): GameSaveData => ({
  id: 'TEST22', name: 'Test', createdAt: at(0, -1), startedAt: at(0, -1), updatedAt: at(0, -1), initialCash: 10000,
  cashAvailable: 10000, cashInvested: 0, totalNetWorth: 10000, totalPnL: 0, totalPnLPercent: 0, positionsCount: 0, hasPin: false,
  positions: [], tradeHistory: [], watchlist: [], equityHistory: [], pendingOrders: [], dailyHistory: [], ...over,
});
const market = (m: Partial<MarketHistory>): MarketHistory => ({ ...emptyMarketHistory(), ...m });
const open = (g: GameSaveData, price: number, amount: number, type: 'LONG' | 'SHORT', t: number, uid = 'a', currency = 'USD', fx = 1) =>
  openPositionAt(g, { uid, symbol: 'X', name: 'X', type, currency, amount, price, fx, t })!;

/** El efectivo siempre tiene que salir de las operaciones */
const cashFromTrades = (g: GameSaveData) =>
  g.tradeHistory.reduce((c, t) => {
    if (t.action.startsWith('OPEN')) return c - t.investedAmount;
    if (t.action.startsWith('CLOSE')) return c + t.investedAmount + t.realizedPnL!;
    return c + (t.realizedPnL ?? 0);
  }, g.initialCash) - reservedCash(g);
const checkCash = (g: GameSaveData) => assert.ok(Math.abs(cashFromTrades(g) - g.cashAvailable) < 0.02, `${cashFromTrades(g)} != ${g.cashAvailable}`);

const order = (o: Partial<PendingOrder>): PendingOrder => ({
  id: 'ord1', kind: 'OPEN', symbol: 'X', name: 'X', type: 'LONG', currency: 'USD', createdAt: at(0, -2), amount: 1000, ...o,
});

describe('operaciones', () => {
  it('compra y cierre parcial cuadran', () => {
    let g = open(newGame(), 100, 1000, 'LONG', at(0, 1));
    g = closePositionAt(g, { tradeId: 't1', positionId: 'pos_a', fraction: 0.25, price: 120, fx: 1, t: at(1) })!;
    assert.equal(g.cashAvailable, 9300);
    assert.ok(Math.abs(g.positions[0].shares - 7.5) < 1e-9);
    checkCash(g);
  });
  it('no deja gastar más de lo que hay ni cerrar dos veces', () => {
    assert.equal(openPositionAt(newGame(), { uid: 'a', symbol: 'X', name: 'X', type: 'LONG', currency: 'USD', amount: 10001, price: 1, fx: 1, t: 0 }), null);
    const g = open(newGame(), 100, 1000, 'LONG', at(0));
    const c = { tradeId: 't', positionId: 'pos_a', fraction: 1, price: 100, fx: 1, t: at(1) };
    assert.equal(closePositionAt(closePositionAt(g, c)!, c), null);
  });
  it('un corto no pierde más de lo invertido', () => {
    const g = closePositionAt(open(newGame(), 100, 1000, 'SHORT', at(0)), { tradeId: 't', positionId: 'pos_a', fraction: 1, price: 500, fx: 1, t: at(1) })!;
    assert.equal(g.cashAvailable, 9000);
  });
});

describe('órdenes pendientes', () => {
  it('se ejecuta en la apertura siguiente y sólo una vez', () => {
    const g = addOrder(newGame(), order({}))!;
    assert.equal(g.cashAvailable, 9000);
    const m = market({ daily: { X: [bar(at(-1), 90), bar(at(0), 110, 120)] } });
    const r = advanceGame(g, m, at(0, 1));
    assert.equal(r.game.positions[0].entryPrice, 110);
    assert.equal(r.game.tradeHistory[0].reason, 'OPEN');
    assert.equal(advanceGame(r.game, m, at(0, 2)).changes, 0);
    checkCash(r.game);
  });
  it('antes de abrir no hace nada, y cancelar devuelve el dinero', () => {
    const g = addOrder(newGame(), order({}))!;
    assert.equal(advanceGame(g, market({ daily: { X: [bar(at(-1), 90)] } }), at(0, -1)).changes, 0);
    assert.equal(removeOrder(g, 'ord1')!.cashAvailable, 10000);
  });
  it('salida a bolsa (caso ANT): espera al primer precio negociado', () => {
    const g = addOrder(newGame(), order({ createdAt: at(0, 1.2), execution: 'FIRST_TRADE' }))!;
    const daily = { X: [bar(at(0), 111.5, 97, 115, 92)] };
    const before = [bar(at(0, 0.1), 83, 83, 83, 83, 0), bar(at(0, 1.5), 83, 83, 83, 83, 0)];
    assert.equal(advanceGame(g, market({ daily, intraday: { X: before } }), at(0, 2)).changes, 0);
    assert.equal(advanceGame(g, market({ daily }), at(3)).changes, 0, 'sin velas intradía, espera');
    const r = advanceGame(g, market({ daily, intraday: { X: [...before, bar(at(0, 2.25), 111.5, 111.7, 115, 110)] } }), at(0, 3)).game;
    assert.equal(r.positions[0].entryPrice, 111.5);
    assert.equal(r.positions[0].openedAt, at(0, 2.25));
  });
  it('orden con precio: se ejecuta al tocarlo, y a la apertura si hay hueco', () => {
    const limit = (dir: 'BELOW' | 'ABOVE', price: number) => addOrder(newGame(), order({ createdAt: at(0, 1), execution: 'TRIGGER', trigger: { price, dir, label: 'LIMIT' } }))!;
    const intraday = { X: [bar(at(0, 0.5), 100, 100, 100, 80), bar(at(0, 1.5), 100, 97, 101, 94), bar(at(1), 85, 86, 87, 84)] };
    const run = (g: GameSaveData) => advanceGame(g, market({ daily: { X: [] }, intraday }), at(1, 1)).game;
    assert.equal(run(limit('BELOW', 95)).positions[0].entryPrice, 95);
    assert.equal(run(limit('BELOW', 90)).positions[0].entryPrice, 85, 'hueco a la baja: precio de apertura');
    assert.equal(run(limit('BELOW', 82)).positions.length, 0, 'el mínimo anterior a la orden no cuenta');
    assert.equal(run(limit('ABOVE', 101)).positions[0].entryPrice, 101);
  });
  it('límite de pérdidas y objetivo: uno se ejecuta y el otro se descarta', () => {
    let g = open(newGame(), 100, 1000, 'LONG', at(0, 1));
    const close = (id: string, price: number, dir: 'BELOW' | 'ABOVE', label: 'STOP_LOSS' | 'TAKE_PROFIT') =>
      order({ id, kind: 'CLOSE', amount: undefined, positionId: 'pos_a', fraction: 1, createdAt: at(0, 1), execution: 'TRIGGER', trigger: { price, dir, label } });
    g = addOrder(addOrder(g, close('s', 90, 'BELOW', 'STOP_LOSS'))!, close('t', 130, 'ABOVE', 'TAKE_PROFIT'))!;
    const r = advanceGame(g, market({ intraday: { X: [bar(at(0, 2), 95, 88, 96, 87)] } }), at(0, 3)).game;
    assert.equal(r.pendingOrders.length, 0);
    assert.equal(r.tradeHistory[0].reason, 'STOP_LOSS');
    assert.equal(r.cashAvailable, 9900);
    checkCash(r);
  });
});

describe('splits, dividendos y cortos', () => {
  const chart = { chart: { result: [{ timestamp: [at(0), at(1), at(2)].map((t) => t / 1000), indicators: { quote: [{ open: [10, 10.1, 10.2], close: [10, 10.1, 10.2], high: [10, 10.1, 10.2], low: [10, 10.1, 10.2], volume: [1, 1, 1] }] }, events: { splits: { a: { date: at(1) / 1000, numerator: 10, denominator: 1 } }, dividends: { b: { date: at(1) / 1000, amount: 0.05 } } } }] } };
  const d = parseDailyChart(chart);
  const m = market({ daily: { X: d.bars }, events: { X: d.events } });

  it('devuelve los precios reales de antes del split', () => {
    assert.deepEqual(d.bars.map((b) => b.close), [100, 10.1, 10.2]);
    const five = parseIntradayChart({ chart: { result: [{ timestamp: [at(0, 1) / 1000], indicators: { quote: [{ close: [99] }] } }] } }, d.bars, d.events.splits);
    assert.equal(five[0].close, 99, 'intradía ya sin ajustar: no se toca');
  });
  it('split 10 a 1 con dividendo el mismo día: no se pierde valor y sólo se aplica una vez', () => {
    const g = open(newGame(), 100, 1000, 'LONG', at(0, 1));
    const r = advanceGame(g, m, at(2, 1));
    const p = r.game.positions[0];
    assert.ok(Math.abs(p.shares - 100) < 1e-9);
    assert.ok(Math.abs(p.entryPrice - 10) < 1e-9);
    assert.equal(r.game.cashAvailable, 9005, '100 acciones nuevas x 0,05');
    assert.equal(advanceGame(r.game, m, at(3)).changes, 0);
    checkCash(r.game);
    const h = reconstructDailyHistory({ start: at(0), initialCash: 10000, trades: r.game.tradeHistory, market: m, now: at(2, 5) });
    assert.deepEqual(h.map((x) => x.v), [10000, 10015, 10025]);
  });
  it('no paga dos veces aunque una versión antigua borre la marca de la posición', () => {
    const r = advanceGame(open(newGame(), 100, 1000, 'LONG', at(0, 1)), m, at(2, 1)).game;
    const stripped = { ...r, positions: r.positions.map(({ eventsThrough, ...p }) => p) };
    assert.equal(advanceGame(stripped, m, at(3)).changes, 0);
  });
  it('quien compra el día del split o del dividendo ya no los recibe', () => {
    assert.equal(advanceGame(open(newGame(), 10.1, 1000, 'LONG', at(1)), m, at(2)).changes, 0);
  });
  it('el precio de una orden automática se ajusta con el split', () => {
    const g = addOrder(newGame(), order({ createdAt: at(0, 1), execution: 'TRIGGER', trigger: { price: 90, dir: 'BELOW', label: 'LIMIT' } }))!;
    const r = advanceGame(g, { ...m, intraday: { X: [bar(at(1), 10.1), bar(at(2), 10.2)] } }, at(2, 1)).game;
    assert.equal(r.positions.length, 0, 'el split no puede disparar la orden');
    assert.equal(r.pendingOrders[0].trigger!.price, 9);
  });
  it('un corto paga el dividendo', () => {
    const noSplit = market({ daily: m.daily, events: { X: { splits: [], dividends: [{ t: at(1), amount: 1 }] } } });
    const r = advanceGame(open(newGame(), 100, 1000, 'SHORT', at(0, 1)), noSplit, at(1, 1)).game;
    assert.equal(r.cashAvailable, 8990);
    checkCash(r);
  });
  it('un corto que lo pierde todo se cierra y no se recupera', () => {
    const g = open(newGame(), 100, 1000, 'SHORT', at(0, 1));
    const r = advanceGame(g, market({ daily: { X: [bar(at(0), 100), bar(at(1), 150, 210, 220), bar(at(2), 120)] } }), at(2, 1)).game;
    assert.equal(r.positions.length, 0);
    assert.equal(r.cashAvailable, 9000);
    assert.equal(r.tradeHistory[0].reason, 'LIQUIDATION');
    checkCash(r);
  });
  it('un máximo erróneo o anterior a la apertura no liquida el corto', () => {
    const g = open(newGame(), 100, 1000, 'SHORT', at(0, 1));
    assert.equal(advanceGame(g, market({ daily: { X: [bar(at(0), 100, 100, 250), bar(at(1), 101, 102, 9999)] } }), at(1, 1)).changes, 0);
  });
  it('divisas: el cambio cuenta en la ejecución', () => {
    const g = addOrder(newGame(), order({ currency: 'EUR' }))!;
    const daily = { X: [bar(at(0), 50)], 'EURUSD=X': [bar(at(-1), 1.25)] };
    assert.equal(advanceGame(g, market({ daily }), at(0, 1)).game.positions[0].shares, 16);
    assert.equal(advanceGame(g, market({ daily: { X: daily.X } }), at(0, 1)).changes, 0, 'sin tipo de cambio, espera');
  });
});

describe('reinicio, estado del mercado y verificación', () => {
  it('el reinicio no arrastra el historial antiguo', () => {
    const g = resetGame(newGame({ equityHistory: [{ t: at(0), v: 9000 }], dailyHistory: [{ t: at(0), v: 9000 }] }), at(5));
    assert.equal(g.dailyHistory.length, 0);
    assert.deepEqual(sanitizeEquityHistory([{ t: at(0), v: 9000 }, { t: at(6), v: 10100 }], g.startedAt, 10000), [{ t: at(5), v: 10000 }, { t: at(6), v: 10100 }]);
  });
  it('elige bien cómo ejecutar', () => {
    const now = at(0, 1);
    const q = (o: Partial<StockQuote>) => ({ symbol: 'X', instrumentType: 'EQUITY', price: 83, volumeRaw: 100, marketTime: now - 60_000, sessionStart: at(0), sessionEnd: at(0, 6.5), fetchedAt: now, ...o }) as StockQuote;
    assert.equal(executionMode(q({}), now), 'NOW');
    assert.equal(executionMode(q({ volumeRaw: 0 }), now), 'FIRST_TRADE');
    assert.equal(executionMode(q({ volumeRaw: undefined }), now), 'NOW');
    assert.equal(executionMode(q({ marketTime: now - 3 * 3600_000 }), now), 'FIRST_TRADE');
    assert.equal(executionMode(q({}), at(0, 8)), 'OPEN');
    assert.equal(executionMode(q({ symbol: '^IBEX', instrumentType: 'INDEX', volumeRaw: 0 }), now), 'NOW');
    assert.equal(executionMode(q({ symbol: 'BTC-USD', instrumentType: 'CRYPTOCURRENCY' }), at(5)) , 'FIRST_TRADE');
  });
  it('detecta precios imposibles y no molesta con los reales', () => {
    const m = market({ daily: { X: [bar(at(0), 100, 105, 110, 95)] } });
    const real = open(newGame(), 100, 1000, 'LONG', at(0, 1)).tradeHistory;
    const fake = open(newGame(), 50, 1000, 'LONG', at(0, 1)).tradeHistory;
    assert.equal(auditTrades(real, m, 0).length, 0);
    assert.equal(auditTrades(fake, m, 0)[0].reason, 'PRICE');
    assert.equal(auditTrades(fake, m, at(1)).length, 0, 'las anteriores a la fecha no se miran');
  });
  it('el resumen suma efectivo, posiciones y reservas', () => {
    const g = addOrder(open(newGame(), 100, 1000, 'LONG', at(0)), order({}))!;
    const s = summarizePortfolio(g.positions, g.cashAvailable, g.initialCash, { X: { price: 110, prevClose: 100 } as StockQuote }, {}, reservedCash(g));
    assert.ok(Math.abs(s.totalNetWorth - 10100) < 1e-9);
  });
});
