# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

"Stock Game": a mobile-first, iOS-styled paper-trading PWA (React 19 + TypeScript + Vite 6 + Tailwind 3). Players open long/short positions on real tickers using virtual cash, with multiple saved games, a public ranking, and cross-device sync through Supabase. **UI text is in Spanish**; keep new user-facing strings in Spanish. Amounts display in USD.

## Commands

```bash
npm run dev       # Vite dev server on :5173, host: true (reachable from phones on the LAN)
npm run build     # tsc -b && vite build -> dist/
npm run preview   # serve the built dist/
npm run lint      # oxlint (not in devDependencies; use `npx oxlint` if the binary is missing)
npm test          # node:test via tsx: tests/engine, tests/stats, tests/server (runs the real SQL migrations in PGlite)
npm run check-catalog  # flags catalog symbols that are dead, stale or now belong to another company
```

CI runs `npm test` before deploying. Any change to money logic needs a test; changes to `src/lib/engine.ts` usually need a matching change in the SQL validation.

**Never point the dev server at production while testing writes:** the app saves on its own (dividends, equity snapshots). Build with `VITE_SUPABASE_URL` set to a local server instead of toggling `.env.local`, because Vite restarts and reloads open tabs when that file changes.

## Deployment

- Hosted on **GitHub Pages** (https://cobosortamanuel.github.io/stock-game/): pushing to `main` triggers `.github/workflows/deploy.yml`, which builds and deploys `dist/`.
- Market data comes from the **Supabase Edge Function** `market` (`supabase/functions/market/index.ts`, a Yahoo Finance proxy). It is NOT deployed by CI: after changing it run `npx supabase functions deploy market --project-ref vvxfewktdsltzsxfumio --no-verify-jwt` (or paste it in the dashboard editor).
- `.github/workflows/daily-update.yml` runs `scripts/daily-update.ts` (via `tsx`) every 3 hours (GitHub delays scheduled runs by hours, so frequency matters more than the exact time) with the `SUPABASE_SECRET_KEY` repo secret: `advanceGame` (orders, dividends, splits, ruined shorts), recomputes `daily_history`, refreshes stored totals and audits trade prices against real ranges (`games.audit`). It reuses `src/lib/*`, so keep those modules free of browser-only APIs. `--dry-run` computes without writing.
- `.github/workflows/supabase-keepalive.yml` pings the database and the `market` function every 3 days so the free Supabase project is not paused, and re-enables itself through the API so GitHub does not disable it after 60 days without commits.
- `base: './'` in `vite.config.ts` keeps asset paths relative; the service worker is registered relative to `BASE_URL` in `src/main.tsx`.
- Every build emits `version.json` and `precache.json` into `dist/` (nothing is written to `public/`) and injects `__APP_BUILD_ID__`. `src/services/versionChecker.ts` polls the former and hard-reloads on a new build. `APP_VERSION` there is a hand-maintained display string.
- `public/sw.js` is a hand-written service worker (production only): network-first for the page, cache-first for hashed `assets/`; on startup the app asks it to precache everything in `precache.json`, so it opens offline. Bump `CACHE_NAME` when changing its caching behavior.

## Database (Supabase)

Migrations in `supabase/migrations/` are applied by hand in the SQL Editor, in order (`20261107_secure_games.sql`, then `20261108_daily_history_orders.sql`, then `20261222_verified_saves.sql`, which must run AFTER the matching app version is deployed). After them:
- `games` is **read-only** for the app (RLS select-only). All writes go through RPCs: `sg_create_game`, `sg_save_game`, `sg_unlock_game`, `sg_set_pin`, `sg_delete_game`. They return `{ ok, error, token, ... }` instead of raising.
- `sg_save_game` does not trust the client: `_sg_check_state` replays new trades (each needs `positionId` and `fx`) and rejects states whose positions, cash or dates do not add up (`INVALID_TRADES`). `base_updated_at` gives optimistic locking (`CONFLICT`). Saved trades are immutable; an empty history is a reset (`started_at` moves, `daily_history` is cleared). It cannot know market prices: that is the job's audit.
- PINs are optional (default none), 4–8 digits, stored bcrypt-hashed in `game_secrets` (no client access). A correct PIN returns a random **device token** (sha256 stored in `game_tokens`); writes to a PIN game require it. Changing the PIN revokes all tokens. 5+ failed PINs lock exponentially (max 24 h).
- `has_pin`, `equity_history` (intraday net-worth snapshots `{t, v}` written by the app), `daily_history` (end-of-day net worth, written ONLY by the daily job) and `pending_orders` are columns on `games`.

## Architecture

**Rule: nothing invented except the money.** Prices, changes, market state and history must come from real data; show "—"/loading when missing, never placeholders or multipliers.

**Navigation** is plain state in `src/App.tsx` (no router): `activeTab` picks a view from `src/views/`, and a non-null `selectedSymbol` replaces everything with `StockDetailView`. The lobby (`GamesLobbyView`: create or join by code) is forced open while there is no active game.

**`src/context/TradingContext.tsx`** holds theme, the active game (`GameSaveData`, single state object + `gameRef`), my games, lobby, and the trade actions. Views consume it via `useTrading()`.
- Persisted positions are core fields only (`Position`); prices/P&L are derived (`PositionView`) via `summarizePortfolio` in `src/lib/portfolio.ts`, so price refreshes never trigger saves.
- `game.updatedAt` is always the server version. Local actions go through `updateGame(mutator)` → `opsRef` queue → debounced `flushSave()`. On `CONFLICT` the queued mutators are re-applied on top of the remote game, so mutators must be pure and return `null` when they no longer apply; on `INVALID_TRADES` the remote state wins and the user is told.
- An equity snapshot is appended every 15 min when all positions have fresh prices and the game is up to date (`processedRef`), so pending fills or splits never create false dips (`compactEquityHistory` downsamples old points). The chart uses `netWorthHistory` = `daily_history` (or a local reconstruction while the server one is stale) merged with those snapshots.
- `src/lib/engine.ts` (shared with the job) is the only place that changes money: `openPositionAt`, `closePositionAt`, `addOrder`, `removeOrder`, `resetGame` and `advanceGame`, which applies in chronological order dividends, splits, order fills and shorts that lost 100%. It is idempotent (fixed ids: `div_`, `split_`, `liq_`, `trade_<orderId>`).
- `src/lib/history.ts`: parses Yahoo charts into **unadjusted** prices (Yahoo back-adjusts for splits) plus corporate events, and `reconstructDailyHistory` replays trades against them.
- `src/lib/marketStatus.ts` `executionMode()`: `NOW`, `OPEN` (market closed → next open) or `FIRST_TRADE` (no real trading yet, e.g. an IPO before its first cross, or very delayed data → first bar with volume). Trades always use a quote fetched at that moment (`fetchFresh`), and ask again if the price moved over 1%.
- Pending orders reserve cash. `TRIGGER` orders (limit, stop-loss, take-profit; UI behind a Settings toggle, `apex_auto_orders_v1`) fill from 5-minute bars, so they also work with the app closed. An order cannot be cancelled once its market has opened.
- The ranking sorts by return % (games can start with different capital) and values every portfolio with live quotes at the same moment; 30/7-day periods use `daily_history`. Games with audit issues go last, unranked.

**Quotes** live in `src/hooks/useMarketQuotes.ts`: refreshes positions + watchlist + needed FX every 30 s (visible tab only); views request more with `ensureQuotes`/`mergeQuotes`. Last quotes are cached in `apex_quote_cache_v1`.

**Currencies:** prices stay in the asset's native currency (`quote.currency`, incl. subunits like `GBp`); cash and P&L are USD. Positions store `currency` and `entryFx`; FX comes from Yahoo `XXXUSD=X` quotes (`getFxRate`). Legacy positions without `currency` are treated as USD.

**Services (`src/services/`)**
- `marketApi.ts` — `fetchStockData`, `fetchBatchQuotes`, `fetchMarketHistory`, `fetchScreener` (real Yahoo lists: most active/gainers/losers by region, crypto, ETFs), `searchSymbols`, formatters (`formatCurrency` without a currency = game money with cents; with one = a price). The curated catalog lives in `src/data/catalog.ts`. Calls the Supabase function (in dev, the local `/api/market` first).
- `gamesHubApi.ts` — create/join/load/save/PIN/delete, plus localStorage: joined ids (`apex_joined_games_v1`), device tokens (`apex_game_tokens_v1`), pending-sync flags, and caches (`apex_games_registry_v8`, `apex_game_save_v8_<id>`).
- `supabaseService.ts` — plain `fetch` to PostgREST (reads + RPC) and row mapping; `@supabase/supabase-js` is only dynamically imported for the per-game realtime channel, to keep the initial bundle small.

Domain types live in `src/types/market.ts`.

**Dev:** `npm run dev` serves `/api/market` through a Vite middleware that runs `supabase/functions/market/index.ts` locally, so function changes can be tested before deploying them.

**Styling:** Tailwind with custom iOS tokens (`ios-blue`, `ios-bg-light/dark`, `shadow-ios-*`, ...) in `tailwind.config.js`; dark mode is class-based and toggled from the context. Layout is constrained to `max-w-md` (phone width).

localStorage keys use the `apex_` prefix (from the app's former name, "Apex Trade") with version suffixes like `_v8`; changing a suffix orphans existing users' local data.
