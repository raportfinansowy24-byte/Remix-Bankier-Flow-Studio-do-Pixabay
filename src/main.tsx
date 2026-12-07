import {createRoot} from 'react-dom/client';
import {registerSW} from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

const SW_UPDATE_INTERVAL_MS = 60 * 60 * 1000;

const updateSW = registerSW({
  onNeedRefresh() {
    void updateSW(true);
  },
  onRegisteredSW(swUrl, registration) {
    if (!registration || import.meta.env.DEV) {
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

createRoot(document.getElementById('root')!).render(<App />);
