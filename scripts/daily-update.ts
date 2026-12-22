// Actualización automática (GitHub Actions, .github/workflows/daily-update.yml), varias veces al día:
//  1. Pone al día TODAS las partidas: órdenes pendientes, dividendos, splits y cortos arruinados.
//  2. Recalcula su histórico diario de patrimonio con los cierres reales.
//  3. Actualiza el patrimonio guardado y comprueba que los precios de las operaciones existieron.
// Usa exactamente la misma lógica que la app (src/lib), así que ambas dan el mismo resultado.
//
// Variables: SUPABASE_URL (opcional), SUPABASE_SECRET_KEY (obligatoria, secreto de GitHub).
// Ejecutar en local: SUPABASE_SECRET_KEY=... npx tsx scripts/daily-update.ts [--dry-run]

import type { GameSaveData, StockQuote } from '../src/types/market';
import { rowToGame } from '../src/services/supabaseService';
import { advanceGame, auditTrades, intradayNeeds, reservedCash } from '../src/lib/engine';
import {
  Bar,
  BarsBySymbol,
  DAY_MS,
  emptyMarketHistory,
  intradayParamsSince,
  MarketHistory,
  parseDailyChart,
  parseIntradayChart,
  reconstructDailyHistory,
  symbolsNeeded,
  yahooRangeSince,
} from '../src/lib/history';
import { FxRates, summarizePortfolio } from '../src/lib/portfolio';

/** Las operaciones anteriores no se verifican: se hicieron con versiones que aún no lo controlaban */
const AUDIT_SINCE = Date.UTC(2026, 11, 23);

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://vvxfewktdsltzsxfumio.supabase.co';
const SECRET_KEY = process.env.SUPABASE_SECRET_KEY || '';
const PUBLISHABLE_KEY = 'sb_publishable_RXWhW8Lu_vIehqKQJAPsQw_GkvczmaZ';
const DRY_RUN = process.argv.includes('--dry-run');

if (!SECRET_KEY && !DRY_RUN) {
  console.error('Falta SUPABASE_SECRET_KEY (Supabase > Project Settings > API Keys > Secret keys).');
  process.exit(1);
}

const dbHeaders: Record<string, string> = { apikey: SECRET_KEY || PUBLISHABLE_KEY, 'Content-Type': 'application/json' };
// Las claves antiguas (JWT) también necesitan la cabecera Authorization
if (SECRET_KEY.startsWith('eyJ')) dbHeaders.Authorization = `Bearer ${SECRET_KEY}`;

const round2 = (v: number) => Math.round(v * 100) / 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url: string, init?: RequestInit, retries = 3): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
      if (res.ok) return res.status === 204 ? null : await res.json();
      if (attempt >= retries || (res.status < 500 && res.status !== 429)) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
    } catch (err) {
      if (attempt >= retries) throw err;
    }
    await sleep(1500 * attempt);
  }
}

const chartUrl = (symbol: string, range: string, interval: string) =>
  `${SUPABASE_URL}/functions/v1/market?symbol=${encodeURIComponent(symbol)}&range=${range}&interval=${interval}`;
const marketHeaders = { apikey: PUBLISHABLE_KEY, Authorization: `Bearer ${PUBLISHABLE_KEY}` };

/** Ejecuta `fn` para cada elemento, de 4 en 4 */
async function eachInPool<T>(items: T[], fn: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (queue.length > 0) await fn(queue.shift()!);
    })
  );
}

/** Datos vía la función "market" de Supabase (Yahoo bloquea a veces a GitHub). */
async function fetchMarket(daily: Map<string, number>, intraday: Map<string, number>): Promise<MarketHistory> {
  const m = emptyMarketHistory();
  await eachInPool(Array.from(daily), async ([symbol, since]) => {
    try {
      const { bars, events } = parseDailyChart(await fetchJson(chartUrl(symbol, yahooRangeSince(since), '1d'), { headers: marketHeaders }));
      if (bars.length === 0) return console.warn(`  sin datos: ${symbol}`);
      m.daily[symbol] = bars;
      m.events[symbol] = events;
    } catch (err) {
      console.warn(`  error con ${symbol}: ${(err as Error).message}`);
    }
  });
  await eachInPool(Array.from(intraday), async ([symbol, since]) => {
    try {
      const { range, interval } = intradayParamsSince(since);
      const data = await fetchJson(chartUrl(symbol, range, interval), { headers: marketHeaders });
      if (data?.chart?.result?.[0]) m.intraday[symbol] = parseIntradayChart(data, m.daily[symbol], m.events[symbol]?.splits);
    } catch (err) {
      console.warn(`  error con ${symbol} (intradía): ${(err as Error).message}`);
    }
  });
  return m;
}

/** Cotización mínima a partir de las velas: último cierre y cierre anterior. */
function quotesFromBars(bars: BarsBySymbol): { quotes: Record<string, StockQuote>; rates: FxRates } {
  const quotes: Record<string, StockQuote> = {};
  const rates: FxRates = {};
  for (const [symbol, list] of Object.entries(bars) as [string, Bar[]][]) {
    const last = list[list.length - 1];
    const prev = list[list.length - 2] ?? last;
    const fx = /^([A-Z]{3})USD=X$/.exec(symbol);
    if (fx) rates[fx[1]] = last.close;
    quotes[symbol] = {
      symbol,
      name: symbol,
      price: last.close,
      change: last.close - prev.close,
      changePercent: prev.close ? ((last.close - prev.close) / prev.close) * 100 : 0,
      open: last.open,
      high: last.close,
      low: last.close,
      prevClose: prev.close,
      volume: 'N/A',
      marketCap: 'N/A',
      currency: 'USD', // no se usa para valorar: la divisa sale de la posición
      exchange: '',
      sessionStart: last.t,
      fetchedAt: Date.now(),
    };
  }
  return { quotes, rates };
}

