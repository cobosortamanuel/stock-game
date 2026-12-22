// Prueba las migraciones SQL de verdad en un Postgres local en memoria (PGlite).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import type { GameSaveData, PendingOrder } from '../src/types/market';
import { rowToGame, stateForSave } from '../src/services/supabaseService';
import { addOrder, advanceGame, closePositionAt, openPositionAt, removeOrder, resetGame } from '../src/lib/engine';
import { DAY_MS, emptyMarketHistory } from '../src/lib/history';

const sql = (f: string) => readFileSync(new URL(`../supabase/migrations/${f}`, import.meta.url), 'utf8');
const MIN = 60_000;
let db: PGlite;

const HISTORY = [
  { id: 'trade_1795102937442_61en93', name: 'Anthropic, PBC', type: 'LONG', action: 'OPEN_LONG', shares: 24.096385542168676, symbol: 'ANT', currency: 'USD', timestamp: 1795102937442, entryPrice: 83, investedAmount: 2000 },
  { id: 'trade_ord_1797894521883_rl8huh', name: 'Anthropic, PBC', type: 'LONG', action: 'CLOSE_LONG', shares: 24.096385542168676, symbol: 'ANT', currency: 'USD', exitPrice: 143.51499938964844, timestamp: 1797949800000, entryPrice: 83, realizedPnL: 1458.192756377071, investedAmount: 2000, realizedPnLPercent: 72.9 },
];

before(async () => {
  db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`
    create role anon; create role authenticated; create schema extensions;
    create table public.games (
      id text primary key, name text, initial_cash numeric, cash_available numeric, cash_invested numeric, total_net_worth numeric,
      total_pnl numeric, total_pnl_percent numeric, positions_count integer, positions jsonb, trade_history jsonb, watchlist jsonb,
      created_at bigint, updated_at bigint);`);
  await db.exec(sql('20261107_secure_games.sql'));
  await db.exec(sql('20261108_daily_history_orders.sql'));
  await db.query(
    `insert into games (id, name, initial_cash, cash_available, total_net_worth, total_pnl, total_pnl_percent, positions_count, positions, trade_history, watchlist, created_at, updated_at, equity_history, daily_history)
     values ('M29PSL', 'Manuee', 10000, 11458.19, 11458.19, 1458.19, 14.58, 0, '[]', $1, '[]', 1794090168904, 1797971440727, $2, $2)`,
    [HISTORY, [{ t: 1794090168904, v: 10000 }, { t: 1797894487629, v: 11479 }]]
  );
  const migration = sql('20261222_verified_saves.sql');
  await db.exec(migration);
  await db.exec(migration); // repetirla no debe cambiar nada
});

const load = async (id: string): Promise<GameSaveData> => rowToGame((await db.query<any>('select * from games where id = $1', [id])).rows[0]);
const save = async (g: GameSaveData, extra: object = {}) =>
  (await db.query<any>('select sg_save_game($1, null, $2) as r', [g.id, { ...stateForSave(g), ...extra }])).rows[0].r;
let n = 0;
const create = async () => {
  const id = `AAAA${String(++n).padStart(2, '0')}`;
  await db.query('select sg_create_game($1, $2, 10000, null)', [id, 'x']);
  return load(id);
};
const buy = (g: GameSaveData, uid: string, amount = 1000, t = Date.now(), price = 100, fx = 1, currency = 'USD') =>
  openPositionAt(g, { uid, symbol: 'X', name: 'X', type: 'LONG', currency, amount, price, fx, t })!;
const order = (o: Partial<PendingOrder>): PendingOrder => ({
  id: 'ord1', kind: 'OPEN', symbol: 'X', name: 'X', type: 'LONG', currency: 'USD', createdAt: Date.now(), amount: 1000, ...o,
});
const rejected = async (g: GameSaveData, detail: RegExp) => {
  const r = await save(g);
  assert.equal(r.error, 'INVALID_TRADES');
  assert.match(r.detail, detail);
};

