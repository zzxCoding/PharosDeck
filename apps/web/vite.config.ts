import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:18443',
        changeOrigin: false,
      },
      '/mcp': {
        target: 'http://127.0.0.1:18443',
        changeOrigin: false,
      },
      '/healthz': {
        target: 'http://127.0.0.1:18443',
        changeOrigin: false,
      },
      '/readyz': {
        target: 'http://127.0.0.1:18443',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
});
