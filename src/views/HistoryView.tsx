import React, { useMemo } from 'react';
import { ArrowLeftRight, Coins, History, TrendingUp, TrendingDown } from 'lucide-react';
import { useTrading } from '../context/TradingContext';
import { TradeReason, TradeRecord } from '../types/market';
import { formatCurrency, formatPercent } from '../services/marketApi';
import { allocation, isClose as isCloseTrade, tradeStats } from '../lib/stats';
import { reservedCash } from '../lib/engine';

const signed = (v: number) => `${v > 0 ? '+' : ''}${formatCurrency(v)}`;
const tone = (v: number) => (v >= 0 ? 'text-ios-green' : 'text-ios-red');

const REASON_LABEL: Record<TradeReason, string> = {
  OPEN: 'a la apertura',
  FIRST_TRADE: 'al primer precio',
  LIMIT: 'al precio fijado',
  STOP_LOSS: 'por límite de pérdidas',
  TAKE_PROFIT: 'por objetivo',
  LIQUIDATION: 'por pérdida total',
};

const actionLabel = (t: TradeRecord) => {
  if (t.action === 'DIVIDEND') return 'Dividendo';
  if (t.action === 'SPLIT') return 'División de acciones';
  return `${isCloseTrade(t) ? 'Cierre' : 'Apertura'}${t.reason ? ` ${REASON_LABEL[t.reason]}` : ''}`;
};

const Tile: React.FC<{ label: string; value: string; detail?: string; color?: string }> = ({ label, value, detail, color }) => (
  <div className="p-3 bg-zinc-100 dark:bg-zinc-800/60 rounded-2xl min-w-0">
    <div className="text-xs text-zinc-500 dark:text-zinc-400 font-medium truncate">{label}</div>
    <div className={`text-base font-bold font-mono mt-0.5 truncate ${color ?? 'text-zinc-900 dark:text-zinc-50'}`}>{value}</div>
    {detail && <div className="text-[10px] text-zinc-500 dark:text-zinc-400 truncate">{detail}</div>}
  </div>
);

