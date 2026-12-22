# Stock Game

Juego de inversión en bolsa con dinero ficticio y **precios reales** de todo el mundo (Yahoo Finance). Es una web instalable en el móvil: compras, ventas en corto, varias partidas, ranking y sincronización entre dispositivos.

**Jugar:** https://cobosortamanuel.github.io/stock-game/

## Desarrollo

```bash
npm install
npm run dev            # http://localhost:5173 (también desde el móvil en la misma red)
npm test               # cálculos de dinero y SQL del servidor (Postgres en memoria)
npm run build          # comprueba tipos y compila en dist/
npm run check-catalog  # avisa de empresas del catálogo que ya no cotizan
```

## Publicación

1. **Web:** al subir cambios a `main`, GitHub Actions pasa las pruebas y publica en GitHub Pages.
2. **Función de mercado** (`supabase/functions/market`), sólo si ha cambiado:
   `npx supabase functions deploy market --project-ref vvxfewktdsltzsxfumio --no-verify-jwt`
3. **Base de datos** (`supabase/migrations`): ejecutar a mano, en orden, los archivos nuevos en Supabase > SQL Editor.

Los detalles técnicos están en [CLAUDE.md](CLAUDE.md).
