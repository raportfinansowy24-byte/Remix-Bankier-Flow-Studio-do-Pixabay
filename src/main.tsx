import {createRoot} from 'react-dom/client';
import {registerSW} from 'virtual:pwa-register';
import App from './App.tsx';
import {ErrorBoundary} from './components/ErrorBoundary.tsx';
import './index.css';

const SW_UPDATE_INTERVAL_MS = 60 * 60 * 1000;

try {
  if (import.meta.env.DEV && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    void navigator.serviceWorker
      .getRegistrations()
      .then(async (regs) => {
        if (regs.length === 0) return;
        await Promise.all(regs.map((reg) => reg.unregister()));
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(keys.filter((k) => k.includes('workbox')).map((k) => caches.delete(k)));
        }
      })
      .catch(() => {});
  } else if (!import.meta.env.DEV && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    const updateSW = registerSW({
      onNeedRefresh() {
        void updateSW(true);
      },
      onRegisteredSW(swUrl, registration) {
        if (!registration) {
          return;
        }

        setInterval(async () => {
          if (registration.installing || !navigator) return;
          if ('connection' in navigator && !navigator.onLine) return;

          try {
            const resp = await fetch(swUrl, {
              cache: 'no-store',
              headers: {
                cache: 'no-store',
                'cache-control': 'no-cache',
              },
            });
            const contentType = resp.headers.get('content-type') || '';
            if (
              resp.ok &&
              !resp.redirected &&
              (contentType.includes('javascript') || contentType.includes('ecmascript'))
            ) {
              await registration.update();
            }
          } catch {
            // Ignore transient offline or proxy errors during background SW update checks.
          }
        }, SW_UPDATE_INTERVAL_MS);
      },
      onRegisterError() {
        // Ignore transient SW registration errors (e.g. iframe restrictions or offline preview proxy).
      },
    });
  }
} catch {
  // Ignore synchronous SecurityError when navigator.serviceWorker is blocked in restricted iframes.
}

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);
