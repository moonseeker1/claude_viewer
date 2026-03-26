import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';

export default defineConfig({
  plugins: [react()],
  root: 'src/renderer',
  resolve: {
    alias: {
      '@renderer': resolve(__dirname, 'src/renderer'),
      '@shared': resolve(__dirname, 'src/shared'),
      '@main': resolve(__dirname, 'src/main'),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      // Proxy API requests to backend, but skip Vite module requests
      // that happen to have URLs starting with /api/ (e.g. @renderer/api/index.ts)
      '/api': {
        target: 'http://127.0.0.1:3000',
        bypass(req) {
          const url = req.url;
          // Vite transforms source files via its own pipeline — never proxy them
          if (/\.(tsx?|jsx?|css)($|\?)/.test(url)) {
            return req.url;
          }
          // Vite internal requests (HMR, dependencies)
          if (url.includes('/@') || url.includes('?import')) {
            return req.url;
          }
          return undefined;
        },
      },
    },
  },
  build: {
    outDir: '../../out/renderer',
    emptyOutDir: true,
  },
});
