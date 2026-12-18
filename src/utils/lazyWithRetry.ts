import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

const RELOAD_STORAGE_KEY = 'bfs_dynamic_import_reload_at';
const RELOAD_COOLDOWN_MS = 15_000;
const RETRY_DELAYS_MS = [400, 900, 1600];

export function isDynamicImportError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : typeof error === 'string'
      ? error
      : '';
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk [\w-]+ failed|Outdated Optimize Dep/i.test(
    message,
  );
}

async function clearStaleWorkboxCaches(): Promise<void> {
  if (typeof window === 'undefined' || !('caches' in window)) return;
  try {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.includes('workbox') || key.includes('vite'))
        .map((key) => caches.delete(key)),
    );
  } catch {
    // Ignore cache cleanup errors in restricted browsing contexts.
  }
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function importWithRetry<T>(importer: () => Promise<T>): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await importer();
    } catch (error) {
      lastError = error;
      if (!isDynamicImportError(error)) {
        throw error;
      }

      if (attempt < RETRY_DELAYS_MS.length) {
        await clearStaleWorkboxCaches();
        await waitMs(RETRY_DELAYS_MS[attempt]);
        continue;
      }
    }
  }

  if (typeof window !== 'undefined' && navigator.onLine !== false) {
    try {
      const now = Date.now();
      const lastReloadRaw = window.sessionStorage.getItem(RELOAD_STORAGE_KEY);
      const lastReloadAt = lastReloadRaw ? Number(lastReloadRaw) : 0;
      if (!Number.isFinite(lastReloadAt) || now - lastReloadAt > RELOAD_COOLDOWN_MS) {
        window.sessionStorage.setItem(RELOAD_STORAGE_KEY, String(now));
        await clearStaleWorkboxCaches();
        window.location.reload();
        return await new Promise<T>((_resolve, reject) => {
          window.setTimeout(() => reject(lastError), 3000);
        });
      }
    } catch {
      // Ignore sessionStorage or reload restrictions and surface error to ErrorBoundary.
    }
  }

  throw lastError;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyWithRetry<T extends ComponentType<any>>(
  importer: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(() => importWithRetry(importer));
}