export const HistoryView: React.FC = () => {
  const { tradeHistory, positions, pendingOrders, cashAvailable } = useTrading();

  const stats = useMemo(() => tradeStats(tradeHistory), [tradeHistory]);
  const shares = useMemo(() => allocation(positions, cashAvailable, reservedCash({ pendingOrders })), [positions, cashAvailable, pendingOrders]);
  const largest = Math.max(1, ...shares.map((i) => i.percent));

  return (
    <div className="space-y-4 pb-20 max-w-md mx-auto px-4 pt-2">
      {/* Rendimiento */}
      <div className="bg-white dark:bg-ios-card-dark rounded-3xl p-5 border border-black/5 dark:border-white/5 shadow-ios">
        <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-400 mb-3">Rendimiento de tus operaciones</h2>
        <div className="grid grid-cols-2 gap-2.5">
          <Tile
            label="Tasa de acierto"
            value={stats.closed > 0 ? `${stats.winRate.toFixed(0)}%` : '—'}
            detail={stats.closed > 0 ? `${stats.wins} de ${stats.closed} cerradas` : 'Sin operaciones cerradas'}
          />
          <Tile label="Ganancia realizada" value={signed(stats.realized)} detail={`${stats.closed} operaciones cerradas`} color={tone(stats.realized)} />
          <Tile
            label="Mejor operación"
            value={stats.best ? signed(stats.best.realizedPnL || 0) : '—'}
            detail={stats.best ? `${stats.best.symbol} · ${formatPercent(stats.best.realizedPnLPercent || 0)}` : undefined}
            color={stats.best ? tone(stats.best.realizedPnL || 0) : undefined}
          />
          <Tile
            label="Peor operación"
            value={stats.worst ? signed(stats.worst.realizedPnL || 0) : '—'}
            detail={stats.worst ? `${stats.worst.symbol} · ${formatPercent(stats.worst.realizedPnLPercent || 0)}` : undefined}
            color={stats.worst ? tone(stats.worst.realizedPnL || 0) : undefined}
          />
          <Tile
            label="Ganancia media"
            value={stats.averageWin !== null ? signed(stats.averageWin) : '—'}
            detail={stats.averageLoss !== null ? `Pérdida media ${formatCurrency(stats.averageLoss)}` : 'Sin pérdidas'}
          />
          <Tile label="Dividendos" value={signed(stats.dividends)} detail="Total neto" />
        </div>
      </div>

      {/* Reparto de la cartera */}
      {positions.length > 0 && (
        <div className="bg-white dark:bg-ios-card-dark rounded-3xl p-5 border border-black/5 dark:border-white/5 shadow-ios">
          <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-400 mb-3">Reparto de tu patrimonio</h2>
          <ul className="space-y-2.5">
            {shares.map((item) => (
              <li key={item.key} title={`${item.label}: ${formatCurrency(item.value)} (${item.percent.toFixed(1)}%)`}>
                <div className="flex items-baseline justify-between text-xs mb-1">
                  <span className="font-semibold text-zinc-900 dark:text-zinc-50 truncate">{item.label}</span>
                  <span className="font-mono text-zinc-500 dark:text-zinc-400 shrink-0">
                    {formatCurrency(item.value)} · <span className="font-bold text-zinc-900 dark:text-zinc-50">{item.percent.toFixed(1)}%</span>
                  </span>
                </div>
                <div
                  className={`h-2 rounded-r ${item.isCash ? 'bg-zinc-400 dark:bg-zinc-500' : 'bg-ios-blue'}`}
                  style={{ width: `${Math.max(0.5, (item.percent / largest) * 100)}%` }}
                />
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Trades History List */}
      <div>
        <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-50 mb-2 px-1">
          Historial de operaciones ({tradeHistory.length})
        </h3>

        {tradeHistory.length > 0 ? (
          <div className="space-y-2.5">
            {tradeHistory.map((trade) => {
              const isEvent = trade.action === 'DIVIDEND' || trade.action === 'SPLIT';
              const isClose = isCloseTrade(trade);
              const isProfit = (trade.realizedPnL || 0) >= 0;
              const date = new Date(trade.timestamp);
              const dateFormatted = `${date.toLocaleDateString('es-ES', { month: 'short', day: 'numeric' })} ${date.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}`;

              return (
                <div
                  key={trade.id}
                  className="bg-white dark:bg-ios-card-dark rounded-2xl p-3.5 border border-black/5 dark:border-white/5 shadow-ios-sm flex items-center justify-between"
                >
                  {/* Left info */}
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`w-10 h-10 rounded-xl flex items-center justify-center font-bold text-xs shrink-0 ${
                        isEvent
                          ? 'bg-ios-blue/15 text-ios-blue'
                          : trade.type === 'LONG'
                          ? 'bg-ios-green/15 text-ios-green'
                          : 'bg-ios-orange/15 text-ios-orange'
                      }`}
                    >
                      {trade.action === 'DIVIDEND' ? (
                        <Coins className="w-5 h-5" />
                      ) : trade.action === 'SPLIT' ? (
                        <ArrowLeftRight className="w-5 h-5" />
                      ) : trade.type === 'LONG' ? (
                        <TrendingUp className="w-5 h-5" />
                      ) : (
                        <TrendingDown className="w-5 h-5" />
                      )}
                    </div>

                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold text-sm text-zinc-900 dark:text-zinc-50">
                          {trade.symbol}
                        </span>
                        <span
                          className={`text-[9px] font-bold px-1.5 py-0.2 rounded uppercase ${
                            trade.type === 'LONG'
                              ? 'bg-ios-green/15 text-ios-green'
                              : 'bg-ios-orange/15 text-ios-orange'
                          }`}
                        >
                          {trade.type === 'LONG' ? 'Largo' : 'Corto'}
                        </span>
                      </div>
                      <p className="text-[11px] text-zinc-400">
                        {actionLabel(trade)} · {dateFormatted}
                      </p>
                    </div>
                  </div>

                  {/* Right numbers */}
                  <div className="text-right shrink-0 pl-2">
                    {trade.action === 'SPLIT' ? (
                      <div>
                        <div className="font-mono font-semibold text-sm text-zinc-800 dark:text-zinc-200">x{Number((trade.ratio || 1).toFixed(4))}</div>
                        <div className="text-[10px] text-zinc-400 font-mono">{trade.shares.toFixed(3)} acc.</div>
                      </div>
                    ) : trade.action === 'DIVIDEND' ? (
                      <div>
                        <div className={`font-mono font-bold text-sm ${tone(trade.realizedPnL || 0)}`}>{signed(trade.realizedPnL || 0)}</div>
                        <div className="text-[10px] text-zinc-400 font-mono">{formatCurrency(trade.entryPrice, trade.currency || 'USD')} por acción</div>
                      </div>
                    ) : isClose ? (
                      <div>
                        <div
                          className={`font-mono font-bold text-sm ${
                            isProfit ? 'text-ios-green' : 'text-ios-red'
                          }`}
                        >
                          {isProfit ? '+' : ''}{formatCurrency(trade.realizedPnL || 0)}
                        </div>
                        <div className="text-[10px] text-zinc-400">
                          Retorno: {formatPercent(trade.realizedPnLPercent || 0)}
                        </div>
                      </div>
                    ) : (
                      <div>
                        <div className="font-mono font-semibold text-sm text-zinc-800 dark:text-zinc-200">
                          {formatCurrency(trade.investedAmount)}
                        </div>
                        <div className="text-[10px] text-zinc-400 font-mono">
                          a {formatCurrency(trade.entryPrice, trade.currency || 'USD')}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="rounded-3xl border border-dashed border-zinc-300 dark:border-zinc-800 p-8 text-center bg-white/50 dark:bg-zinc-900/30">
            <div className="w-12 h-12 rounded-2xl bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center mx-auto text-zinc-400 mb-3">
              <History className="w-6 h-6" />
            </div>
            <h3 className="text-sm font-bold text-zinc-800 dark:text-zinc-200">
              No hay movimientos todavía
            </h3>
            <p className="text-xs text-zinc-400 mt-1 max-w-xs mx-auto">
              Tus operaciones de compra en largo y venta en corto se guardarán aquí automáticamente.
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
