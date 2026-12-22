import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PositionView, TradeRecord } from '../src/types/market';
import { allocation, returnSince, tradeStats } from '../src/lib/stats';
import { formatCurrency } from '../src/services/marketApi';

const trade = (action: TradeRecord['action'], realizedPnL?: number) => ({ id: `${action}${realizedPnL}`, action, realizedPnL }) as TradeRecord;

describe('estadísticas', () => {
  it('sólo cuenta los cierres como operaciones, y los dividendos aparte', () => {
    const s = tradeStats([trade('OPEN_LONG'), trade('CLOSE_LONG', 100), trade('CLOSE_SHORT', -40), trade('CLOSE_LONG', 20), trade('DIVIDEND', 5), trade('SPLIT')]);
    assert.equal(s.closed, 3);
    assert.equal(s.realized, 80);
    assert.equal(s.dividends, 5);
    assert.equal(s.best!.realizedPnL, 100);
    assert.equal(s.worst!.realizedPnL, -40);
    assert.equal(s.averageWin, 60);
    assert.equal(s.averageLoss, -40);
  });
  it('sin operaciones no inventa nada', () => {
    const s = tradeStats([]);
    assert.deepEqual([s.best, s.worst, s.averageWin, s.winRate], [null, null, null, 0]);
  });
  it('el reparto suma 100% y agrupa el mismo valor', () => {
    const p = (symbol: string, currentValue: number) => ({ symbol, currentValue }) as PositionView;
    const a = allocation([p('A', 100), p('A', 200), p('B', 100), p('C', 50)], 500, 50, 2);
    assert.deepEqual(a.map((i) => i.label), ['A', 'Otras 2', 'Reservado en órdenes', 'Disponible']);
    assert.ok(Math.abs(a.reduce((acc, i) => acc + i.percent, 0) - 100) < 1e-9);
  });
  it('rentabilidad por periodo', () => {
    const h = [{ t: 10, v: 10000 }, { t: 20, v: 11000 }];
    assert.ok(Math.abs(returnSince(h, 10000, 12100, 25) - 10) < 1e-9);
    assert.equal(returnSince(h, 10000, 12000, null), 20);
    assert.equal(returnSince(h, 10000, 12000, 5), 20, 'empezó después: desde su capital inicial');
  });
  it('el dinero lleva céntimos; los precios pequeños, más decimales', () => {
    assert.equal(formatCurrency(0.6942), '$0.69');
    assert.equal(formatCurrency(0.6942, 'USD'), '$0.6942');
  });
});
