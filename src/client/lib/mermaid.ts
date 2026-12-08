import mermaid from 'mermaid'

// Rendered SVG by theme + source, so re-rendering the same Markdown (live preview) does not flash back to code.
// ponytail: cleared wholesale at 50 entries; an LRU if people keep many large diagrams open.
const cache = new Map<string, string>()
let seq = 0
let configured = ''

/** Semantic tokens resolved to hex: Mermaid derives shades from them and cannot parse the token colour functions. */
function themeVars(scope: HTMLElement) {
  const probe = document.createElement('span')
  probe.style.display = 'none'
  scope.appendChild(probe)
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
  const hex = (token: string) => {
    probe.style.color = `var(--t-${token})`
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillStyle = getComputedStyle(probe).color
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
    return '#' + [r, g, b].map((n = 0) => n.toString(16).padStart(2, '0')).join('')
  }
  const [surface, surface2, surface3, line, lineStrong, fg, fg2, fg3, accent, accentSoft, accentFg, info, infoSoft, warning, warningSoft] = [
    'surface', 'surface-2', 'surface-3', 'line', 'line-strong', 'fg', 'fg-2', 'fg-3', 'accent', 'accent-soft', 'accent-fg', 'info', 'info-soft', 'warning', 'warning-soft',
  ].map(hex)
  const fontFamily = getComputedStyle(scope).fontFamily
  probe.remove()
  return {
    darkMode: document.documentElement.dataset.mode === 'dark',
    fontFamily,
    fontSize: '14px',
    background: surface,
    textColor: fg,
    titleColor: fg,
    lineColor: fg3,
    primaryColor: accentSoft,
    primaryTextColor: fg,
    primaryBorderColor: accent,
    secondaryColor: infoSoft,
    secondaryTextColor: fg,
    secondaryBorderColor: info,
    tertiaryColor: surface2,
    tertiaryTextColor: fg,
    tertiaryBorderColor: lineStrong,
    mainBkg: accentSoft,
    nodeBorder: accent,
    clusterBkg: surface2,
    clusterBorder: lineStrong,
    edgeLabelBackground: surface,
    actorBkg: accentSoft,
    actorBorder: accent,
    actorTextColor: fg,
    actorLineColor: lineStrong,
    signalColor: fg2,
    signalTextColor: fg,
    labelBoxBkgColor: surface2,
    labelBoxBorderColor: lineStrong,
    labelTextColor: fg,
    loopTextColor: fg,
    noteBkgColor: warningSoft,
    noteTextColor: fg,
    noteBorderColor: warning,
    activationBkgColor: surface3,
    activationBorderColor: accent,
    sequenceNumberColor: accentFg,
    pieStrokeColor: surface,
    pieOuterStrokeColor: line,
  }
}

function figure(svg: string, fresh = false) {
  const box = document.createElement('div')
  box.className = fresh ? 'mermaid-figure fresh' : 'mermaid-figure'
  box.innerHTML = svg
  // Natural size instead of shrink-to-fit: a wide diagram scrolls inside its box and stays legible on phones.
  const el = box.querySelector('svg')
  const vb = el?.viewBox.baseVal
  if (el && vb?.width) {
    el.setAttribute('width', String(Math.ceil(vb.width)))
    el.setAttribute('height', String(Math.ceil(vb.height)))
    el.style.maxWidth = 'none'
  }
  if (fresh && el) animateIn(el)
  return box
}

const SHAPES = '.node, .cluster, .actor, .note, .labelBox, .edgeLabel, .messageText, .slice, .legend, .task, .section0, .section1'
const LINES = 'path.flowchart-link, line.messageLine0, path.messageLine0, .relation, .transition, .actor-line'

/** Entrance: shapes rise in sequence, then solid connectors draw themselves (CSS in styles.css). */
function animateIn(svg: SVGSVGElement) {
  svg.querySelectorAll<SVGElement>(SHAPES).forEach((el, i) => el.style.setProperty('--i', String(Math.min(i, 12))))
  svg.querySelectorAll<SVGGeometryElement>(LINES).forEach((el, i) => {
    if (getComputedStyle(el).strokeDasharray !== 'none') return // dashed lines keep their pattern
    el.setAttribute('pathLength', '1')
    el.classList.add('draw')
    el.style.setProperty('--i', String(Math.min(i, 12)))
  })
}

function errorBox(src: string, message: string, title: string) {
  const box = document.createElement('div')
  box.className = 'mermaid-error'
  box.setAttribute('role', 'alert')
  const head = document.createElement('p')
  head.className = 'mermaid-error-title'
  head.textContent = title
  const detail = document.createElement('p')
  detail.className = 'mermaid-error-detail'
  detail.textContent = message
  const pre = document.createElement('pre')
  const code = document.createElement('code')
  code.textContent = src
  pre.appendChild(code)
  box.append(head, detail, pre)
  return box
}

/**
 * Replaces each ```mermaid block (its <code>) with the rendered diagram, themed from the
 * site's tokens, and redraws when the theme or accent changes. Returns a cleanup.
 */
export function mountDiagrams(scope: HTMLElement, codes: HTMLElement[], errorTitle: string) {
  const slots = codes.map((c) => ({ node: c.parentElement as Element, src: (c.textContent ?? '').trim() }))
  let gen = 0
  const draw = async () => {
    const my = ++gen
    const vars = themeVars(scope)
    const key = JSON.stringify(vars)
    for (const s of slots) {
      let out: Element
      const hit = cache.get(key + s.src)
      if (hit !== undefined) out = figure(hit)
      else {
        try {
          if (configured !== key) {
            mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: 'base', fontFamily: vars.fontFamily, themeVariables: vars })
            configured = key
          }
          const { svg } = await mermaid.render(`mermaid-${++seq}`, s.src)
          if (cache.size >= 50) cache.clear()
          cache.set(key + s.src, svg)
          out = figure(svg, true)
        } catch (e) {
          out = errorBox(s.src, (e instanceof Error ? e.message : String(e)).trim(), errorTitle)
        }
        if (my !== gen) return
      }
      if (my !== gen) return
      s.node.replaceWith(out)
      s.node = out
    }
  }
  void draw()
  const obs = new MutationObserver(() => void draw())
  obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode', 'data-accent'] })
  return () => {
    gen++
    obs.disconnect()
  }
}
