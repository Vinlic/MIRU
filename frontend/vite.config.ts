import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * MediaPipe's FilesetResolver dynamically imports the Emscripten loader from
 * /hand/wasm/vision_wasm_internal.js. In dev the request can carry a `?import`
 * query, which Vite's transform middleware rejects for files in public/ ("This
 * file is in /public and will be copied as-is"). Serve that loader raw before
 * Vite's internal middleware so the worker can start in dev too.
 */
function rawWasmLoaderPlugin(): Plugin {
  return {
    name: 'miru-raw-wasm-loader',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url || '').split('?')[0];
        if (url === '/hand/wasm/vision_wasm_internal.js') {
          const file = path.resolve(rootDir, 'public/hand/wasm/vision_wasm_internal.js');
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
          fs.createReadStream(file).pipe(res);
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), rawWasmLoaderPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5180,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8788',
        changeOrigin: true,
        ws: true,
      },
      '/user-models': {
        target: 'http://127.0.0.1:8788',
        changeOrigin: true,
      },
      '/cloth-profiles': {
        target: 'http://127.0.0.1:8788',
        changeOrigin: true,
      },
    },
  },
  optimizeDeps: {
    // The package resolves its WASM module via import.meta.url; keeping it
    // unbundled lets Vite rewrite the asset URL correctly in dev as well.
    exclude: ['momo-ultra-light-fast-generic-face-detector'],
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 2500,
  },
});
