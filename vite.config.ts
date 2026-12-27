import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // Auf GitHub Pages liegt die App unter /OCR/, lokal/auf eigenem Server unter /
  base: process.env.GITHUB_ACTIONS ? '/OCR/' : '/',
  plugins: [react()],
  server: { host: '0.0.0.0', port: 5173 },
  preview: { host: '0.0.0.0', port: 4173 },
});
