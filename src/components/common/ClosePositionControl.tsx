import React, { useState } from 'react';
import { Clock, Loader2, Target, X } from 'lucide-react';
import { PositionView, StockQuote } from '../../types/market';
import { useTrading } from '../../context/TradingContext';
import { executionMode, formatCurrency } from '../../services/marketApi';

interface ClosePositionControlProps {
  position: PositionView;
  /** Cotización actual: decide si se cierra ya o se programa */
  quote?: StockQuote;
  /** Botón secundario a la izquierda (p. ej. "Ver gráfica") */
  leading?: React.ReactNode;
}

type Result = { success: boolean; message: string };
type AutoLabel = 'STOP_LOSS' | 'TAKE_PROFIT';

const FRACTIONS = [25, 50, 75, 100];
const AUTO_PRESETS: Record<AutoLabel, number[]> = { STOP_LOSS: [5, 10, 20], TAKE_PROFIT: [10, 20, 50] };
const AUTO_TITLE: Record<AutoLabel, string> = { STOP_LOSS: 'Limitar pérdidas', TAKE_PROFIT: 'Recoger ganancias' };

/** Cierre automático de una posición al llegar a un precio. */
const AutoCloseRow: React.FC<{ position: PositionView; label: AutoLabel }> = ({ position, label }) => {
  const { pendingOrders, setAutoClose, cancelOrder } = useTrading();
  const [text, setText] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const existing = pendingOrders.find((o) => o.positionId === position.id && o.trigger?.label === label);
  const currency = position.currency || 'USD';
  // Un largo pierde si baja; un corto, si sube
  const sign = (label === 'STOP_LOSS') === (position.type === 'LONG') ? -1 : 1;

  const run = async (action: () => Promise<Result>) => {
    setIsBusy(true);
    setResult(null);
    try {
      const res = await action();
      setResult(res);
      if (res.success) setText('');
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <div className="p-2.5 rounded-2xl bg-zinc-100/80 dark:bg-zinc-800/60 space-y-2">
      <div className="flex items-center justify-between text-[11px]">
        <span className="font-semibold text-zinc-600 dark:text-zinc-300">{AUTO_TITLE[label]}</span>
        {existing && (
          <span className="flex items-center gap-2">
            <span className="font-mono font-bold text-zinc-900 dark:text-zinc-50">
              Si {existing.trigger!.dir === 'BELOW' ? 'baja' : 'sube'} a {formatCurrency(existing.trigger!.price, currency)}
            </span>
            <button type="button" disabled={isBusy} onClick={() => run(() => cancelOrder(existing.id))} className="font-semibold text-ios-red ios-active">
              Quitar
            </button>
          </span>
        )}
      </div>
      {!existing && (
        <div className="flex items-center gap-1.5">
          {AUTO_PRESETS[label].map((pct) => (
            <button
              key={pct}
              type="button"
              disabled={!position.hasPrice}
              onClick={() => setText(String(Number((position.currentPrice * (1 + (sign * pct) / 100)).toPrecision(6))))}
              className="py-1.5 px-2 rounded-lg bg-white dark:bg-zinc-900 text-[11px] font-semibold text-zinc-600 dark:text-zinc-300 ios-active shrink-0"
            >
              {sign > 0 ? '+' : '−'}
              {pct}%
            </button>
          ))}
          <input
            type="text"
            inputMode="decimal"
            value={text}
            onChange={(e) => setText(e.target.value.replace(/[^\d.,]/g, ''))}
            placeholder={`Precio ${currency}`}
            aria-label={`${AUTO_TITLE[label]}: precio`}
            className="flex-1 min-w-0 px-2 py-1.5 rounded-lg bg-white dark:bg-zinc-900 text-right text-xs font-mono font-semibold text-zinc-900 dark:text-zinc-50 focus:outline-none focus:ring-2 focus:ring-ios-blue"
          />
          <button
            type="button"
            disabled={isBusy || !text}
            onClick={() => run(() => setAutoClose(position.id, label, parseFloat(text.replace(',', '.')) || 0))}
            className="py-1.5 px-2.5 rounded-lg bg-ios-blue text-white text-[11px] font-bold ios-active disabled:opacity-40 shrink-0"
          >
            {isBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Poner'}
          </button>
        </div>
      )}
      {result && <p className={`text-[11px] font-medium ${result.success ? 'text-ios-green' : 'text-ios-red'}`}>{result.message}</p>}
    </div>
  );
};

/** Botón de cierre con selección de porcentaje (total o parcial) y, si están activadas, órdenes automáticas. */
export const ClosePositionControl: React.FC<ClosePositionControlProps> = ({ position, quote, leading }) => {
  const { closePosition, pendingOrders, autoOrdersEnabled } = useTrading();
  const [panel, setPanel] = useState<null | 'close' | 'auto'>(null);
  const [percent, setPercent] = useState(100);
  const [isBusy, setIsBusy] = useState(false);
  const [message, setMessage] = useState<Result | null>(null);

  const mode = quote ? executionMode(quote) : 'NOW';
  const pendingClose = pendingOrders.find((o) => o.positionId === position.id && !o.trigger);
  const hasAuto = pendingOrders.some((o) => o.positionId === position.id && o.trigger);
  const receive = position.currentValue * (percent / 100);

  const handleClose = async () => {
    setIsBusy(true);
    setMessage(null);
    try {
      const res = await closePosition(position.id, percent);
      setMessage(res);
      if (res.success) setPanel(null);
    } finally {
      setIsBusy(false);
    }
  };

  const feedback = message && (
    <div className={`p-2 rounded-xl text-[11px] font-medium ${message.success ? 'bg-ios-green/15 text-ios-green' : 'bg-red-500/10 text-ios-red'}`}>
      {message.message}
    </div>
  );

  if (panel === null) {
    return (
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          {leading}
          {pendingClose ? (
            <div className="flex-1 py-2 px-3 rounded-xl bg-ios-orange/15 text-ios-orange text-[11px] font-semibold flex items-center justify-center gap-1.5">
              <Clock className="w-3.5 h-3.5 shrink-0" />
              {pendingClose.execution === 'FIRST_TRADE' ? 'Cierre programado al próximo precio' : 'Cierre programado a la apertura'}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setMessage(null);
                setPercent(100);
                setPanel('close');
              }}
              disabled={!position.hasPrice && mode === 'NOW'}
              className="flex-1 py-2 px-3 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold ios-active shadow-sm disabled:opacity-50"
            >
              Cerrar posición
            </button>
          )}
          {(autoOrdersEnabled || hasAuto) && (
            <button
              type="button"
              onClick={() => setPanel('auto')}
              className={`p-2 rounded-xl ios-active shrink-0 ${
                hasAuto ? 'bg-ios-blue/15 text-ios-blue' : 'bg-zinc-100 dark:bg-zinc-800/80 text-zinc-600 dark:text-zinc-300'
              }`}
              aria-label="Cierre automático"
            >
              <Target className="w-4 h-4" />
            </button>
          )}
        </div>
        {feedback}
      </div>
    );
  }

  const header = (title: string) => (
    <div className="flex items-center justify-between">
      <span className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">{title}</span>
      <button type="button" onClick={() => setPanel(null)} className="p-1 text-zinc-400 ios-active" aria-label="Volver">
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );

  if (panel === 'auto') {
    return (
      <div className="space-y-2 animate-fadeIn">
        {header('Cierre automático al llegar a un precio')}
        <AutoCloseRow position={position} label="STOP_LOSS" />
        <AutoCloseRow position={position} label="TAKE_PROFIT" />
      </div>
    );
  }

  return (
    <div className="space-y-2 animate-fadeIn">
      {header('¿Cuánto quieres cerrar?')}
      <div className="grid grid-cols-4 gap-1.5">
        {FRACTIONS.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => setPercent(p)}
            className={`py-1.5 rounded-lg text-xs font-bold ios-active ${
              percent === p ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900' : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300'
            }`}
          >
            {p === 100 ? 'Todo' : `${p}%`}
          </button>
        ))}
      </div>
      <button
        type="button"
        onClick={handleClose}
        disabled={isBusy}
        className="w-full py-2.5 rounded-xl bg-ios-red text-white text-xs font-bold shadow-sm ios-active disabled:opacity-60"
      >
        {isBusy
          ? 'Comprobando el precio…'
          : mode === 'NOW'
          ? `Cerrar ${percent === 100 ? 'todo' : `el ${percent}%`} · recibes ${formatCurrency(receive)}`
          : `Programar cierre del ${percent}%`}
      </button>
      {mode !== 'NOW' && (
        <p className="text-[10px] text-zinc-400 text-center">
          {mode === 'OPEN'
            ? 'El mercado está cerrado: se ejecutará al precio de apertura.'
            : 'No hay un precio negociado reciente: se ejecutará al próximo que haya.'}
        </p>
      )}
      {feedback}
    </div>
  );
};
