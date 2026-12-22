import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { EquityPoint, GameSaveData, GameSummary, PendingOrder, PositionType, PositionView, StockQuote, TradeRecord } from '../types/market';
import { executionMode, fetchMarketHistory, formatCurrency, getMarketStatus } from '../services/marketApi';
import { DAY_MS, mergeHistories, reconstructDailyHistory, symbolsNeeded } from '../lib/history';
import {
  addOrder,
  advanceGame,
  closePositionAt,
  intradayNeeds,
  needsIntraday,
  openPositionAt,
  removeOrder,
  reservedCash,
  resetGame,
} from '../lib/engine';
import { exchangeOf, sessionInfo } from '../lib/exchanges';
import {
  cachePending,
  cacheSynced,
  createGame as apiCreateGame,
  deleteGame as apiDeleteGame,
  DEFAULT_INITIAL_CASH,
  fetchMyGames,
  forgetGame,
  GameOpResult,
  getCachedGame,
  getCachedSummaries,
  getJoinedIds,
  getToken,
  hasPendingSync,
  joinGame as apiJoinGame,
  loadGame,
  saveGame,
  setGamePin,
} from '../services/gamesHubApi';
import { fetchGame, subscribeToGame } from '../services/supabaseService';
import { useMarketQuotes } from '../hooks/useMarketQuotes';
import {
  compactEquityHistory,
  EQUITY_SNAPSHOT_INTERVAL,
  FxRates,
  fxSymbolFor,
  getFxRate,
  summarizePortfolio,
} from '../lib/portfolio';

export type SyncStatus = 'synced' | 'saving' | 'offline' | 'error';

export interface LobbyNotice {
  message: string;
  /** Si se indica, el lobby abre directamente el formulario para unirse a esta partida */
  joinGameId?: string;
}

type ActionResult = { success: boolean; message: string };

interface TradingContextType {
  // Tema y PWA
  isDarkMode: boolean;
  toggleDarkMode: () => void;
  isInstallable: boolean;
  installApp: () => Promise<void>;

  // Partida activa y lobby
  activeGameId: string | null;
  activeGameName: string;
  activeGameHasPin: boolean;
  activeGameCreatedAt: number;
  myGames: GameSummary[];
  isLoadingGames: boolean;
  refreshMyGames: () => Promise<void>;
  isLobbyOpen: boolean;
  lobbyNotice: LobbyNotice | null;
  openLobby: () => void;
  closeLobby: () => void;
  createGame: (name: string, initialCash: number, pin?: string) => Promise<GameOpResult>;
  joinGame: (code: string, pin?: string) => Promise<GameOpResult>;
  switchGame: (gameId: string) => Promise<GameOpResult>;
  leaveGame: (gameId: string) => void;
  deleteActiveGame: () => Promise<GameOpResult>;
  renameActiveGame: (name: string) => void;
  setActiveGamePin: (pin: string | null) => Promise<GameOpResult>;
  syncStatus: SyncStatus;
  /** Aviso sobre cambios deshechos o perdidos al sincronizar */
  notice: string | null;
  dismissNotice: () => void;

  // Cartera
  initialCash: number;
  cashAvailable: number;
  cashInvested: number;
  positionsValue: number;
  totalNetWorth: number;
  totalPnL: number;
  totalPnLPercent: number;
  dailyPnL: number;
  dailyPnLPercent: number;
  equityHistory: EquityPoint[];
  /** Histórico completo de patrimonio: cierres diarios + puntos intradía */
  netWorthHistory: EquityPoint[];
  pendingOrders: PendingOrder[];
  positions: PositionView[];
  tradeHistory: TradeRecord[];
  watchlist: string[];

  // Mercado
  liveQuotes: Record<string, StockQuote>;
  fxRates: FxRates;
  isSyncing: boolean;
  lastQuotesUpdate: number | null;
  refreshMarketData: () => Promise<void>;
  ensureQuotes: (symbols: string[], maxAgeMs?: number) => Promise<void>;
  mergeQuote: (quote: StockQuote) => void;
  mergeQuotes: (quotes: StockQuote[]) => void;

  // Operaciones
  /** Compra o venta en corto con un precio recién pedido. Con `limitPrice`, orden automática a ese precio. */
  openPosition: (quote: StockQuote, amountUsd: number, type: PositionType, limitPrice?: number) => Promise<ActionResult>;
  closePosition: (positionId: string, percentageToClose?: number) => Promise<ActionResult>;
  /** Cierre automático de una posición al llegar a un precio (sustituye al anterior del mismo tipo) */
  setAutoClose: (positionId: string, label: 'STOP_LOSS' | 'TAKE_PROFIT', price: number) => Promise<ActionResult>;
  cancelOrder: (orderId: string) => Promise<ActionResult>;
  /** Órdenes automáticas visibles en la app (Ajustes) */
  autoOrdersEnabled: boolean;
  toggleAutoOrders: () => void;
  toggleWatchlist: (symbol: string) => void;
  resetAccount: () => void;
}

const TradingContext = createContext<TradingContextType | undefined>(undefined);

const STORAGE_KEYS = {
  ACTIVE_GAME_ID: 'apex_active_game_id_v8',
  THEME: 'apex_theme_v8',
  AUTO_ORDERS: 'apex_auto_orders_v1',
};