describe('guardado verificado', () => {
  it('acepta el ciclo normal: comprar, cierre parcial, cierre total', async () => {
    let g = buy(await create(), 'a', 1000.55, Date.now(), 37.13, 1.1743, 'EUR');
    assert.equal((await save(g)).ok, true);
    g = closePositionAt(await load(g.id), { tradeId: 'c1', positionId: 'pos_a', fraction: 0.25, price: 41.7, fx: 1.18, t: Date.now() })!;
    assert.equal((await save(g)).ok, true);
    g = closePositionAt(await load(g.id), { tradeId: 'c2', positionId: 'pos_a', fraction: 1, price: 12.3, fx: 1.18, t: Date.now() })!;
    assert.equal((await save(g)).ok, true);
    assert.equal((await load(g.id)).positions.length, 0);
  });
  it('acepta órdenes, dividendos, splits y cortos arruinados aplicados por el motor', async () => {
    const now = Date.now();
    const g0 = await create();
    // Partida con posiciones de hace una semana y una orden guardada
    let g = openPositionAt(buy(g0, 'a', 1000, now - 7 * DAY_MS), { uid: 'b', symbol: 'Y', name: 'Y', type: 'SHORT', currency: 'USD', amount: 500, price: 10, fx: 1, t: now - 7 * DAY_MS })!;
    g = addOrder(g, order({ createdAt: now - 6 * DAY_MS }))!;
    await db.query('update games set positions=$2, trade_history=$3, pending_orders=$4, cash_available=$5 where id=$1', [g.id, g.positions, g.tradeHistory, g.pendingOrders, g.cashAvailable]);
    const bar = (days: number, p: number) => ({ t: now - days * DAY_MS, open: p, high: p, low: p, close: p, volume: 1 });
    const m = { ...emptyMarketHistory(), daily: { X: [bar(8, 100), bar(5, 100), bar(3, 10)], Y: [bar(8, 10), bar(2, 25)] }, events: { X: { splits: [{ t: now - 3 * DAY_MS, ratio: 10 }], dividends: [{ t: now - 4 * DAY_MS, amount: 1.337 }] } } };
    const r = advanceGame(await load(g.id), m, now);
    assert.equal(r.changes, 6, 'orden + 2 dividendos + 2 splits + liquidación');
    assert.deepEqual(await save(r.game).then((x) => [x.ok, x.detail]), [true, undefined]);
  });
  it('rechaza dinero inventado, precios cambiados y operaciones con fecha pasada', async () => {
    const g = buy(await create(), 'a');
    assert.equal((await save(g)).ok, true);
    const s = await load(g.id);
    await rejected({ ...s, cashAvailable: s.cashAvailable + 5000 }, /saldo/);
    await rejected({ ...s, positions: [{ ...s.positions[0], shares: 1000 }] }, /posición/);
    await rejected({ ...s, positions: [] }, /número/);
    await rejected({ ...s, tradeHistory: [{ ...s.tradeHistory[0], entryPrice: 1 }] }, /modificado/);
    await rejected({ ...s, tradeHistory: [], positions: [], cashAvailable: 99999 }, /borrado/);
    await rejected(buy(s, 'b', 1000, Date.now() - 60 * MIN), /pasada/);
    const c = closePositionAt(s, { tradeId: 'c', positionId: 'pos_a', fraction: 1, price: 120, fx: 1, t: Date.now() })!;
    await rejected({ ...c, cashAvailable: c.cashAvailable + 800, tradeHistory: [{ ...c.tradeHistory[0], realizedPnL: 1000 }, c.tradeHistory[1]] }, /resultado/);
    assert.equal((await save(c)).ok, true, 'la buena sí entra');
  });
  it('rechaza órdenes con fecha pasada o cambiadas, y permite cancelarlas', async () => {
    const g = await create();
    await rejected(addOrder(g, order({ createdAt: Date.now() - DAY_MS }))!, /fecha pasada/);
    const trigger = { price: 90, dir: 'BELOW' as const, label: 'LIMIT' as const };
    assert.equal((await save(addOrder(g, order({ execution: 'TRIGGER', trigger }))!)).ok, true);
    const s = await load(g.id);
    await rejected({ ...s, pendingOrders: [{ ...s.pendingOrders[0], trigger: { ...trigger, price: 300 } }] }, /modificada/);
    assert.equal((await save(removeOrder(s, 'ord1')!)).ok, true);
    assert.equal((await load(g.id)).cashAvailable, 10000);
  });
  it('detecta cambios de otro dispositivo', async () => {
    const g = await create();
    assert.equal((await save({ ...g, watchlist: ['X'] })).ok, true);
    assert.equal((await save({ ...g, watchlist: ['Y'] })).error, 'CONFLICT');
    assert.deepEqual((await load(g.id)).watchlist, ['X']);
  });
  it('el reinicio borra el histórico y mueve el inicio', async () => {
    const g = buy(await create(), 'a');
    await save(g);
    await db.query(`update games set daily_history='[{"t":1,"v":2}]' where id=$1`, [g.id]);
    const r = await save(resetGame(await load(g.id), Date.now()));
    assert.equal(r.ok, true);
    const s = await load(g.id);
    assert.equal(s.dailyHistory.length, 0);
    assert.equal(s.startedAt, r.started_at);
    assert.equal(s.cashAvailable, 10000);
  });
  it('el PIN sigue protegiendo la partida', async () => {
    const g = await create();
    const pin = (await db.query<any>('select sg_set_pin($1, null, $2) as r', [g.id, '1234'])).rows[0].r;
    assert.equal(pin.ok, true);
    assert.equal((await save(await load(g.id))).error, 'UNAUTHORIZED');
  });
});

describe('corrección de ANT', () => {
  it('recalcula la compra a 111,50 y la partida sigue cuadrando', async () => {
    const g = await load('M29PSL');
    assert.equal(g.cashAvailable, 10574.26);
    const [a, b] = g.tradeHistory;
    assert.equal(a.entryPrice, 111.5);
    assert.ok(Math.abs(a.shares * a.entryPrice - 2000) < 1e-9);
    assert.ok(Math.abs(b.shares * b.exitPrice! - 2000 - b.realizedPnL!) < 1e-9);
    assert.deepEqual(g.equityHistory, [{ t: 1794090168904, v: 10000 }]);
    assert.equal((await save(buy(g, 'z'))).ok, true, 'se puede seguir jugando');
  });
});
