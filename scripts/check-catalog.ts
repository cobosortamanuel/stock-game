// Revisa el catálogo contra Yahoo: npm run check-catalog
// Avisa de símbolos sin precio, parados (salieron de bolsa) o cuyo nombre ya no coincide (otra empresa).

import { POPULAR_SYMBOLS } from '../src/data/catalog';
import market from '../supabase/functions/market/index';

const STALE_DAYS = 7;
/** Nombres que Yahoo escribe de otra forma, ya comprobados */
const KNOWN_ALIASES = new Set(['ITX.MC', 'BBVA.MC', 'IAG.MC', '0981.HK']);

const words = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[^a-z0-9 ]/g, ' ').split(' ').filter((w) => w.length > 1).map((w) => w.slice(0, 5));

async function main() {
  const symbols = POPULAR_SYMBOLS.map((s) => s.symbol);
  const quotes = new Map<string, any>();
  for (let i = 0; i < symbols.length; i += 100) {
    const url = `http://localhost/?symbols=${encodeURIComponent(symbols.slice(i, i + 100).join(','))}`;
    const data = await (await market(new Request(url))).json();
    for (const r of data.spark?.result ?? []) {
      const meta = r.response?.[0]?.meta;
      if (meta) quotes.set(meta.symbol, meta);
    }
  }

  const problems: string[] = [];
  for (const { symbol, name } of POPULAR_SYMBOLS) {
    const q = quotes.get(symbol);
    if (!q?.regularMarketPrice) {
      problems.push(`${symbol} (${name}): sin precio`);
      continue;
    }
    const days = (Date.now() / 1000 - q.regularMarketTime) / 86400;
    if (days > STALE_DAYS) problems.push(`${symbol} (${name}): sin cotizar desde hace ${Math.round(days)} días`);
    const real = q.longName || q.shortName || '';
    if (real && !KNOWN_ALIASES.has(symbol) && !words(name).some((w) => words(real).includes(w))) {
      problems.push(`${symbol}: en la app es "${name}" y en Yahoo "${real}"`);
    }
  }
  console.log(`${POPULAR_SYMBOLS.length} valores revisados, ${problems.length} con problemas.`);
  problems.forEach((p) => console.log(`  - ${p}`));
  if (problems.length > 0) process.exit(1);
}

main();
