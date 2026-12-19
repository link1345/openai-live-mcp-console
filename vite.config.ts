import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  publicDir: false,
  build: { outDir: 'dist', sourcemap: false },
  server: {
    strictPort: true,
    allowedHosts: ['127.0.0.1'],
    // Keep server files and local MCP credentials out of the dev file server.
    fs: { strict: true, allow: ['index.html', 'client', 'shared', 'node_modules'] },
  },
});
