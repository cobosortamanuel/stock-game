import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { ArrowLeft, Star, TrendingUp, TrendingDown, Loader2, Clock, ShieldAlert, RefreshCw } from 'lucide-react';
import { StockQuote, ChartPoint, TimeRange, PositionType } from '../types/market';
import { fetchStockData, formatCurrency, formatPercent, getMarketStatus } from '../services/marketApi';
import { StockChart } from '../components/common/StockChart';
import { TradeModal } from '../components/common/TradeModal';
import { useTrading } from '../context/TradingContext';
import { MarketStatusBadge } from '../components/common/MarketStatusBadge';
import { ClosePositionControl } from '../components/common/ClosePositionControl';

interface StockDetailViewProps {
  symbol: string;
  onBack: () => void;
}

export const StockDetailView: React.FC<StockDetailViewProps> = ({
  symbol,
  onBack,
}) => {
  const { watchlist, toggleWatchlist, positions, liveQuotes, ensureQuotes, mergeQuote } = useTrading();
  const [timeRange, setTimeRange] = useState<TimeRange>('1D');
  const [loadedQuote, setQuote] = useState<StockQuote | null>(null);
  const [chartData, setChartData] = useState<ChartPoint[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [hasError, setHasError] = useState<boolean>(false);
  const [tradeModalOpen, setTradeModalOpen] = useState<boolean>(false);
  const [tradeType, setTradeType] = useState<PositionType>('LONG');

  const isFavorited = watchlist.includes(symbol);
  const userPositions = positions.filter((p) => p.symbol === symbol);

  // El precio más reciente de los dos: el de la gráfica o el que se refresca solo
  const live = liveQuotes[symbol];
  const quote = loadedQuote && live && live.fetchedAt > loadedQuote.fetchedAt ? live : loadedQuote;

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setHasError(false);
    try {
      const res = await fetchStockData(symbol, timeRange);
      if (res && res.quote) {
        setQuote(res.quote);
        setChartData(res.chart);
        mergeQuote(res.quote);
        setHasError(false);
      } else {
        setQuote(null);
        setChartData([]);
        setHasError(true);
      }
    } catch {
      setHasError(true);
    } finally {
      setIsLoading(false);
    }
  }, [symbol, timeRange, mergeQuote]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Precio en vivo cada 15 s y gráfica cada minuto, mientras se está mirando
  useEffect(() => {
    let cancelled = false;
    const visible = () => document.visibilityState === 'visible';
    const quoteTimer = setInterval(() => visible() && ensureQuotes([symbol], 12_000), 15_000);
    const chartTimer = setInterval(async () => {
      if (!visible() || !['1H', '1D'].includes(timeRange)) return;
      const res = await fetchStockData(symbol, timeRange).catch(() => null);
      if (!cancelled && res) setChartData(res.chart);
    }, 61_000);
    return () => {
      cancelled = true;
      clearInterval(quoteTimer);
      clearInterval(chartTimer);
    };
  }, [symbol, timeRange, ensureQuotes]);

  // El último punto de la gráfica es el precio en vivo
  const chart = useMemo<ChartPoint[]>(() => {
    const last = chartData[chartData.length - 1];
    if (!quote || !last) return chartData;
    const t = quote.marketTime ?? quote.fetchedAt;
    if (getMarketStatus(quote) === 'CLOSED' || t <= last.timestamp) return chartData;
    const time = new Date(t).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    return [...chartData, { timestamp: t, dateStr: time, price: quote.price }];
  }, [chartData, quote]);

  const handleOpenTrade = (type: PositionType) => {
    if (!quote) return;
    setTradeType(type);
    setTradeModalOpen(true);
  };

  const isPositive = quote ? quote.change >= 0 : true;

  return (
    <div className="pb-36 max-w-md mx-auto px-4 pt-2 animate-fadeIn">
      {/* Top Bar with Back and Actions */}
      <div className="flex items-center justify-between mb-3">
        <button
          type="button"
          onClick={onBack}
          className="flex items-center gap-1 text-sm font-semibold text-ios-blue ios-active -ml-1 py-1.5 px-2.5 rounded-xl hover:bg-zinc-200/50 dark:hover:bg-zinc-800/50"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Volver</span>
        </button>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => toggleWatchlist(symbol)}
            className="w-9 h-9 rounded-full bg-white dark:bg-zinc-800 border border-black/5 dark:border-white/5 flex items-center justify-center text-zinc-500 hover:text-amber-400 ios-active shadow-sm"
          >
            <Star className={`w-4 h-4 ${isFavorited ? 'fill-amber-400 text-amber-400' : ''}`} />
          </button>
        </div>
      </div>

      {/* Stock Identity Header */}
      <div className="mb-4">
        <div className="flex items-center gap-2">
          <h1 className="text-2xl font-black tracking-tight text-zinc-900 dark:text-zinc-50">
            {symbol}
          </h1>
          <span className="text-xs px-2 py-0.5 rounded-full bg-zinc-200/80 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 font-semibold">
            {quote?.exchange || '…'}
          </span>
        </div>
        <p className="text-xs text-zinc-500 dark:text-zinc-400 font-medium">
          {quote?.name || (isLoading ? 'Cargando…' : symbol)}
        </p>
        <div className="mt-1">{quote && <MarketStatusBadge quote={quote} />}</div>
      </div>

      {/* Interactive Chart Section or Error */}
      {hasError && !isLoading ? (
        <div className="bg-white dark:bg-zinc-900 rounded-3xl p-8 border border-black/5 dark:border-white/5 shadow-ios text-center space-y-3">
          <div className="w-12 h-12 rounded-full bg-ios-orange/15 text-ios-orange flex items-center justify-center mx-auto">
            <ShieldAlert className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-50">
              Símbolo no encontrado en los mercados
            </h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1 max-w-xs mx-auto leading-relaxed">
              No se ha encontrado cotización para "{symbol}". Comprueba que el ticker sea correcto o vuelve a la lista de mercados.
            </p>
          </div>
          <div className="flex items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={onBack}
              className="py-2.5 px-4 rounded-2xl bg-zinc-200 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 text-xs font-bold shadow-sm ios-active"
            >
              Volver a Mercados
            </button>
            <button
              type="button"
              onClick={loadData}
              className="py-2.5 px-4 rounded-2xl bg-ios-blue text-white text-xs font-bold shadow-md ios-active inline-flex items-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Reintentar</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="bg-gradient-to-b from-white to-zinc-50 dark:from-zinc-900 dark:to-zinc-950 rounded-3xl p-4 border border-black/5 dark:border-white/10 shadow-ios">
          {!isLoading && chartData.length === 0 && quote ? (
            <div className="h-[200px] flex flex-col items-center justify-center text-center gap-1.5 px-6">
              <Clock className="w-6 h-6 text-ios-orange" />
              <span className="text-sm font-bold text-zinc-900 dark:text-zinc-50">Todavía no ha empezado a cotizar</span>
              <span className="text-xs text-zinc-500 dark:text-zinc-400">
                Puedes dejar la compra programada: se hará al primer precio que se negocie.
              </span>
            </div>
          ) : isLoading && chartData.length === 0 ? (
            <div className="h-[280px] flex flex-col items-center justify-center text-zinc-400 gap-2">
              <Loader2 className="w-7 h-7 animate-spin text-ios-blue" />
              <span className="text-xs font-medium">Conectando con cotizaciones oficiales...</span>
            </div>
          ) : (
            <StockChart
              data={chart}
              timeRange={timeRange}
              onTimeRangeChange={(r) => setTimeRange(r)}
              isPositive={isPositive}
              height={230}
              showTimeSelector={true}
              positions={userPositions}
              currency={quote?.currency}
              basePrice={timeRange === '1D' && quote ? quote.prevClose : undefined}
            />
          )}
        </div>
      )}

      {/* Active Positions in this asset */}
      {userPositions.length > 0 && (
        <div className="mt-4 space-y-3">
          <div className="flex items-center justify-between px-1">
            <span className="text-xs font-bold uppercase tracking-wider text-zinc-400">
              Tus posiciones en {symbol} ({userPositions.length})
            </span>
          </div>

          {userPositions.map((pos) => {
            const isLong = pos.type === 'LONG';
            const isProfitable = pos.unrealizedPnL >= 0;
            const openedDate = new Date(pos.openedAt);
            const dateFormatted = `${openedDate.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' })} · ${openedDate.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}`;

            return (
              <div
                key={pos.id}
                className="p-4 bg-gradient-to-b from-white to-zinc-50 dark:from-zinc-900 dark:to-zinc-950 rounded-3xl border border-black/5 dark:border-white/10 shadow-ios-sm space-y-3"
              >
                {/* Header: Type Badge, Opened Time, PnL */}
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-2">
                    <span
                      className={`px-2.5 py-1 rounded-xl text-xs font-bold font-mono tracking-wide shadow-sm flex items-center gap-1 ${
                        isLong
                          ? 'bg-ios-green/15 text-ios-green border border-ios-green/30'
                          : 'bg-ios-orange/15 text-ios-orange border border-ios-orange/30'
                      }`}
                    >
                      {isLong ? <TrendingUp className="w-3.5 h-3.5" /> : <TrendingDown className="w-3.5 h-3.5" />}
                      {isLong ? 'LARGO' : 'CORTO'}
                    </span>
                    <span className="text-[11px] text-zinc-500 dark:text-zinc-400 font-medium flex items-center gap-1">
                      <Clock className="w-3 h-3 text-zinc-400" />
                      {dateFormatted}
                    </span>
                  </div>

                  <div className="text-right">
                    <div
                      className={`text-sm font-bold font-mono ${
                        isProfitable ? 'text-ios-green' : 'text-ios-red'
                      }`}
                    >
                      {isProfitable ? '+' : ''}{formatCurrency(pos.unrealizedPnL)}
                    </div>
                    <div
                      className={`text-[11px] font-semibold font-mono ${
                        isProfitable ? 'text-ios-green' : 'text-ios-red'
                      }`}
                    >
                      {formatPercent(pos.unrealizedPnLPercent)}
                    </div>
                  </div>
                </div>

                {/* 4-Grid of Key Details */}
                <div className="grid grid-cols-2 gap-1.5 pt-2 border-t border-black/5 dark:border-white/5 text-xs">
                  <div className="p-2.5 rounded-2xl bg-zinc-50 dark:bg-zinc-800/50">
                    <span className="text-[10px] text-zinc-400 uppercase font-medium block">
                      Entrada
                    </span>
                    <span className="font-mono font-bold text-zinc-900 dark:text-zinc-100">
                      {formatCurrency(pos.entryPrice, pos.currency)}
                    </span>
                  </div>

                  <div className="p-2.5 rounded-2xl bg-zinc-50 dark:bg-zinc-800/50">
                    <span className="text-[10px] text-zinc-400 uppercase font-medium block">
                      Precio actual
                    </span>
                    <span className="font-mono font-bold text-zinc-900 dark:text-zinc-100">
                      {pos.hasPrice ? formatCurrency(pos.currentPrice, pos.currency) : '—'}
                    </span>
                  </div>

                  <div className="p-2.5 rounded-2xl bg-zinc-50 dark:bg-zinc-800/50">
                    <span className="text-[10px] text-zinc-400 uppercase font-medium block">
                      Invertido
                    </span>
                    <span className="font-mono font-bold text-zinc-900 dark:text-zinc-100">
                      {formatCurrency(pos.investedAmount)}
                    </span>
                  </div>

                  <div className="p-2.5 rounded-2xl bg-zinc-50 dark:bg-zinc-800/50">
                    <span className="text-[10px] text-zinc-400 uppercase font-medium block">
                      Valor ({pos.shares.toFixed(3)} acc.)
                    </span>
                    <span className="font-mono font-bold text-zinc-900 dark:text-zinc-100">
                      {formatCurrency(pos.currentValue)}
                    </span>
                  </div>
                </div>

                <ClosePositionControl
                  position={pos}
                  quote={quote ?? undefined}
                />
              </div>
            );
          })}
        </div>
      )}

      {/* Financial Key Statistics Grid */}
      {quote && (
        <div className="mt-4 bg-gradient-to-b from-white to-zinc-50 dark:from-zinc-900 dark:to-zinc-950 rounded-3xl p-5 border border-black/5 dark:border-white/10 shadow-ios-sm">
          <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400 mb-3">
            Datos del mercado
          </h3>

          <div className="grid grid-cols-2 gap-y-3.5 gap-x-4 text-xs">
            <div className="flex items-center justify-between pb-2 border-b border-black/5 dark:border-white/5">
              <span className="text-zinc-500 dark:text-zinc-400">Apertura</span>
              <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                {quote.open ? formatCurrency(quote.open, quote.currency) : '-'}
              </span>
            </div>

            <div className="flex items-center justify-between pb-2 border-b border-black/5 dark:border-white/5">
              <span className="text-zinc-500 dark:text-zinc-400">Cierre ant.</span>
              <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                {quote.prevClose ? formatCurrency(quote.prevClose, quote.currency) : '-'}
              </span>
            </div>

            <div className="flex items-center justify-between pb-2 border-b border-black/5 dark:border-white/5">
              <span className="text-zinc-500 dark:text-zinc-400">Máx. día</span>
              <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                {quote.high ? formatCurrency(quote.high, quote.currency) : '-'}
              </span>
            </div>

            <div className="flex items-center justify-between pb-2 border-b border-black/5 dark:border-white/5">
              <span className="text-zinc-500 dark:text-zinc-400">Mín. día</span>
              <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                {quote.low ? formatCurrency(quote.low, quote.currency) : '-'}
              </span>
            </div>

            <div className="flex items-center justify-between pb-2 border-b border-black/5 dark:border-white/5">
              <span className="text-zinc-500 dark:text-zinc-400">Máx. 52 sem.</span>
              <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                {quote.week52High ? formatCurrency(quote.week52High, quote.currency) : '-'}
              </span>
            </div>

            <div className="flex items-center justify-between pb-2 border-b border-black/5 dark:border-white/5">
              <span className="text-zinc-500 dark:text-zinc-400">Mín. 52 sem.</span>
              <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                {quote.week52Low ? formatCurrency(quote.week52Low, quote.currency) : '-'}
              </span>
            </div>

            <div className="flex items-center justify-between">
              <span className="text-zinc-500 dark:text-zinc-400">Volumen</span>
              <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                {quote.volume || 'N/A'}
              </span>
            </div>

            <div className="flex items-center justify-between">
              <span className="text-zinc-500 dark:text-zinc-400">Capitalización</span>
              <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                {quote.marketCap || 'N/A'}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Fixed Clean Bottom Action Bar for Long and Short */}
      {quote && (
        <div className="fixed bottom-0 left-0 right-0 z-30 pb-safe pt-2.5 px-4 ios-glass-bar border-t border-black/10 dark:border-white/15 shadow-ios-sheet">
          <div className="max-w-md mx-auto grid grid-cols-2 gap-3 mb-1.5">
            {/* Vender en corto */}
            <button
              type="button"
              onClick={() => handleOpenTrade('SHORT')}
              className="py-3 px-3 rounded-2xl bg-ios-orange text-white font-bold text-xs sm:text-sm flex items-center justify-center gap-1.5 shadow-md ios-active hover:bg-amber-600 active:scale-95 transition-all"
            >
              <TrendingDown className="w-4 h-4 shrink-0" />
              <span>Vender en corto</span>
            </button>

            {/* Comprar (largo) */}
            <button
              type="button"
              onClick={() => handleOpenTrade('LONG')}
              className="py-3 px-3 rounded-2xl bg-ios-green text-white font-bold text-xs sm:text-sm flex items-center justify-center gap-1.5 shadow-md ios-active hover:bg-emerald-600 active:scale-95 transition-all"
            >
              <TrendingUp className="w-4 h-4 shrink-0" />
              <span>Comprar</span>
            </button>
          </div>
        </div>
      )}

      {/* Trade Modal */}
      {quote && (
        <TradeModal
          quote={quote}
          isOpen={tradeModalOpen}
          onClose={() => setTradeModalOpen(false)}
          defaultType={tradeType}
        />
      )}
    </div>
  );
};
