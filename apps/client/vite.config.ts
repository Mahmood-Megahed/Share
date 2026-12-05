import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
export default defineConfig({
  plugins: [react(), tailwindcss(), ...(process.env['LANTERN_HTTPS'] === 'true' ? [basicSsl()] : [])],
  server: { host: '0.0.0.0', port: 5173, strictPort: true, proxy: { '/api/lan-info': { target: 'http://127.0.0.1:8787' }, '/ws': { target: 'ws://127.0.0.1:8787', ws: true } } },
  build: { target: 'es2023', rolldownOptions: { output: { codeSplitting: { maxSize: 360 * 1024, groups: [{ name: 'motion', test: /node_modules[\\/](framer-motion|motion-dom|motion-utils)[\\/]/, priority: 2, maxSize: 360 * 1024 }, { name: 'vendor', test: /node_modules[\\/]/, maxSize: 360 * 1024 }] } } } }, 
});
