import { Download, RefreshCw, Share, WifiOff } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useRegisterSW } from 'virtual:pwa-register/react'
import { useOnline } from '../lib/hooks'
import { useT } from '../lib/i18n'
import { Button } from '../ui/button'
import { EmptyState } from '../ui/misc'

// Older builds kept API answers in this service-worker cache; the per-user query cache replaced it.
if ('caches' in window) void caches.delete('api').catch(() => undefined)

type InstallEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> }

// Chrome fires this once, early, so it is caught at load and kept until the prompt is shown.
let deferred: InstallEvent | null = null
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault()
  deferred = e as InstallEvent
  emit()
})
window.addEventListener('appinstalled', () => {
  deferred = null
  emit()
})
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l))

const DISMISS_KEY = 'ms.installDismissedAt'
const VISITS_KEY = 'ms.visits'
const QUIET = 30 * 86400_000

const standalone = () => matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true
// iPhone, iPad (iPadOS reports a Mac with touch), Safari only: other iOS browsers have their own menus.
const iosSafari = () =>
  (/iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1)) && !/crios|fxios|edgios/i.test(navigator.userAgent)

// One visit per browser session; the install offer waits for a second visit so it never greets newcomers.
const visits = (() => {
  try {
    if (!sessionStorage.getItem(VISITS_KEY)) {
      sessionStorage.setItem(VISITS_KEY, '1')
      localStorage.setItem(VISITS_KEY, String(Number(localStorage.getItem(VISITS_KEY) ?? 0) + 1))
    }
    return Number(localStorage.getItem(VISITS_KEY) ?? 0)
  } catch {
    return 0
  }
})()

function dismissedRecently() {
  try {
    return Date.now() - Number(localStorage.getItem(DISMISS_KEY) ?? 0) < QUIET
  } catch {
    return false
  }
}

/** Update offer first (it matters more), otherwise the install offer. Neither reloads or installs on its own. */
export function PwaPrompts() {
  const t = useT()
  const {
    needRefresh: [needRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisteredSW(_url, reg) {
      if (reg) setInterval(() => reg.update().catch(() => undefined), 60 * 60_000)
    },
  })
  const install = useSyncExternalStore(subscribe, () => deferred)
  const [hidden, setHidden] = useState(dismissedRecently)
  const ios = !install && iosSafari()
  const offerInstall = !needRefresh && !hidden && visits >= 2 && !standalone() && (!!install || ios)
  const later = () => {
    setHidden(true)
    try {
      localStorage.setItem(DISMISS_KEY, String(Date.now()))
    } catch {
      /* private mode: hidden for this visit only */
    }
  }
  return (
    <AnimatePresence>
      {needRefresh ? (
        <Prompt key="update" icon={<RefreshCw />} title={t('common.updateReady')}>
          <Button size="sm" variant="primary" onClick={() => updateServiceWorker(true)}>
            {t('common.reload')}
          </Button>
        </Prompt>
      ) : offerInstall ? (
        <Prompt key="install" icon={ios ? <Share /> : <Download />} title={t('pwa.install.title')} hint={t(ios ? 'pwa.install.ios' : 'pwa.install.hint')}>
          <Button size="sm" variant="ghost" onClick={later}>
            {t('pwa.later')}
          </Button>
          {install && (
            <Button
              size="sm"
              variant="primary"
              onClick={async () => {
                await install.prompt().catch(() => undefined)
                const { outcome } = await install.userChoice.catch(() => ({ outcome: 'dismissed' }))
                deferred = null
                emit()
                if (outcome !== 'accepted') later()
              }}
            >
              {t('pwa.install.action')}
            </Button>
          )}
        </Prompt>
      ) : null}
    </AnimatePresence>
  )
}

function Prompt({ icon, title, hint, children }: { icon: ReactNode; title: string; hint?: string; children: ReactNode }) {
  return (
    <motion.div
      role="status"
      initial={{ opacity: 0, y: 24, scale: 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 16, scale: 0.98 }}
      transition={{ type: 'spring', stiffness: 420, damping: 32 }}
      className="fixed inset-x-4 bottom-[calc(6rem+env(safe-area-inset-bottom))] z-[75] mx-auto flex max-w-sm items-center gap-3 rounded-2xl border border-line bg-surface px-4 py-3 shadow-card md:right-5 md:bottom-5 md:left-auto md:mx-0 md:max-w-md"
    >
      <motion.span
        className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-text [&_svg]:size-4"
        initial={{ rotate: -20, scale: 0.6 }}
        animate={{ rotate: 0, scale: 1 }}
        transition={{ type: 'spring', stiffness: 500, damping: 14, delay: 0.08 }}
      >
        {icon}
      </motion.span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{title}</span>
        {hint && <span className="block text-xs text-fg-3">{hint}</span>}
      </span>
      <span className="flex items-center gap-1.5">{children}</span>
    </motion.div>
  )
}

/** Shown instead of an error when a page could not load because the device is offline; retries on reconnect. */
export function OfflineFallback({ onRetry, className }: { onRetry: () => void; className?: string }) {
  const t = useT()
  const online = useOnline()
  useEffect(() => {
    window.addEventListener('online', onRetry)
    return () => window.removeEventListener('online', onRetry)
  }, [onRetry])
  return (
    <EmptyState
      className={className}
      icon={
        <span className="relative flex">
          <span className="absolute inset-0 animate-ping rounded-full bg-accent/30 motion-reduce:hidden" aria-hidden />
          <WifiOff className="relative size-5" />
        </span>
      }
      title={t('pwa.offline.title')}
      hint={t('pwa.offline.hint')}
      action={
        <Button size="sm" icon={<RefreshCw className="size-4" />} loading={!online} onClick={onRetry}>
          {online ? t('common.retry') : t('pwa.offline.waiting')}
        </Button>
      }
    />
  )
}

export const isOfflineError = (e: unknown) => !navigator.onLine || (e as { code?: string } | null)?.code === 'network'
