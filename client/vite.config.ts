import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const fromRoot = (p: string) => fileURLToPath(new URL(p, import.meta.url));

const SERVER = process.env.GOK_SERVER_ORIGIN ?? 'http://127.0.0.1:8787';

export default defineConfig({
  plugins: [react(), tailwindcss()],

  resolve: {
    alias: {
      // The client compiles the engine from source rather than consuming a build, so
      // there is exactly one copy of the rules in the repo and no publish step between
      // changing them and playing against them.
      '@gok/engine': fromRoot('../engine/mod.ts'),
      '@gok/shared': fromRoot('../shared/mod.ts'),
      '@gok/tutorial': fromRoot('../tutorial/mod.ts'),
      '@gok/bot': fromRoot('../bot/mod.ts'),
      // `shared/` is a Deno workspace member and sits outside this package, so Node
      // resolution from inside it never reaches `client/node_modules`. The engine needs
      // no such bridge; it is the one package with no dependencies at all.
      zod: fromRoot('./node_modules/zod'),
    },
  },

  server: {
    port: 5173,
    // Needed because the engine sources live above this package's root.
    fs: { allow: ['..'] },
    proxy: {
      '/api': { target: SERVER, changeOrigin: true },
      '/ws': { target: SERVER.replace(/^http/, 'ws'), ws: true },
    },
  },

  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
