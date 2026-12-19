import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'url';   // CRUSHER

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@crusher': fileURLToPath(new URL('../server/crusher', import.meta.url)) } },   // CRUSHER: один движок на клиент и сервер
  server: {
    proxy: {
      '/api': 'http://localhost:3001',
    },
  },
  build: {
    outDir: 'dist',
    chunkSizeWarningLimit: 1500,
  },
});
