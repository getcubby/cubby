import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import pankowPlugin from '@cloudron/pankow/vite-plugin';
import { resolve } from 'path';
import { existsSync } from 'fs';

const apiTarget = process.env.VITE_API_PROXY || 'http://localhost:3000';
const hmrClientPort = process.env.VITE_HMR_CLIENT_PORT ? Number(process.env.VITE_HMR_CLIENT_PORT) : null;

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    pankowPlugin({ versionCheck: true }),
    vue(),
    {
      name: 'resolve-monaco-worker-imports',
      resolveId(source) {
        if (source.includes('?worker') && source.startsWith('monaco-editor/')) {
          const cleanId = source.replace(/\?worker$/, '');
          const filePath = resolve('node_modules/', cleanId + '.js');
          if (existsSync(filePath)) return filePath + '?worker';
        }
      },
    },
  ],
  server: {
    ...(hmrClientPort ? { host: true, strictPort: true, ws: { protocol: 'wss', clientPort: hmrClientPort } } : {}),
    fs: {
      // Allow serving files from one level up to the project root for monaco editor assets
      allow: ['..','../..','../../..']
    },
    // Same-origin API in dev (no VITE_API_ORIGIN). Backend default port matches server.js.
    proxy: {
      '/api': apiTarget,
      '/auth': apiTarget,
      '^/filedrop/[^/]+$': {
        target: apiTarget,
        changeOrigin: true,
        bypass: (req, _res, _options) => {
          const accept = req.headers.accept || '';
          if (accept.includes('text/html')) {
            return '/filedrop.html';
          }
        },
      },
      '^/share-password/[^/]+$': {
        target: apiTarget,
        changeOrigin: true,
        bypass: (req, _res, _options) => {
          const accept = req.headers.accept || '';
          if (accept.includes('text/html')) {
            return '/share-password.html';
          }
        },
      },
    },
  },
  // https://vitejs.dev/guide/build.html#multi-page-app
  build: {
    sourcemap: true,
    rollupOptions: {
      input: {
        index: resolve('index.html'),
        filedrop: resolve('filedrop.html'),
        sharePassword: resolve('share-password.html'),
      },
    },
    outDir: '../frontend-dist',
    emptyOutDir: true, // by default false for outDir outside current folder
    chunkSizeWarningLimit: 5000,  // really don't care so avoid warning
  },
});
