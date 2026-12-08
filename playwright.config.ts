import { defineConfig, devices } from '@playwright/test'

// Acceptance runs: every spec runs on desktop + mobile, light + dark, and saves screenshots
// for the ticket's Commit section (pm/meeting-summary/images/).
const desktop = { viewport: { width: 1440, height: 900 } }
const mobile = { ...devices['Pixel 7'], viewport: { width: 390, height: 844 } }

export default defineConfig({
  testDir: 'e2e',
  timeout: 90_000,
  fullyParallel: false,
  workers: 4,
  reporter: process.env.CI ? [['list']] : [['./e2e/progress-reporter.ts']],
  use: { baseURL: 'http://localhost:5174', trace: 'retain-on-failure', locale: 'zh-TW' },
  webServer: [
    { command: 'node scripts/e2e-server.mjs', url: 'http://localhost:5174/api/health', reuseExistingServer: false, timeout: 180_000 },
    // Production build with the service worker, for pwa.spec.ts.
    { command: 'node scripts/e2e-preview.mjs', url: 'http://localhost:5175/api/health', reuseExistingServer: false, timeout: 360_000 },
  ],
  projects: [
    { name: 'desktop-light', testIgnore: /pwa-update/, use: { ...desktop, colorScheme: 'light' } },
    { name: 'desktop-dark', testIgnore: /pwa-update/, use: { ...desktop, colorScheme: 'dark' } },
    { name: 'mobile-light', testIgnore: /pwa-update/, use: { ...mobile, colorScheme: 'light' } },
    { name: 'mobile-dark', testIgnore: /pwa-update/, use: { ...mobile, colorScheme: 'dark' } },
    // Changes the shared production build's worker script, so it runs alone at the end.
    { name: 'pwa-update', testMatch: /pwa-update\.spec\.ts/, dependencies: ['desktop-light', 'desktop-dark', 'mobile-light', 'mobile-dark'], use: { ...desktop, colorScheme: 'light' } },
  ],
})
