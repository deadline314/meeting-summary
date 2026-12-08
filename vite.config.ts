import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

const DIAGRAM = /node_modules\/(mermaid|@mermaid-js|cytoscape[\w-]*|katex|dagre-d3-es|@iconify)\//

export default defineConfig({
  // Ties the browser's saved query data to one build: a new deploy starts fresh.
  define: { 'import.meta.env.VITE_BUILD_ID': JSON.stringify(String(Date.now())) },
  plugins: [
    react(),
    tailwindcss(),
    // E2E runs use their own throwaway local state so screenshots are deterministic.
    cloudflare({ persistState: process.env.E2E ? { path: '.wrangler/e2e' } : true }),
    VitePWA({
      registerType: 'prompt',
      injectRegister: false,
      manifest: false, // served from public/manifest.webmanifest
      workbox: {
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/(api|auth|ws|mcp|files)\//],
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        // Diagram code (~3 MB) is fetched only by pages that draw one, then kept for offline use.
        globIgnores: ['assets/diagram/**'],
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.pathname.startsWith('/assets/diagram/'),
            handler: 'CacheFirst',
            options: { cacheName: 'diagram', expiration: { maxEntries: 150, maxAgeSeconds: 30 * 86400 } },
          },
          {
            urlPattern: ({ url }) => url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/auth'),
            handler: 'NetworkFirst',
            method: 'GET',
            options: { cacheName: 'api', networkTimeoutSeconds: 4, expiration: { maxEntries: 200, maxAgeSeconds: 7 * 86400 } },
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