const SAVE_DEBOUNCE_MS = 800;
/** Cada cuánto se pone al día la partida: con órdenes pendientes hay que vigilar más a menudo */
const PROCESS_MS = 5 * 60 * 1000;
const PROCESS_WITH_ORDERS_MS = 60 * 1000;
/** Si el precio real difiere más que esto del que se veía en pantalla, se pide confirmar otra vez */
const PRICE_MOVE_LIMIT = 0.01;

/** Cambio sobre la partida. Devuelve null si ya no se puede aplicar (p. ej. falta saldo). */
type Mutator = (g: GameSaveData) => GameSaveData | null;

const newId = (now: number) => `${now}_${Math.random().toString(36).slice(2, 8)}`;
const DISCARDED_NOTICE =
  'Tu partida cambió en otro dispositivo: se han descartado los cambios de éste que no se habían guardado.';
const NO_PRICE: ActionResult = {
  success: false,
  message: 'No se ha podido obtener un precio actualizado. Comprueba tu conexión e inténtalo de nuevo.',
};

const round2 = (v: number) => Math.round(v * 100) / 100;

function readInitialGame(): GameSaveData | null {
  try {
    const id = localStorage.getItem(STORAGE_KEYS.ACTIVE_GAME_ID);
    if (!id || !getJoinedIds().includes(id)) return null;
    const cached = getCachedGame(id);
    if (!cached) return null;
    if (cached.hasPin && !getToken(id)) return null;
    return cached;
  } catch {
    return null;
  }
}

