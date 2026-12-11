import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  // Relative asset paths so the production build loads from file://
  base: './',
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // The dev app's data folder (database, WhatsApp sessions, caches) changes constantly.
    watch: { ignored: ['**/.dev-data/**', '**/release/**'] },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome140',
  },
});
