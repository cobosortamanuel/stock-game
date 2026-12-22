import React, { useState, useEffect } from 'react';
import { X, TrendingUp, TrendingDown, ShieldAlert, CheckCircle2 } from 'lucide-react';
import { StockQuote, PositionType } from '../../types/market';
import { useTrading } from '../../context/TradingContext';
import { executionMode, formatCurrency, formatPercent } from '../../services/marketApi';
import { getFxRate } from '../../lib/portfolio';
import { SegmentedControl } from './SegmentedControl';

interface TradeModalProps {
  quote: StockQuote;
  isOpen: boolean;
  onClose: () => void;
  defaultType?: PositionType;
}

export const TradeModal: React.FC<TradeModalProps> = ({
  quote: initialQuote,
  isOpen,
  onClose,
  defaultType = 'LONG',
}) => {
  const { cashAvailable, openPosition, liveQuotes, fxRates, ensureQuotes, autoOrdersEnabled } = useTrading();
  const [positionType, setPositionType] = useState<PositionType>(defaultType);
  const [amount, setAmount] = useState<string>('1000');
  const [atPrice, setAtPrice] = useState(false);
  const [limitText, setLimitText] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ success: boolean; message: string } | null>(null);

  useEffect(() => {
    setPositionType(defaultType);
    setFeedback(null);
    setAtPrice(false);
    setLimitText('');
  }, [defaultType, isOpen]);

  // Mientras está abierta, mantener el precio al día
  useEffect(() => {
    if (!isOpen) return;
    ensureQuotes([initialQuote.symbol], 10_000);
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') ensureQuotes([initialQuote.symbol], 10_000);
    }, 12_000);
    return () => clearInterval(interval);
  }, [isOpen, initialQuote.symbol, ensureQuotes]);

  // Usar la cotización más reciente disponible
  const live = liveQuotes[initialQuote.symbol];
  const quote = live && live.fetchedAt > (initialQuote.fetchedAt || 0) ? live : initialQuote;
  const fx = getFxRate(quote.currency, fxRates);
  const isForeign = quote.currency !== 'USD';
  const mode = executionMode(quote);
  // El tipo de cambio sólo hace falta para operar ya; las órdenes usan el del momento en que se ejecutan
  const isScheduled = mode !== 'NOW' || atPrice;

  if (!isOpen) return null;

  const numAmount = parseFloat(amount) || 0;
  const price = quote.price;
  const limitPrice = parseFloat(limitText.replace(',', '.')) || 0;
  const estimatedShares = numAmount > 0 && fx ? numAmount / ((atPrice && limitPrice > 0 ? limitPrice : price) * fx) : 0;
  const isAffordable =
    numAmount > 0 && numAmount <= cashAvailable + 0.005 && (!!fx || isScheduled) && (!atPrice || (limitPrice > 0 && limitPrice !== price));

  const handlePercentageSelect = (pct: number) => {
    const calculated = (cashAvailable * pct) / 100;
    setAmount((Math.floor(calculated * 100) / 100).toString());
  };

  const handleExecuteTrade = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!isAffordable || isBusy) return;
    setIsBusy(true);
    setFeedback(null);
    try {
      const res = await openPosition(quote, numAmount, positionType, atPrice ? limitPrice : undefined);
      setFeedback(res);
      if (res.success) setTimeout(onClose, 1500);
    } finally {
      setIsBusy(false);
    }
  };

  const verb = positionType === 'LONG' ? 'compra' : 'venta en corto';
  const buttonLabel = isBusy
    ? 'Comprobando el precio…'
    : numAmount > cashAvailable + 0.005
    ? 'Saldo insuficiente'
    : atPrice && !(limitPrice > 0)
    ? 'Indica el precio'
    : !fx && !isScheduled
    ? 'Cargando tipo de cambio…'
    : isScheduled
    ? `Programar ${verb} · ${formatCurrency(numAmount)}`
    : positionType === 'LONG'
    ? `Comprar por ${formatCurrency(numAmount)}`
    : `Vender en corto por ${formatCurrency(numAmount)}`;
  const canExecute = isAffordable && !isBusy && !feedback?.success;

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center animate-fadeIn">
      {/* Backdrop tap to close */}
      <div 
        className="absolute inset-0 bg-black/60 backdrop-blur-sm transition-opacity" 
        onClick={onClose} 
      />

      {/* Bottom Sheet Card with strict z-10 and stopPropagation */}
      <div 
        onClick={(e) => e.stopPropagation()}
        className="relative z-10 w-full max-w-md bg-gradient-to-b from-white to-zinc-50 dark:from-zinc-900 dark:to-zinc-950 rounded-t-3xl sm:rounded-3xl p-5 border border-black/10 dark:border-white/10 shadow-ios-sheet animate-slideUp sm:animate-scaleUp max-h-[90vh] overflow-y-auto"
      >
        {/* iOS Handle Indicator */}
        <div className="w-12 h-1.5 rounded-full bg-zinc-300 dark:bg-zinc-700 mx-auto mb-4 sm:hidden" />

        {/* Header */}
        <div className="flex items-start justify-between pb-3 border-b border-black/5 dark:border-white/10">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-xl font-bold text-zinc-900 dark:text-zinc-50">
                {quote.symbol}
              </h2>
              <span className="text-xs px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 font-semibold">
                {quote.exchange}
              </span>
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5 truncate max-w-[200px] sm:max-w-[280px]">
              {quote.name}
            </p>
          </div>

          <div className="flex items-center gap-3">
            <div className="text-right">
              <div className="font-mono font-bold text-base text-zinc-900 dark:text-zinc-50">
                {formatCurrency(quote.price, quote.currency)}
              </div>
              <div className={`text-xs font-semibold ${quote.change >= 0 ? 'text-ios-green' : 'text-ios-red'}`}>
                {quote.change >= 0 ? '+' : ''}{formatCurrency(quote.change, quote.currency)} ({formatPercent(quote.changePercent)})
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="w-8 h-8 rounded-full bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 ios-active"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Order Type Selector: LONG vs SHORT */}
        <div className="mt-4 grid grid-cols-2 gap-2 p-1.5 bg-zinc-100 dark:bg-zinc-800/90 rounded-2xl border border-black/5 dark:border-white/5">
          {/* LONG / A FAVOR */}
          <button
            type="button"
            onClick={() => setPositionType('LONG')}
            className={`py-3 px-2 rounded-xl flex flex-col items-center justify-center transition-all ios-active ${
              positionType === 'LONG'
                ? 'bg-ios-green text-white shadow-md font-bold'
                : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 font-medium'
            }`}
          >
            <div className="flex items-center gap-1.5 text-xs sm:text-sm">
              <TrendingUp className="w-4 h-4 shrink-0" />
              <span className="truncate">Comprar</span>
            </div>
            <span className={`text-[10px] mt-0.5 ${positionType === 'LONG' ? 'text-white/80' : 'text-zinc-400'}`}>
              Ganas si sube
            </span>
          </button>

          {/* SHORT / EN CORTO */}
          <button
            type="button"
            onClick={() => setPositionType('SHORT')}
            className={`py-3 px-2 rounded-xl flex flex-col items-center justify-center transition-all ios-active ${
              positionType === 'SHORT'
                ? 'bg-ios-orange text-white shadow-md font-bold'
                : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 font-medium'
            }`}
          >
            <div className="flex items-center gap-1.5 text-xs sm:text-sm">
              <TrendingDown className="w-4 h-4 shrink-0" />
              <span className="truncate">Vender en corto</span>
            </div>
            <span className={`text-[10px] mt-0.5 ${positionType === 'SHORT' ? 'text-white/80' : 'text-zinc-400'}`}>
              Ganas si baja
            </span>
          </button>
        </div>

        {/* Amount Input */}
        <div className="mt-4">
          <div className="flex items-center justify-between text-xs mb-1.5">
            <span className="text-zinc-500 dark:text-zinc-400 font-medium">Importe a invertir (USD):</span>
            <span className="text-zinc-600 dark:text-zinc-300 font-mono">
              Disponible: <strong className="text-zinc-900 dark:text-zinc-100">{formatCurrency(cashAvailable)}</strong>
            </span>
          </div>

          <div className="relative rounded-2xl bg-zinc-100 dark:bg-zinc-800/80 border border-black/5 dark:border-white/10 p-3.5 flex items-center justify-between">
            <span className="text-xl font-bold font-mono text-zinc-400">$</span>
            <input
              type="number"
              min="1"
              max={cashAvailable}
              step="10"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0.00"
              className="w-full bg-transparent text-right font-mono font-bold text-2xl text-zinc-900 dark:text-zinc-50 focus:outline-none"
            />
          </div>

          {/* Quick Percentages */}
          <div className="grid grid-cols-4 gap-2 mt-2">
            {[25, 50, 75, 100].map((pct) => (
              <button
                key={pct}
                type="button"
                onClick={() => handlePercentageSelect(pct)}
                className="py-2 rounded-xl bg-zinc-100 dark:bg-zinc-800 text-xs font-semibold text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 ios-active"
              >
                {pct === 100 ? 'MAX' : `${pct}%`}
              </button>
            ))}
          </div>
        </div>

        {/* Cuándo se ejecuta (órdenes automáticas, se activan en Ajustes) */}
        {autoOrdersEnabled && (
          <div className="mt-4 space-y-2">
            <SegmentedControl<'NOW' | 'PRICE'>
              options={[
                { label: mode === 'NOW' ? 'Ahora' : 'Cuando abra', value: 'NOW' },
                { label: 'A un precio', value: 'PRICE' },
              ]}
              value={atPrice ? 'PRICE' : 'NOW'}
              onChange={(v) => {
                setAtPrice(v === 'PRICE');
                setFeedback(null);
              }}
              size="sm"
            />
            {atPrice && (
              <div className="rounded-2xl bg-zinc-100 dark:bg-zinc-800/80 border border-black/5 dark:border-white/10 px-3.5 py-2.5 flex items-center justify-between gap-2">
                <span className="text-xs text-zinc-500 dark:text-zinc-400 shrink-0">Precio ({quote.currency})</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={limitText}
                  onChange={(e) => setLimitText(e.target.value.replace(/[^\d.,]/g, ''))}
                  placeholder={String(price)}
                  aria-label="Precio al que ejecutar la orden"
                  className="w-full bg-transparent text-right font-mono font-bold text-lg text-zinc-900 dark:text-zinc-50 focus:outline-none"
                />
              </div>
            )}
          </div>
        )}

        {/* Position Summary Card */}
        <div className="mt-4 p-3.5 bg-zinc-50 dark:bg-zinc-800/50 rounded-2xl border border-black/5 dark:border-white/5 space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-zinc-500 dark:text-zinc-400">Acciones (estimado):</span>
            <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
              {estimatedShares.toFixed(4)} {quote.symbol}
            </span>
          </div>

          <div className="flex items-center justify-between">
            <span className="text-zinc-500 dark:text-zinc-400">{isScheduled ? 'Precio actual (orientativo):' : 'Precio de ejecución:'}</span>
            <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
              {formatCurrency(price, quote.currency)}
            </span>
          </div>

          {isForeign && (
            <div className="flex items-center justify-between">
              <span className="text-zinc-500 dark:text-zinc-400">Tipo de cambio:</span>
              <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                {fx ? `1 ${quote.currency} = ${fx.toFixed(4)} USD` : 'Cargando…'}
              </span>
            </div>
          )}

          <div className="flex items-center justify-between">
            <span className="text-zinc-500 dark:text-zinc-400">Tipo de operación:</span>
            <span className={`font-semibold ${positionType === 'LONG' ? 'text-ios-green' : 'text-ios-orange'}`}>
              {positionType === 'LONG' ? 'Compra (largo)' : 'Venta en corto'}
            </span>
          </div>
        </div>

        {isScheduled && (
          <div className="mt-3 p-2.5 rounded-xl bg-zinc-100 dark:bg-zinc-800/80 text-[11px] text-zinc-500 dark:text-zinc-400">
            {atPrice ? (
              limitPrice > 0 && limitPrice !== price ? (
                <>
                  La {verb} se hará sola cuando el precio <strong>{limitPrice < price ? 'baje' : 'suba'} a {formatCurrency(limitPrice, quote.currency)}</strong>, aunque tengas la app cerrada.
                </>
              ) : (
                <>Pon un precio más bajo o más alto que el actual: la {verb} se hará sola al llegar a él.</>
              )
            ) : mode === 'OPEN' ? (
              <>
                El mercado está cerrado. Tu orden se ejecutará al <strong>precio de apertura</strong> de la próxima sesión.
              </>
            ) : (
              <>
                Todavía no hay un precio negociado al que operar. Tu orden se ejecutará al <strong>primer precio real</strong> en cuanto se negocie.
              </>
            )}{' '}
            El dinero queda reservado hasta entonces. La verás en Mercados, en el botón del reloj.
          </div>
        )}

        {/* Feedback Alert */}
        {feedback && (
          <div
            className={`mt-4 p-3 rounded-xl text-xs font-medium flex items-center gap-2 ${
              feedback.success
                ? 'bg-ios-green/15 text-ios-green border border-ios-green/30'
                : 'bg-ios-red/15 text-ios-red border border-ios-red/30'
            }`}
          >
            {feedback.success ? <CheckCircle2 className="w-4 h-4" /> : <ShieldAlert className="w-4 h-4" />}
            {feedback.message}
          </div>
        )}

        {/* Execute Button */}
        <div className="mt-5">
          <button
            type="button"
            onClick={handleExecuteTrade}
            disabled={!canExecute}
            className={`w-full py-4 rounded-2xl font-bold text-sm tracking-wide shadow-lg ios-active transition-all ${
              !canExecute
                ? 'bg-zinc-300 dark:bg-zinc-700 text-zinc-500 cursor-not-allowed'
                : positionType === 'LONG'
                ? 'bg-ios-green text-white hover:bg-emerald-600 active:scale-[0.98]'
                : 'bg-ios-orange text-white hover:bg-amber-600 active:scale-[0.98]'
            }`}
          >
            {buttonLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
