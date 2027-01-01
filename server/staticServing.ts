import type { Express } from 'express';
import express from 'express';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';

/**
 * Dev (Vite middleware) / prod (static dist + SPA fallback) serving extracted
 * from server.ts bootstrap (behaviour-preserving). In dev it also registers
 * the service-worker kill script and the workbox passthrough.
 */
export async function registerStaticServing(
  app: Express,
  server: http.Server,
  rootDir: string,
): Promise<void> {
if (process.env.NODE_ENV !== 'production') {
  app.get(['/dev-sw.js', '/sw.js'], (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(
      `self.addEventListener('install', () => self.skipWaiting());\n` +
        `self.addEventListener('activate', (event) => {\n` +
        `  event.waitUntil(self.registration.unregister().then(() => self.clients.matchAll()).then((clients) => {\n` +
        `    clients.forEach((client) => client.navigate(client.url));\n` +
        `  }).catch(() => {}));\n` +
        `});\n`,
    );
  });

  app.get(/^\/workbox-[a-zA-Z0-9_-]+\.js$/, (req, res, next) => {
    const filename = path.basename(req.path);
    const candidate = path.join(rootDir, 'dev-dist', filename);
    if (fs.existsSync(candidate)) {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(candidate);
      return;
    }
    next();
  });

  const vite = await createViteServer({
    server: {
      middlewareMode: true,
      hmr: false,
      allowedHosts: true,
      ws: {
        server,
        path: '/__vite_hmr',
      },
    },
    appType: 'spa',
  });
  app.use(vite.middlewares);
} else {
  const distDir = path.join(rootDir, 'dist');
  app.use(express.static(distDir));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
}
}
