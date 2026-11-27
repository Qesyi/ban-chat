import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// The browser only ever talks to Vite (localhost:5173). Vite quietly forwards these paths to
// the real server. We use 127.0.0.1, not "localhost": on newer Node versions "localhost" can
// resolve to IPv6, where our server isn't listening.
const API = 'http://127.0.0.1:3000'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // Fixed port: the server only accepts WebSockets from http://localhost:5173 (CLIENT_ORIGIN).
    // If 5173 is busy, fail loudly instead of silently moving to 5174 and getting a confusing 403.
    port: 5173,
    strictPort: true,
    proxy: {
      '/auth': API,
      '/rooms': API,
      '/dms': API,
      '/search': API,
      '/users': API,
      '/ws': { target: API, ws: true },
    },
  },
})
