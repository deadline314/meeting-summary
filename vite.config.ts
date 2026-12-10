import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

const DIAGRAM = /node_modules\/(mermaid|@mermaid-js|cytoscape[\w-]*|katex|dagre-d3-es|@iconify)\//

export default defineConfig({
  // Ties the browser's saved query data to one build: a new deploy starts fresh.
  define: { 'import.meta.env.VITE_BUILD_ID': JSON.stringify(String(Date.now())) },
  // The image codecs load their own .wasm next to them; pre-bundling would move the JS away from
  // it (and, in dev, reload the page the first time an image is compressed).
  optimizeDeps: { exclude: ['@jsquash/png', '@jsquash/webp'] },
  plugins: [
    react(),
    tailwindcss(),
    // E2E runs use their own throwaway local state so screenshots are deterministic.
    // The PWA checks run a production build next to the dev server, on a database of their own.
    cloudflare({ persistState: process.env.E2E ? { path: process.env.E2E_STATE ?? '.wrangler/e2e' } : true }),
    VitePWA({
      registerType: 'prompt',
      injectRegister: false,
      manifest: false, // served from public/manifest.webmanifest
      workbox: {
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/(api|auth|ws|mcp|files)\//],
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        // Diagram code (~3 MB) is fetched only by pages that draw one, then kept for offline use.
        // Store screenshots and iOS launch images are read by the OS, never by the page.
        globIgnores: ['assets/diagram/**', 'screenshots/**', 'splash/**'],
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.pathname.startsWith('/assets/diagram/'),
            handler: 'CacheFirst',
            options: { cacheName: 'diagram', expiration: { maxEntries: 150, maxAgeSeconds: 30 * 86400 } },
          },
          // API answers are never stored here: the signed-in person's data lives only in the
          // per-user query cache (cleared on sign-out). Server pages opened offline get offline.html.
          {
            urlPattern: ({ request, url }) => request.mode === 'navigate' && /^\/(api|auth|files)\//.test(url.pathname),
            handler: 'NetworkOnly',
            options: { precacheFallback: { fallbackURL: '/offline.html' } },
          },
        ],
      },
    }),
  ],
  resolve: { alias: { '@client': '/src/client', '@shared': '/src/shared' } },
  build: {
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        // Mermaid and its renderers go to their own folder so the service worker can skip precaching them.
        chunkFileNames: (c) => (c.moduleIds.some((id) => DIAGRAM.test(id)) ? 'assets/diagram/[name]-[hash].js' : 'assets/[name]-[hash].js'),
      },
    },
  },
})
