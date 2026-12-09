import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

// Cloud dashboard (live view + administrator console). Deployed to Vercel or Render.
export default defineConfig({
  root: resolve(__dirname, 'portal'),
  publicDir: resolve(__dirname, 'public'),
  plugins: [react()],
  build: { outDir: resolve(__dirname, 'dist-portal'), emptyOutDir: true },
  server: {
    host: '127.0.0.1',
    port: 5175,
    strictPort: true,
    fs: { allow: [resolve(__dirname)] },
    proxy: { '/api': process.env.CLOUD_API_TARGET || 'http://127.0.0.1:3100' },
  },
});
