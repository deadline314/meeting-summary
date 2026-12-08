import { animate, motion, useReducedMotion } from 'motion/react'
import { useLayoutEffect, useRef } from 'react'
import { cx } from './cx'

const EASE = [0.22, 1, 0.36, 1] as const

/**
 * A number that rolls from what it showed before (0 the first time) to `value`.
 * The text is written straight into the element, so a roll never re-renders React.
 */
export function CountUp({ value, format = String, delay = 0, className, name }: { value: number; format?: (n: number) => string; delay?: number; className?: string; /** data-countup, for tests */ name?: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const shown = useRef(0)
  const reduce = useReducedMotion()
  const label = format(value)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const from = shown.current
    if (reduce || from === value) {
      shown.current = value
      el.textContent = label
      return
    }
    el.textContent = format(from)
    const run = animate(from, value, {
      duration: 0.6,
      delay,
      ease: EASE,
      onUpdate: (v) => {
        shown.current = v
        el.textContent = format(v)
      },
      onComplete: () => (el.textContent = label),
    })
    return () => run.stop()
    // format is usually an inline function: the label stands in for it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, label, reduce, delay])
  return <span ref={ref} data-countup={name} className={cx('tabular-nums', className)} />
}

/**
 * Fills its box to `value` (0–1) by scaling, so growing and data updates never trigger layout.
 * Updates glide from the old length to the new one instead of starting over.
 */
export function Bar({ value, vertical, delay = 0, className }: { value: number; vertical?: boolean; delay?: number; className?: string }) {
  const v = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
  return (
    <motion.span
      aria-hidden
      className={cx('block size-full', vertical ? 'origin-bottom' : 'origin-left', className)}
      initial={vertical ? { scaleY: 0 } : { scaleX: 0 }}
      animate={vertical ? { scaleY: v } : { scaleX: v }}
      transition={{ type: 'spring', stiffness: 160, damping: 24, delay }}
    />
  )
}