export const TradingProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // ------------------------------------------------------------------
  // Tema
  // ------------------------------------------------------------------
  const [isDarkMode, setIsDarkMode] = useState<boolean>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.THEME);
    return saved === null ? true : saved === 'dark';
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDarkMode);
    document.getElementById('theme-color-meta')?.setAttribute('content', isDarkMode ? '#000000' : '#F2F2F7');
    localStorage.setItem(STORAGE_KEYS.THEME, isDarkMode ? 'dark' : 'light');
  }, [isDarkMode]);

  const toggleDarkMode = useCallback(() => setIsDarkMode((prev) => !prev), []);

  const [autoOrdersEnabled, setAutoOrdersEnabled] = useState<boolean>(() => localStorage.getItem(STORAGE_KEYS.AUTO_ORDERS) === '1');
  const toggleAutoOrders = useCallback(
    () =>
      setAutoOrdersEnabled((prev) => {
        localStorage.setItem(STORAGE_KEYS.AUTO_ORDERS, prev ? '0' : '1');
        return !prev;
      }),
    []
  );

  // ------------------------------------------------------------------
  // PWA
  // ------------------------------------------------------------------
  const [deferredPrompt, setDeferredPrompt] = useState<any>(null);

  useEffect(() => {
    const handler = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e);
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);

  const installApp = useCallback(async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') setDeferredPrompt(null);
  }, [deferredPrompt]);

  // ------------------------------------------------------------------
  // Partida activa
  // ------------------------------------------------------------------
  const [game, setGameState] = useState<GameSaveData | null>(readInitialGame);
  const gameRef = useRef<GameSaveData | null>(game);
  const [myGames, setMyGames] = useState<GameSummary[]>(() => getCachedSummaries());
  const [isLoadingGames, setIsLoadingGames] = useState(false);
  const [isLobbyOpen, setIsLobbyOpen] = useState<boolean>(() => !game);
  const [lobbyNotice, setLobbyNotice] = useState<LobbyNotice | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('synced');

  const [notice, setNotice] = useState<string | null>(null);
  const dismissNotice = useCallback(() => setNotice(null), []);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savePromiseRef = useRef<Promise<void> | null>(null);
  /** Cambios locales aún no guardados: si otro dispositivo guardó antes, se repiten sobre su versión */
  const opsRef = useRef<Mutator[]>([]);

  const setGame = useCallback((next: GameSaveData | null) => {
    gameRef.current = next;
    setGameState(next);
  }, []);

  // ------------------------------------------------------------------
  // Cotizaciones
  // ------------------------------------------------------------------
  const getTracked = useCallback(() => {
    const g = gameRef.current;
    if (!g) return { symbols: [], currencies: [] };
    return {
      symbols: Array.from(new Set([...g.positions.map((p) => p.symbol), ...g.watchlist])),
      currencies: Array.from(new Set(g.positions.map((p) => p.currency || 'USD'))),
    };
  }, []);

  const market = useMarketQuotes(getTracked);
  const { ensureQuotes, fetchFresh, mergeQuote } = market;
  const quotesRef = useRef(market.quotes);
  const fxRef = useRef(market.fxRates);
  quotesRef.current = market.quotes;
  fxRef.current = market.fxRates;

  // Al cambiar las posiciones o favoritos, pedir sus cotizaciones
  const trackedKey = game ? [...game.positions.map((p) => p.symbol), ...game.watchlist].sort().join(',') : '';
  useEffect(() => {
    if (trackedKey) ensureQuotes(trackedKey.split(','), 30_000);
  }, [trackedKey, ensureQuotes]);

  // ------------------------------------------------------------------
  // Valores derivados
  // ------------------------------------------------------------------
  const summary = useMemo(
    () =>
      game
        ? summarizePortfolio(game.positions, game.cashAvailable, game.initialCash, market.quotes, market.fxRates, reservedCash(game))
        : summarizePortfolio([], 0, 0, {}, {}),
    [game, market.quotes, market.fxRates]
  );
  const summaryRef = useRef(summary);
  summaryRef.current = summary;

  // ------------------------------------------------------------------
  // Guardado
  // ------------------------------------------------------------------
  const handleLostAccess = useCallback(
    (gameId: string, message: string) => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      if (gameRef.current?.id === gameId) {
        setGame(null);
        localStorage.removeItem(STORAGE_KEYS.ACTIVE_GAME_ID);
      }
      setLobbyNotice({ message, joinGameId: gameId });
      setIsLobbyOpen(true);
    },
    [setGame]
  );

  /** Sube la partida, resolviendo los choques con otros dispositivos. */
  const runSave = useCallback(async (): Promise<void> => {
    let conflicts = 0;
    for (;;) {
      const current = gameRef.current;
      if (!current) return;
      const sent = opsRef.current.length;
      setSyncStatus('saving');

      const totals = summarizePortfolio(
        current.positions,
        current.cashAvailable,
        current.initialCash,
        quotesRef.current,
        fxRef.current,
        reservedCash(current)
      );
      const res = await saveGame({
        ...current,
        cashInvested: round2(totals.cashInvested),
        totalNetWorth: round2(totals.totalNetWorth),
        totalPnL: round2(totals.totalNetWorth - current.initialCash),
        totalPnLPercent: Number(totals.totalPnLPercent.toFixed(4)),
        positionsCount: current.positions.length,
      });
      if (gameRef.current?.id !== current.id) return;

      if (res.ok) {
        opsRef.current.splice(0, sent);
        const saved = {
          ...gameRef.current,
          updatedAt: res.updatedAt ?? gameRef.current.updatedAt,
          startedAt: res.startedAt ?? gameRef.current.startedAt,
        };
        setGame(saved);
        if (opsRef.current.length === 0) {
          cacheSynced(saved);
          setSyncStatus('synced');
          return;
        }
        cachePending(saved);
        continue; // hubo más cambios mientras se guardaba
      }

      if (res.needsPin) {
        opsRef.current = [];
        handleLostAccess(current.id, 'El PIN de esta partida ha cambiado. Vuelve a introducirlo para seguir jugando.');
        return;
      }

      if (res.error === 'CONFLICT' || res.error === 'INVALID_TRADES') {
        const remote = await fetchGame(current.id);
        if (gameRef.current?.id !== current.id) return;
        if (remote.status === 'ok' && ++conflicts <= 4) {
          let next = remote.game;
          const applied: Mutator[] = [];
          const hadOps = opsRef.current.length > 0;
          if (res.error === 'CONFLICT') {
            for (const op of opsRef.current) {
              const result = op(next);
              if (result) {
                if (result !== next) applied.push(op);
                next = result;
              } else {
                setNotice('Tu partida cambió en otro dispositivo y una de tus operaciones ya no se podía hacer. Revisa tu cartera.');
              }
            }
            if (!hadOps) setNotice(DISCARDED_NOTICE);
          } else {
            setNotice('El servidor no ha aceptado la última operación y se ha deshecho. Inténtalo de nuevo.');
          }
          opsRef.current = applied;
          setGame(next);
          if (applied.length === 0) {
            cacheSynced(next);
            setSyncStatus('synced');
            return;
          }
          continue;
        }
      }
      setSyncStatus(res.error === 'NETWORK' ? 'offline' : 'error');
      return;
    }
  }, [handleLostAccess, setGame]);

  const flushSave = useCallback((): Promise<void> => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    // Un guardado en curso recoge también lo que se cambie mientras tanto
    savePromiseRef.current ??= runSave().finally(() => {
      savePromiseRef.current = null;
    });
    return savePromiseRef.current;
  }, [runSave]);

  const scheduleSave = useCallback(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      flushSave();
    }, SAVE_DEBOUNCE_MS);
  }, [flushSave]);

  /** Aplica un cambio local a la partida y programa el guardado. false si no se ha podido aplicar. */
  const updateGame = useCallback(
    (mutator: Mutator): boolean => {
      const current = gameRef.current;
      if (!current) return false;
      const next = mutator(current);
      if (!next) return false;
      if (next === current) return true;
      opsRef.current.push(mutator);
      setGame(next);
      cachePending(next);
      scheduleSave();
      return true;
    },
    [scheduleSave, setGame]
  );

  // ------------------------------------------------------------------
  // Mis partidas / lobby
  // ------------------------------------------------------------------
  const refreshMyGames = useCallback(async () => {
    setIsLoadingGames(true);
    try {
      setMyGames(await fetchMyGames());
    } finally {
      setIsLoadingGames(false);
    }
  }, []);

  const activateGame = useCallback(
    (next: GameSaveData) => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      opsRef.current = [];
      setGame(next);
      localStorage.setItem(STORAGE_KEYS.ACTIVE_GAME_ID, next.id);
      setSyncStatus('synced');
      if (hasPendingSync(next.id)) scheduleSave();
      setLobbyNotice(null);
      setIsLobbyOpen(false);
      refreshMyGames();
    },
    [refreshMyGames, scheduleSave, setGame]
  );

  const createGame = useCallback(
    async (name: string, initialCash: number, pin?: string) => {
      if (gameRef.current) await flushSave();
      const res = await apiCreateGame(name, initialCash, pin);
      if (res.ok && res.game) activateGame(res.game);
      return res;
    },
    [activateGame, flushSave]
  );

  const joinGame = useCallback(
    async (code: string, pin?: string) => {
      if (gameRef.current) await flushSave();
      const res = await apiJoinGame(code, pin);
      if (res.ok && res.game) activateGame(res.game);
      return res;
    },
    [activateGame, flushSave]
  );

  const switchGame = useCallback(
    async (gameId: string): Promise<GameOpResult> => {
      if (gameRef.current?.id === gameId) {
        setIsLobbyOpen(false);
        return { ok: true };
      }
      if (gameRef.current) await flushSave();
      const res = await loadGame(gameId);
      if (res.status === 'ok') {
        activateGame(res.game);
        if (res.discardedLocal) setNotice(DISCARDED_NOTICE);
        return { ok: true, game: res.game };
      }
      if (res.status === 'needs_pin') return { ok: false, error: 'Esta partida tiene PIN.', needsPin: true };
      if (res.status === 'not_found') {
        forgetGame(gameId);
        refreshMyGames();
        return { ok: false, error: 'Esta partida ya no existe.' };
      }
      return { ok: false, error: 'Sin conexión. Inténtalo de nuevo.' };
    },
    [activateGame, flushSave, refreshMyGames]
  );

  const leaveGame = useCallback(
    (gameId: string) => {
      forgetGame(gameId);
      if (gameRef.current?.id === gameId) {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        setGame(null);
        localStorage.removeItem(STORAGE_KEYS.ACTIVE_GAME_ID);
        setIsLobbyOpen(true);
      }
      refreshMyGames();
    },
    [refreshMyGames, setGame]
  );

  const deleteActiveGame = useCallback(async (): Promise<GameOpResult> => {
    const current = gameRef.current;
    if (!current) return { ok: false, error: 'No hay ninguna partida activa.' };
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    const res = await apiDeleteGame(current.id);
    if (res.ok) {
      setGame(null);
      localStorage.removeItem(STORAGE_KEYS.ACTIVE_GAME_ID);
      setIsLobbyOpen(true);
      refreshMyGames();
    }
    return res;
  }, [refreshMyGames, setGame]);

  const renameActiveGame = useCallback(
    (name: string) => {
      const clean = name.trim().slice(0, 40);
      if (!clean) return;
      updateGame((g) => ({ ...g, name: clean }));
      setMyGames((list) => list.map((g) => (g.id === gameRef.current?.id ? { ...g, name: clean } : g)));
    },
    [updateGame]
  );

  const setActiveGamePin = useCallback(
    async (pin: string | null): Promise<GameOpResult> => {
      const current = gameRef.current;
      if (!current) return { ok: false, error: 'No hay ninguna partida activa.' };
      await flushSave();
      const res = await setGamePin(current.id, pin);
      if (res.ok && gameRef.current?.id === current.id) {
        const next = { ...gameRef.current, hasPin: !!pin, updatedAt: res.updatedAt ?? gameRef.current.updatedAt };
        setGame(next);
        if (opsRef.current.length > 0) cachePending(next);
        else cacheSynced(next);
      } else if (!res.ok && res.needsPin) {
        handleLostAccess(current.id, res.error);
      }
      return res;
    },
    [flushSave, handleLostAccess, setGame]
  );

  const openLobby = useCallback(() => {
    setLobbyNotice(null);
    setIsLobbyOpen(true);
    refreshMyGames();
  }, [refreshMyGames]);

  const closeLobby = useCallback(() => {
    if (gameRef.current) {
      setIsLobbyOpen(false);
      setLobbyNotice(null);
    }
  }, []);

  // ------------------------------------------------------------------
  // Carga inicial y cambios remotos
  // ------------------------------------------------------------------
  const reloadActiveFromCloud = useCallback(async () => {
    const current = gameRef.current;
    if (!current) return;
    // Con cambios locales sin guardar, guardarlos: si la nube ha cambiado, ahí se combinan
    const busy = () => !!savePromiseRef.current || !!saveTimerRef.current || opsRef.current.length > 0;
    if (busy()) {
      await flushSave();
      return;
    }

    const res = await loadGame(current.id);
    if (gameRef.current?.id !== current.id || busy()) return;

    if (res.status === 'ok') {
      if (res.discardedLocal) setNotice(DISCARDED_NOTICE);
      if (res.fromCache) {
        if (hasPendingSync(current.id)) {
          setGame(res.game);
          scheduleSave();
        } else {
          setSyncStatus('offline');
        }
        return;
      }
      // La tarea automática cambia el histórico diario sin cambiar la versión
      if (res.game.updatedAt !== current.updatedAt || res.game.dailyHistory.at(-1)?.t !== current.dailyHistory.at(-1)?.t) setGame(res.game);
      setSyncStatus('synced');
    } else if (res.status === 'needs_pin') {
      handleLostAccess(current.id, 'Esta partida ahora está protegida con PIN. Introdúcelo para seguir jugando.');
    } else if (res.status === 'not_found') {
      forgetGame(current.id);
      setGame(null);
      localStorage.removeItem(STORAGE_KEYS.ACTIVE_GAME_ID);
      setLobbyNotice({ message: 'La partida en la que estabas ha sido eliminada.' });
      setIsLobbyOpen(true);
      refreshMyGames();
    }
  }, [flushSave, handleLostAccess, refreshMyGames, scheduleSave, setGame]);

  // Arranque
  useEffect(() => {
    refreshMyGames();
    if (gameRef.current) {
      reloadActiveFromCloud();
    } else {
      // Partida activa con PIN y sin token en este dispositivo: pedir el PIN
      const storedId = localStorage.getItem(STORAGE_KEYS.ACTIVE_GAME_ID);
      if (storedId && getJoinedIds().includes(storedId)) {
        const cached = getCachedGame(storedId);
        if (cached?.hasPin && !getToken(storedId)) {
          setLobbyNotice({ message: 'Introduce el PIN para volver a tu partida.', joinGameId: storedId });
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Cambios desde otros dispositivos
  const activeGameId = game?.id ?? null;
  useEffect(() => {
    if (!activeGameId) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = subscribeToGame(activeGameId, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(reloadActiveFromCloud, 500);
    });

    let lastCheck = 0;
    const onFocus = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastCheck < 5000) return;
      lastCheck = Date.now();
      reloadActiveFromCloud();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', reloadActiveFromCloud);
    document.addEventListener('visibilitychange', onFocus);

    return () => {
      if (timer) clearTimeout(timer);
      unsub();
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', reloadActiveFromCloud);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [activeGameId, reloadActiveFromCloud]);

  // Guardar antes de cerrar la pestaña si hay cambios pendientes
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden' && saveTimerRef.current) flushSave();
    };
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, [flushSave]);

  // ------------------------------------------------------------------
  // Poner la partida al día: órdenes, dividendos, splits, cortos arruinados e histórico diario
  // ------------------------------------------------------------------
  const [localDaily, setLocalDaily] = useState<{ gameId: string; startedAt: number; points: EquityPoint[] } | null>(null);
  const historyCheckRef = useRef<{ gameId: string; at: number } | null>(null);
  const processRef = useRef<{ gameId: string; promise: Promise<void> } | null>(null);
  /** Última vez que la partida quedó al día con todos los datos */
  const processedRef = useRef<{ gameId: string; at: number } | null>(null);

  const runProcess = useCallback(
    async (maxAgeMs: number) => {
      const current = gameRef.current;
      if (!current) return;

      const daily = new Map<string, number>();
      const need = (symbol: string, currency: string, since: number) => {
        [symbol, fxSymbolFor(currency)].forEach((s) => s && daily.set(s, Math.min(daily.get(s) ?? Infinity, since - 3 * DAY_MS)));
      };
      current.positions.forEach((p) => need(p.symbol, p.currency || 'USD', Math.max(p.openedAt, p.eventsThrough ?? 0)));
      current.pendingOrders.forEach((o) => need(o.symbol, o.currency, o.createdAt));
      const intraday = intradayNeeds(current.pendingOrders);
      const data = await fetchMarketHistory(daily, intraday, maxAgeMs);
      if (gameRef.current?.id !== current.id) return;

      const now = Date.now();
      updateGame((g) => advanceGame(g, data, now).game);
      const complete = Array.from(daily.keys()).every((s) => data.daily[s]) && Array.from(intraday.keys()).every((s) => data.intraday[s]);
      processedRef.current = complete ? { gameId: current.id, at: now } : null;

      // Histórico diario: si el servidor va con retraso, reconstruirlo aquí
      const g = gameRef.current;
      const lastServer = g.dailyHistory.at(-1)?.t ?? 0;
      const check = historyCheckRef.current;
      const recentlyChecked = check && check.gameId === g.id && now - check.at < 6 * 60 * 60 * 1000;
      if (now - lastServer > 30 * 60 * 60 * 1000 && !recentlyChecked && g.tradeHistory.length > 0) {
        historyCheckRef.current = { gameId: g.id, at: now };
        const since = new Map(symbolsNeeded(g).map((s) => [s, g.startedAt - 3 * DAY_MS]));
        const history = await fetchMarketHistory(since);
        if (gameRef.current?.id !== g.id) return;
        const points = reconstructDailyHistory({ start: g.startedAt, initialCash: g.initialCash, trades: g.tradeHistory, market: history, now });
        setLocalDaily({ gameId: g.id, startedAt: g.startedAt, points });
      }
    },
    [updateGame]
  );

  const processGame = useCallback(
    (maxAgeMs: number = 50_000): Promise<void> => {
      const gameId = gameRef.current?.id;
      if (!gameId) return Promise.resolve();
      if (processRef.current?.gameId !== gameId) {
        const entry = {
          gameId,
          promise: runProcess(maxAgeMs).finally(() => {
            if (processRef.current === entry) processRef.current = null;
          }),
        };
        processRef.current = entry;
      }
      return processRef.current.promise;
    },
    [runProcess]
  );

  const hasOrders = !!game && game.pendingOrders.length > 0;
  useEffect(() => {
    if (!activeGameId) return;
    processGame();
    const interval = setInterval(
      () => {
        if (document.visibilityState !== 'visible') return;
        processGame();
        if (opsRef.current.length > 0) flushSave(); // reintentar lo que quedó sin subir
      },
      hasOrders ? PROCESS_WITH_ORDERS_MS : PROCESS_MS
    );
    return () => clearInterval(interval);
  }, [activeGameId, hasOrders, processGame, flushSave]);

  // Historial de patrimonio: un punto cada 15 min, con precios frescos y la partida al día
  // (si faltara ejecutar una orden o un split, el punto saldría con un salto que no existió)
  useEffect(() => {
    const current = gameRef.current;
    if (!current || !market.lastUpdated) return;
    const now = Date.now();
    const processed = processedRef.current;
    if (processed?.gameId !== current.id || now - processed.at > PROCESS_MS + 60_000) return;
    const allPriced = summaryRef.current.views.every((p) => {
      const q = quotesRef.current[p.symbol];
      return p.hasPrice && q && now - q.fetchedAt < 5 * 60 * 1000;
    });
    if (!allPriced) return;
    const executing = current.pendingOrders.some((o) => {
      const q = quotesRef.current[o.symbol];
      return !needsIntraday(o) && !!q && getMarketStatus(q) !== 'CLOSED';
    });
    if (executing) return;
    const last = current.equityHistory[current.equityHistory.length - 1];
    if (last && now - last.t < EQUITY_SNAPSHOT_INTERVAL) return;
    const value = round2(summaryRef.current.totalNetWorth);
    updateGame((g) => ({ ...g, equityHistory: compactEquityHistory([...g.equityHistory, { t: now, v: value }], now) }));
  }, [market.lastUpdated, updateGame]);

  // ------------------------------------------------------------------
  // Operaciones: siempre con un precio recién pedido
  // ------------------------------------------------------------------
  const openPosition = useCallback(
    async (seen: StockQuote, amountUsd: number, type: PositionType, limitPrice?: number): Promise<ActionResult> => {
      const gameId = gameRef.current?.id;
      if (!gameId) return { success: false, message: 'Primero crea o únete a una partida.' };
      const amount = round2(Number(amountUsd));
      if (!isFinite(amount) || amount <= 0) return { success: false, message: 'Introduce un importe válido.' };

      const fresh = await fetchFresh(seen.symbol);
      if (gameRef.current?.id !== gameId) return { success: false, message: 'Has cambiado de partida.' };
      if (!fresh) return NO_PRICE;
      const { quote } = fresh;
      const now = Date.now();
      const noFunds = (): ActionResult => ({
        success: false,
        message: `Saldo insuficiente. Tienes ${formatCurrency(gameRef.current?.cashAvailable ?? 0)} disponibles.`,
      });
      const order: PendingOrder = {
        id: `ord_${newId(now)}`,
        kind: 'OPEN',
        symbol: quote.symbol,
        name: quote.name,
        type,
        currency: quote.currency,
        createdAt: now,
        amount,
      };
      const verb = type === 'LONG' ? 'Compra' : 'Venta en corto';

      if (limitPrice !== undefined) {
        if (!(limitPrice > 0) || limitPrice === quote.price) return { success: false, message: 'Pon un precio distinto del actual.' };
        const trigger = { price: limitPrice, dir: limitPrice < quote.price ? ('BELOW' as const) : ('ABOVE' as const), label: 'LIMIT' as const };
        if (!updateGame((g) => addOrder(g, { ...order, execution: 'TRIGGER', trigger }))) return noFunds();
        return {
          success: true,
          message: `${verb} de ${quote.symbol} programada para cuando ${trigger.dir === 'BELOW' ? 'baje' : 'suba'} a ${formatCurrency(limitPrice, quote.currency)}.`,
        };
      }

      const mode = executionMode(quote, now);
      if (mode !== 'NOW') {
        if (!updateGame((g) => addOrder(g, mode === 'FIRST_TRADE' ? { ...order, execution: 'FIRST_TRADE' } : order))) return noFunds();
        return {
          success: true,
          message: `${verb} de ${quote.symbol} programada por ${formatCurrency(amount)}, ${
            mode === 'OPEN' ? 'al precio de apertura de la próxima sesión' : 'al primer precio que se negocie'
          }.`,
        };
      }

      if (Math.abs(quote.price / seen.price - 1) > PRICE_MOVE_LIMIT) {
        return { success: false, message: `El precio ha cambiado a ${formatCurrency(quote.price, quote.currency)}. Pulsa otra vez para confirmar.` };
      }
      const fx = getFxRate(quote.currency, fresh.rates);
      if (!fx) return { success: false, message: `No se ha podido obtener el cambio ${quote.currency}/USD. Inténtalo de nuevo.` };
      const params = { uid: newId(now), symbol: quote.symbol, name: quote.name, type, currency: quote.currency, amount, price: quote.price, fx, t: now };
      if (!updateGame((g) => openPositionAt(g, params))) return noFunds();
      return {
        success: true,
        message: `${type === 'LONG' ? 'Has comprado' : 'Has abierto un corto en'} ${quote.symbol} a ${formatCurrency(quote.price, quote.currency)} por ${formatCurrency(amount)}.`,
      };
    },
    [fetchFresh, updateGame]
  );

  const closePosition = useCallback(
    async (positionId: string, percentageToClose: number = 100): Promise<ActionResult> => {
      const seen = summaryRef.current.views.find((p) => p.id === positionId);
      if (!seen) return { success: false, message: 'Posición no encontrada.' };

      // Antes de cerrar, aplicar splits, dividendos u órdenes que ya le hubieran tocado
      const [fresh] = await Promise.all([fetchFresh(seen.symbol), processGame()]);
      const position = gameRef.current?.positions.find((p) => p.id === positionId);
      if (!position) return { success: false, message: 'Esta posición ya se había cerrado.' };
      if (!fresh) return NO_PRICE;
      const { quote } = fresh;
      const now = Date.now();
      const fraction = Math.min(100, Math.max(1, percentageToClose)) / 100;

      const mode = executionMode(quote, now);
      if (mode !== 'NOW') {
        if (gameRef.current!.pendingOrders.some((o) => o.positionId === positionId && !o.trigger)) {
          return { success: false, message: 'Ya hay una orden de cierre pendiente para esta posición.' };
        }
        const order: PendingOrder = {
          id: `ord_${newId(now)}`,
          kind: 'CLOSE',
          symbol: position.symbol,
          name: position.name,
          type: position.type,
          currency: position.currency || 'USD',
          createdAt: now,
          positionId,
          fraction,
          ...(mode === 'FIRST_TRADE' ? { execution: 'FIRST_TRADE' as const } : {}),
        };
        updateGame((g) => addOrder(g, order));
        return {
          success: true,
          message: `Cierre del ${Math.round(fraction * 100)}% programado, ${
            mode === 'OPEN' ? 'al precio de apertura de la próxima sesión' : 'al próximo precio que se negocie'
          }.`,
        };
      }

      if (!seen.hasPrice || Math.abs(quote.price / seen.currentPrice - 1) > PRICE_MOVE_LIMIT) {
        return { success: false, message: `El precio ha cambiado a ${formatCurrency(quote.price, quote.currency)}. Pulsa otra vez para confirmar.` };
      }
      const fx = getFxRate(position.currency || 'USD', fresh.rates);
      if (!fx) return { success: false, message: 'No se ha podido obtener el tipo de cambio. Inténtalo de nuevo.' };
      const tradeId = `trade_${newId(now)}`;
      if (!updateGame((g) => closePositionAt(g, { tradeId, positionId, fraction, price: quote.price, fx, t: now }))) {
        return { success: false, message: 'Esta posición ya se había cerrado.' };
      }
      const pnl = gameRef.current!.tradeHistory.find((t) => t.id === tradeId)?.realizedPnL ?? 0;
      return { success: true, message: `Posición cerrada. ${pnl >= 0 ? 'Ganancia: +' : 'Pérdida: '}${formatCurrency(pnl)}` };
    },
    [fetchFresh, processGame, updateGame]
  );

  const setAutoClose = useCallback(
    async (positionId: string, label: 'STOP_LOSS' | 'TAKE_PROFIT', price: number): Promise<ActionResult> => {
      const position = gameRef.current?.positions.find((p) => p.id === positionId);
      if (!position) return { success: false, message: 'Posición no encontrada.' };
      const fresh = await fetchFresh(position.symbol);
      if (!fresh) return NO_PRICE;
      const { quote } = fresh;
      // Un largo pierde si baja; un corto, si sube
      const dir = (label === 'STOP_LOSS') === (position.type === 'LONG') ? 'BELOW' : 'ABOVE';
      if (!(price > 0) || (dir === 'BELOW' ? price >= quote.price : price <= quote.price)) {
        return {
          success: false,
          message: `El precio tiene que estar por ${dir === 'BELOW' ? 'debajo' : 'encima'} del actual (${formatCurrency(quote.price, quote.currency)}).`,
        };
      }
      const now = Date.now();
      const order: PendingOrder = {
        id: `ord_${newId(now)}`,
        kind: 'CLOSE',
        symbol: position.symbol,
        name: position.name,
        type: position.type,
        currency: position.currency || 'USD',
        createdAt: now,
        positionId,
        fraction: 1,
        execution: 'TRIGGER',
        trigger: { price, dir, label },
      };
      const ok = updateGame((g) =>
        addOrder({ ...g, pendingOrders: g.pendingOrders.filter((o) => !(o.positionId === positionId && o.trigger?.label === label)) }, order)
      );
      if (!ok) return { success: false, message: 'Esta posición ya se había cerrado.' };
      return { success: true, message: `Se cerrará sola si ${dir === 'BELOW' ? 'baja' : 'sube'} a ${formatCurrency(price, quote.currency)}.` };
    },
    [fetchFresh, updateGame]
  );

  const cancelOrder = useCallback(
    async (orderId: string): Promise<ActionResult> => {
      const order = gameRef.current?.pendingOrders.find((o) => o.id === orderId);
      if (!order) return { success: false, message: 'Esta orden ya no existe.' };
      const executed: ActionResult = { success: false, message: 'Esta orden ya se ha ejecutado.' };

      // Si su momento ya llegó, la orden se ejecuta: no se puede cancelar sabiendo el precio
      const [fresh] = await Promise.all([fetchFresh(order.symbol), processGame(0)]);
      if (!gameRef.current?.pendingOrders.some((o) => o.id === orderId)) return executed;
      if (!fresh) return { success: false, message: 'No se ha podido comprobar el mercado. Inténtalo de nuevo con conexión.' };

      if (order.execution !== 'TRIGGER') {
        const { quote } = fresh;
        const now = Date.now();
        const open = getMarketStatus(quote, now) !== 'CLOSED';
        let due: boolean;
        if (order.execution === 'FIRST_TRADE') {
          // Sin ninguna negociación todavía (salida a bolsa) aún no hay precio que conocer
          due = open && (executionMode(quote, now) !== 'FIRST_TRADE' || quote.volumeRaw !== 0);
        } else if (quote.sessionStart) {
          // En un festivo Yahoo puede anunciar la sesión sin que haya negociación
          const traded = (quote.marketTime ?? 0) >= quote.sessionStart || now - quote.sessionStart < 45 * 60 * 1000;
          due = quote.sessionStart > order.createdAt && now >= quote.sessionStart && traded;
        } else {
          const exchange = exchangeOf(order.symbol);
          due = !!exchange && (sessionInfo(exchange, order.createdAt).nextOpen ?? Infinity) <= now;
        }
        if (due) return { success: false, message: 'El mercado ya ha abierto: la orden se está ejecutando y no se puede cancelar.' };
      }
      return updateGame((g) => removeOrder(g, orderId)) ? { success: true, message: 'Orden cancelada.' } : executed;
    },
    [fetchFresh, processGame, updateGame]
  );

  const netWorthHistory = useMemo(() => {
    if (!game) return [];
    const daily =
      localDaily && localDaily.gameId === game.id && localDaily.startedAt === game.startedAt && (localDaily.points.at(-1)?.t ?? 0) > (game.dailyHistory.at(-1)?.t ?? 0)
        ? localDaily.points
        : game.dailyHistory;
    return mergeHistories(
      daily.filter((p) => p.t >= game.startedAt),
      game.equityHistory
    );
  }, [game, localDaily]);

  const toggleWatchlist = useCallback(
    (symbol: string) => {
      updateGame((g) => ({
        ...g,
        watchlist: g.watchlist.includes(symbol) ? g.watchlist.filter((s) => s !== symbol) : [...g.watchlist, symbol],
      }));
    },
    [updateGame]
  );

  const resetAccount = useCallback(() => {
    const now = Date.now();
    updateGame((g) => resetGame(g, now));
    setLocalDaily(null);
  }, [updateGame]);

  // ------------------------------------------------------------------
  const value: TradingContextType = {
    isDarkMode,
    toggleDarkMode,
    isInstallable: !!deferredPrompt,
    installApp,

    activeGameId,
    activeGameName: game?.name ?? '',
    activeGameHasPin: !!game?.hasPin,
    activeGameCreatedAt: game?.createdAt ?? Date.now(),
    myGames,
    isLoadingGames,
    refreshMyGames,
    isLobbyOpen: isLobbyOpen || !game,
    lobbyNotice,
    openLobby,
    closeLobby,
    createGame,
    joinGame,
    switchGame,
    leaveGame,
    deleteActiveGame,
    renameActiveGame,
    setActiveGamePin,
    syncStatus,
    notice,
    dismissNotice,

    initialCash: game?.initialCash ?? DEFAULT_INITIAL_CASH,
    cashAvailable: game?.cashAvailable ?? 0,
    cashInvested: summary.cashInvested,
    positionsValue: summary.positionsValue,
    totalNetWorth: summary.totalNetWorth,
    totalPnL: summary.totalPnL,
    totalPnLPercent: summary.totalPnLPercent,
    dailyPnL: summary.dailyPnL,
    dailyPnLPercent: summary.dailyPnLPercent,
    equityHistory: game?.equityHistory ?? [],
    netWorthHistory,
    pendingOrders: game?.pendingOrders ?? [],
    positions: summary.views,
    tradeHistory: game?.tradeHistory ?? [],
    watchlist: game?.watchlist ?? [],

    liveQuotes: market.quotes,
    fxRates: market.fxRates,
    isSyncing: market.isSyncing,
    lastQuotesUpdate: market.lastUpdated,
    refreshMarketData: market.refresh,
    ensureQuotes,
    mergeQuote,
    mergeQuotes: market.mergeQuotes,

    openPosition,
    closePosition,
    setAutoClose,
    autoOrdersEnabled,
    toggleAutoOrders,
    toggleWatchlist,
    resetAccount,
    cancelOrder,
  };

  return <TradingContext.Provider value={value}>{children}</TradingContext.Provider>;
};

// eslint-disable-next-line react-refresh/only-export-components
export const useTrading = () => {
  const context = useContext(TradingContext);
  if (!context) throw new Error('useTrading must be used within a TradingProvider');
  return context;
};
