import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, Server } from 'node:http';
import { createRequire } from 'node:module';
import uiPackage from './package.json';

const corePort = process.env.KIN_PORT?.trim() || '54321';
const coreOrigin = `http://127.0.0.1:${/^\d{1,5}$/.test(corePort) && Number(corePort) > 0 && Number(corePort) <= 65535 ? corePort : '54321'}`;

export default defineConfig(() => {
  let developmentListener: Server | null = null;
  const isAllowedApiRequest = ({ headers }: IncomingMessage): boolean => {
    const address = developmentListener?.address();
    if (!address || typeof address === 'string') return false;
    const hosts = [`127.0.0.1:${address.port}`, `localhost:${address.port}`];
    const origins = hosts.map(host => `http://${host}`);
    return Boolean(headers.host && hosts.includes(headers.host)) &&
      (!headers.origin || origins.includes(headers.origin) || headers.origin === 'tauri://localhost') &&
      headers['sec-fetch-site'] !== 'cross-site';
  };

  return {
    base: './',
    plugins: [
      react(),
      {
        name: 'kin-font-licenses',
        apply: 'build',
        generateBundle() {
          const require = createRequire(import.meta.url);
          const notices = Object.keys(uiPackage.dependencies)
            .filter(name => name.startsWith('@fontsource-variable/'))
            .map(name => `${name}\n\n${readFileSync(require.resolve(`${name}/LICENSE`), 'utf8').trimEnd()}`);
          this.emitFile({ type: 'asset', fileName: 'assets/font-licenses.txt', source: `${notices.join('\n\n')}\n` });
        },
      },
      {
        name: 'kin-security-headers',
        configureServer(server) {
          developmentListener = server.httpServer;
          server.middlewares.use('/api', (req, res, next) => {
            if (!isAllowedApiRequest(req)) {
              res.statusCode = 403;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Forbidden: Cross-site or unauthorized proxy request rejected.' }));
              return;
            }
            next();
          });
        },
      },
    ],
    clearScreen: false,
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      proxy: {
        '^/api(?:/|\\?|$)': {
          target: coreOrigin,
          changeOrigin: true,
          configure: (proxy) => {
            proxy.on('proxyReq', (proxyReq, req) => {
              if (!isAllowedApiRequest(req)) {
                proxyReq.destroy(new Error('Vite proxy rejected cross-origin request'));
                return;
              }
              if (req.headers.origin) {
                // The proxy has already checked the browser origin against its own listener.
                proxyReq.setHeader('Origin', coreOrigin);
              }
            });
            proxy.on('proxyRes', (proxyRes, req) => {
              if (req.headers.origin && proxyRes.headers['access-control-allow-origin'] === coreOrigin) {
                proxyRes.headers['access-control-allow-origin'] = req.headers.origin;
              }
            });
          },
        },
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks: {
            vendor: ['react', 'react-dom'],
            lucide: ['lucide-react'],
          },
        },
      },
      chunkSizeWarningLimit: 600,
    },
    envPrefix: ['VITE_', 'TAURI_'],
  };
});
