import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import fs from 'fs'

const BUILD_ID = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}`

/**
 * Al compilar, genera en dist/:
 *  - version.json: la app lo consulta para saber si hay una versión nueva.
 *  - precache.json: archivos que el service worker guarda para abrir la app sin conexión.
 */
function buildFilesPlugin(): Plugin {
  return {
    name: 'build-files',
    apply: 'build',
    generateBundle(_, bundle) {
      const emit = (fileName: string, data: unknown) => this.emitFile({ type: 'asset', fileName, source: JSON.stringify(data) })
      const publicFiles = fs.readdirSync('public').filter((f) => f !== 'sw.js')
      const built = Object.keys(bundle).filter((f) => f.startsWith('assets/'))
      emit('version.json', { buildId: BUILD_ID, buildTime: Date.now() })
      emit('precache.json', ['index.html', ...publicFiles, ...built])
    },
  }
}

// Dev-only: sirve /api/market con el mismo código que la función de Supabase
function marketApiDev(): Plugin {
  return {
    name: "market-api-dev",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !/^\/api\/market(\?|$)/.test(req.url)) return next();
        try {
          const mod = await server.ssrLoadModule("/supabase/functions/market/index.ts");
          const response: Response = await mod.default(new Request(`http://localhost${req.url}`, { method: req.method }));
          res.statusCode = response.status;
          response.headers.forEach((value, key) => res.setHeader(key, value));
          res.end(await response.text());
        } catch (error: any) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: error?.message || "dev proxy error" }));
        }
      });
    },
  };
}

// https://vite.dev/config/
export default defineConfig({
  base: './', // Relative paths for GitHub Pages compatibility
  plugins: [react(), marketApiDev(), buildFilesPlugin()],
  define: {
    __APP_BUILD_ID__: JSON.stringify(BUILD_ID),
  },
  server: {
    host: true, // Allow mobile devices on same Wi-Fi to connect
    port: 5173
  }
})
