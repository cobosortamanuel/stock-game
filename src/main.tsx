import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import { initVersionChecker } from './services/versionChecker'

// Initialize Auto-Update version detection
initVersionChecker();

// Service worker (sólo en la app publicada): guarda la app para poder abrirla sin conexión
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', async () => {
    try {
      await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);
      const registration = await navigator.serviceWorker.ready;
      registration.active?.postMessage({ type: 'PRECACHE' });
    } catch (err) {
      console.log('Service worker no disponible:', err);
    }
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