async function patchGame(id: string, body: Record<string, unknown>, expectedUpdatedAt?: number): Promise<boolean> {
  const filter = `id=eq.${encodeURIComponent(id)}` + (expectedUpdatedAt !== undefined ? `&updated_at=eq.${expectedUpdatedAt}` : '');
  if (DRY_RUN) {
    console.log(`  [dry-run] PATCH ${id}`, Object.keys(body).join(', '));
    return true;
  }
  const rows = await fetchJson(`${SUPABASE_URL}/rest/v1/games?${filter}`, {
    method: 'PATCH',
    headers: { ...dbHeaders, Prefer: 'return=representation' },
    body: JSON.stringify(body),
  });
  return Array.isArray(rows) && rows.length > 0;
}

async function main() {
  const now = Date.now();
  const rows: any[] = await fetchJson(`${SUPABASE_URL}/rest/v1/games?select=*&limit=1000`, { headers: dbHeaders });
  const games: { game: GameSaveData; raw: any }[] = rows.map((raw) => ({ game: rowToGame(raw), raw }));
  console.log(`Partidas: ${games.length}`);

  // Símbolos necesarios y desde cuándo
  const since = new Map<string, number>();
  const intraday = new Map<string, number>();
  for (const { game } of games) {
    const start = Math.min(game.startedAt, ...game.pendingOrders.map((o) => o.createdAt), ...game.positions.map((p) => p.openedAt)) - 3 * DAY_MS;
    for (const s of symbolsNeeded(game)) since.set(s, Math.min(since.get(s) ?? Infinity, start));
    intradayNeeds(game.pendingOrders).forEach((t, s) => intraday.set(s, Math.min(intraday.get(s) ?? Infinity, t)));
  }
  console.log(`Símbolos: ${since.size}`);
  const market = await fetchMarket(since, intraday);
  const { quotes, rates } = quotesFromBars(market.daily);

  let changesTotal = 0;
  let updated = 0;
  for (const entry of games) {
    let game = entry.game;
    let version = Number(entry.raw.updated_at);
    try {
      // 1. Órdenes, dividendos, splits y cortos arruinados
      const advanced = advanceGame(game, market, now);
      if (advanced.changes > 0) {
        const g = advanced.game;
        const nextVersion = Math.max(Date.now(), version + 1);
        const ok = await patchGame(
          game.id,
          {
            positions: g.positions,
            trade_history: g.tradeHistory,
            pending_orders: g.pendingOrders,
            cash_available: g.cashAvailable,
            positions_count: g.positions.length,
            updated_at: nextVersion,
          },
          version
        );
        if (!ok) {
          // La app guardó mientras tanto: lo aplicará ella misma o la próxima ejecución
          console.log(`  ${game.id}: cambió mientras se procesaba; se deja para la próxima vez`);
          updated++;
          continue;
        }
        game = g;
        version = nextVersion;
        changesTotal += advanced.changes;
        console.log(`  ${game.id}: ${advanced.changes} cambio(s) aplicado(s)`);
      }

      // 2. Histórico diario + 3. patrimonio y verificación
      const daily = reconstructDailyHistory({
        start: game.startedAt,
        initialCash: game.initialCash,
        trades: game.tradeHistory,
        market,
        now,
      });
      const totals = summarizePortfolio(game.positions, game.cashAvailable, game.initialCash, quotes, rates, reservedCash(game));
      const allPriced = totals.views.every((v) => v.hasPrice);
      const issues = auditTrades(game.tradeHistory, market, AUDIT_SINCE);
      if (issues.length > 0) console.warn(`  ${game.id}: ${issues.length} operación(es) sin verificar`, JSON.stringify(issues.slice(0, 5)));

      const patch = {
        daily_history: daily,
        ...('audit' in entry.raw ? { audit: { checkedAt: now, issues } } : {}),
        // Si falta algún precio, no tocar el patrimonio guardado (sería inexacto)
        ...(allPriced
          ? {
              total_net_worth: round2(totals.totalNetWorth),
              total_pnl: round2(totals.totalNetWorth - game.initialCash),
              total_pnl_percent: Number(totals.totalPnLPercent.toFixed(4)),
              cash_invested: round2(totals.cashInvested),
            }
          : {}),
      };
      // Sólo si nadie la ha cambiado (p. ej. reiniciado) desde que se leyó
      if (!(await patchGame(game.id, patch, version))) console.log(`  ${game.id}: cambió mientras se procesaba; se deja para la próxima vez`);
      updated++;
    } catch (err) {
      console.error(`  ${game.id}: error ${(err as Error).message}`);
    }
  }

  console.log(`Hecho: ${updated}/${games.length} partidas actualizadas, ${changesTotal} cambio(s) aplicado(s).`);
  if (updated < games.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
