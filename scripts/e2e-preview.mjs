// Production build on :5175 for the PWA checks (the dev server on :5174 has no service worker).
// Own throwaway database, so it never shares state files with the dev server.
import { execSync, spawn } from 'node:child_process'
import { rmSync } from 'node:fs'

const STATE = '.wrangler/e2e-pwa'
// Two wrangler runs starting together clash on a port ("bad port"): wait until the dev server on :5174 is up.
for (let i = 0; i < 180; i++) {
  if (await fetch('http://localhost:5174/api/health').then((r) => r.ok, () => false)) break
  await new Promise((ok) => setTimeout(ok, 1000))
}
rmSync(STATE, { recursive: true, force: true })
execSync(`npx wrangler d1 migrations apply DB --local --persist-to ${STATE}`, { stdio: 'inherit' })
const env = { ...process.env, E2E: '1', E2E_STATE: STATE }
execSync('npx vite build --logLevel warn', { stdio: 'inherit', env })
const child = spawn('npx', ['vite', 'preview', '--port', '5175', '--strictPort'], { stdio: 'inherit', shell: true, env })
const stop = () => child.kill()
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
child.on('exit', (code) => process.exit(code ?? 0))
