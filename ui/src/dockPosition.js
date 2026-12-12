import { clampNumber } from "./utils.js"

const SVG_NS = "http://www.w3.org/2000/svg"
const DOCK_POS_STORAGE_KEY = "kohaku_skin.v2_dock_pos"
const DEFAULT_DOCK_RIGHT_PX = 16
const DEFAULT_DOCK_BOTTOM_PX = 96
const DOCK_SAFE_MARGIN_PX = 8
const DOCK_COMPOSER_GAP_PX = 12

/**
 * Create an SVG element with safe namespace handling across browsers and minimal DOM mocks.
 */
function createSvgNode(doc, tagName) {
  if (typeof doc.createElementNS === "function") {
    return doc.createElementNS(SVG_NS, tagName)
  }
  return doc.createElement(tagName)
}

/**
 * Build the bespoke standalone vector icon (faceted Kohaku prism) for the dock button.
 */
function buildDockIconSvg(doc) {
  const svg = createSvgNode(doc, "svg")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("width", "15")
  svg.setAttribute("height", "15")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "1.7")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  svg.setAttribute("aria-hidden", "true")

  const paths = [
    "M12 2.5L20.5 9.5L12 21.5L3.5 9.5L12 2.5Z",
    "M3.5 9.5H20.5",
    "M12 2.5L8.5 9.5L12 21.5L15.5 9.5L12 2.5Z",
  ]
  for (const d of paths) {
    const pathEl = createSvgNode(doc, "path")
    pathEl.setAttribute("d", d)
    svg.appendChild(pathEl)
  }
  return svg
}

/**
 * Build a crisp 6-dot vertical grip SVG for the v2-dock drag handle.
 */
function buildGripIconSvg(doc) {
  const svg = createSvgNode(doc, "svg")
  svg.setAttribute("viewBox", "0 0 12 16")
  svg.setAttribute("width", "11")
  svg.setAttribute("height", "14")
  svg.setAttribute("fill", "currentColor")
  svg.setAttribute("aria-hidden", "true")

  const coords = [
    [3.5, 3.5],
    [8.5, 3.5],
    [3.5, 8],
    [8.5, 8],
    [3.5, 12.5],
    [8.5, 12.5],
  ]
  for (const [cx, cy] of coords) {
    const circle = createSvgNode(doc, "circle")
    circle.setAttribute("cx", String(cx))
    circle.setAttribute("cy", String(cy))
    circle.setAttribute("r", "1.2")
    svg.appendChild(circle)
  }
  return svg
}

function hasClassToken(el, token) {
  if (!el) return false
  if (el.classList && typeof el.classList.contains === "function") {
    return el.classList.contains(token)
  }
  const className = typeof el.className === "string" ? el.className : ""
  return className.split(/\s+/).includes(token)
}

/**
 * Resolve the outer absolute-positioned host container of [data-test="v2-dock"]
 * (in KT ChatTab.vue: `<div class="absolute right-4 bottom-24 z-30 ...">`).
 */
export function findDockPositionHost(dockEl) {
  if (!dockEl) return null
  let cur = dockEl.parentElement || dockEl.parentNode || null
  let depth = 0
  while (cur && depth < 5) {
    if (hasClassToken(cur, "absolute") || hasClassToken(cur, "bottom-24")) {
      return cur
    }
    if (cur.style && cur.style.position === "absolute") {
      return cur
    }
    cur = cur.parentElement || cur.parentNode || null
    depth += 1
  }
  return dockEl
}

/**
 * Read saved { rightPx, bottomPx } dock coordinates from storage safely.
 */
export function readSavedDockPos(storage) {
  if (!storage || typeof storage.getItem !== "function") return null
  try {
    const raw = storage.getItem(DOCK_POS_STORAGE_KEY)
    if (!raw || typeof raw !== "string") return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return null
    const rightPx = Number(parsed.rightPx)
    const bottomPx = Number(parsed.bottomPx)
    if (!Number.isFinite(rightPx) || !Number.isFinite(bottomPx)) return null
    return {
      rightPx: Math.round(rightPx),
      bottomPx: Math.round(bottomPx),
    }
  } catch (_err) {
    return null
  }
}

/**
 * Persist { rightPx, bottomPx } dock coordinates into storage safely.
 */
export function writeSavedDockPos(storage, pos) {
  if (!storage || typeof storage.setItem !== "function" || !pos) return
  try {
    storage.setItem(
      DOCK_POS_STORAGE_KEY,
      JSON.stringify({
        rightPx: Math.round(Number(pos.rightPx) || 0),
        bottomPx: Math.round(Number(pos.bottomPx) || 0),
      }),
    )
  } catch (_err) {
    // Ignore storage quota or private-mode failures.
  }
}

/**
 * Clear saved dock position from storage safely.
 */
export function clearSavedDockPos(storage) {
  if (!storage || typeof storage.removeItem !== "function") return
  try {
    storage.removeItem(DOCK_POS_STORAGE_KEY)
  } catch (_err) {
    // Ignore storage failures.
  }
}

/**
 * Resolve the effective CSS zoom factor applied to an element or document root.
 * Prefers Chromium's native element.currentCSSZoom (aligned with KT's popperZoom.js),
 * then falls back to documentElement inline or computed style.zoom, defaulting to 1.
 */
export function resolveCssZoom(el, doc, win) {
  const parsePositiveZoom = (raw) => {
    if (typeof raw === "number") {
      return Number.isFinite(raw) && raw > 0 ? raw : null
    }
    if (typeof raw === "string") {
      const text = raw.trim()
      if (!text || text === "normal") return null
      if (text.endsWith("%")) {
        const pct = Number(text.slice(0, -1))
        return Number.isFinite(pct) && pct > 0 ? pct / 100 : null
      }
      const num = Number(text)
      return Number.isFinite(num) && num > 0 ? num : null
    }
    return null
  }

  if (el && el.currentCSSZoom !== undefined) {
    const direct = parsePositiveZoom(el.currentCSSZoom)
    if (direct !== null) return direct
  }

  const rootEl = doc && doc.documentElement ? doc.documentElement : null
  if (rootEl && rootEl.currentCSSZoom !== undefined) {
    const rootDirect = parsePositiveZoom(rootEl.currentCSSZoom)
    if (rootDirect !== null) return rootDirect
  }

  if (rootEl && rootEl.style && rootEl.style.zoom !== undefined && rootEl.style.zoom !== "") {
    const inlineZoom = parsePositiveZoom(rootEl.style.zoom)
    if (inlineZoom !== null) return inlineZoom
  }

  if (rootEl && win && typeof win.getComputedStyle === "function") {
    try {
      const computedStyle = win.getComputedStyle(rootEl)
      if (computedStyle && computedStyle.zoom !== undefined) {
        const computedZoom = parsePositiveZoom(computedStyle.zoom)
        if (computedZoom !== null) return computedZoom
      }
    } catch (_err) {
      // Ignore synthetic window/document environments without computed style support.
    }
  }

  return 1
}

function measureComposerOverlapRect(doc, hostEl, win) {
  let col = null
  if (hostEl && typeof hostEl.closest === "function") {
    col = hostEl.closest(".flex-1") || hostEl.closest(".kt-v2") || null
  }
  const searchRoot = col && typeof col.querySelector === "function" ? col : doc
  if (!searchRoot || typeof searchRoot.querySelector !== "function") return null

  const barEl =
    searchRoot.querySelector(".kt-v2-chatcol > .shrink-0") ||
    searchRoot.querySelector(".kt-v2-chatcol .shrink-0") ||
    searchRoot.querySelector(".kt-chat-composer")
  if (!barEl) return null

  const barZoom = resolveCssZoom(barEl, doc, win)
  let barHeight = 0
  if (Number(barEl.offsetHeight) > 0) {
    barHeight = Math.round(Number(barEl.offsetHeight))
  } else if (typeof barEl.getBoundingClientRect === "function") {
    const barRect = barEl.getBoundingClientRect()
    if (barRect && Number.isFinite(barRect.height) && barRect.height > 0) {
      barHeight = Math.round(Number(barRect.height) / barZoom)
    }
  }

  const cardEl =
    (typeof barEl.querySelector === "function" &&
      (barEl.querySelector(".kt-v2-read") || barEl.querySelector(".kt-chat-composer") || barEl.querySelector("textarea"))) ||
    barEl

  if (typeof cardEl.getBoundingClientRect === "function") {
    const r = cardEl.getBoundingClientRect()
    const cardZoom = resolveCssZoom(cardEl, doc, win)
    if (r && Number.isFinite(r.left) && Number.isFinite(r.right) && (r.width > 0 || barHeight > 0)) {
      return {
        height: barHeight > 0 ? barHeight : Math.round((Number(r.height) || 0) / cardZoom),
        left: r.left / cardZoom,
        right: r.right / cardZoom,
      }
    }
  }

  return barHeight > 0 ? { height: barHeight, left: null, right: null } : null
}

/**
 * Locate the bottom composer wrapper in the same chat column (or document)
 * and return its visible height in CSS pixels.
 */
export function measureComposerBarHeight(doc, hostEl, win) {
  const info = measureComposerOverlapRect(doc, hostEl, win)
  if (info && info.height > 0) return info.height

  let col = null
  if (hostEl && typeof hostEl.closest === "function") {
    col = hostEl.closest(".flex-1") || hostEl.closest(".kt-v2") || null
  }
  const searchRoot = col && typeof col.querySelector === "function" ? col : doc
  if (!searchRoot || typeof searchRoot.querySelector !== "function") return 0

  const textarea = searchRoot.querySelector(".kt-v2-chatcol textarea") || searchRoot.querySelector("textarea")
  if (textarea) {
    let cur = textarea
    for (let i = 0; i < 6 && cur; i += 1) {
      if (hasClassToken(cur, "shrink-0") || hasClassToken(cur, "kt-chat-composer")) {
        const h = Number(cur.offsetHeight)
        if (Number.isFinite(h) && h > 0) return Math.round(h)
        if (typeof cur.getBoundingClientRect === "function") {
          const rect = cur.getBoundingClientRect()
          const curZoom = resolveCssZoom(cur, doc, win)
          if (rect && Number.isFinite(rect.height) && rect.height > 0) {
            return Math.round(rect.height / curZoom)
          }
        }
      }
      cur = cur.parentElement || cur.parentNode || null
    }
    const taHeight = Number(textarea.offsetHeight)
    if (Number.isFinite(taHeight) && taHeight > 0) return Math.round(taHeight + 48)
  }

  return 0
}

function doesDockOverlapComposerX(rightPx, bounds, hostSize, composerInfo) {
  if (!composerInfo || composerInfo.height <= 0) return false
  if (composerInfo.left !== null && composerInfo.right !== null && bounds.rect) {
    const dockRight = bounds.rect.right - rightPx
    const dockLeft = dockRight - hostSize.width
    return dockRight > composerInfo.left - 8 && dockLeft < composerInfo.right + 8
  }
  return rightPx >= DEFAULT_DOCK_RIGHT_PX && rightPx < (bounds.width || 1280) - 40
}

function resolveContainerBounds(hostEl, doc, win) {
  const rootZoom = resolveCssZoom(hostEl, doc, win)
  const vw = (Number(win && win.innerWidth) || 1280) / rootZoom
  const vh = (Number(win && win.innerHeight) || 800) / rootZoom
  const offsetParent = hostEl ? hostEl.offsetParent || hostEl.parentElement || null : null
  if (offsetParent && typeof offsetParent.getBoundingClientRect === "function") {
    const box = offsetParent.getBoundingClientRect()
    const parentZoom = resolveCssZoom(offsetParent, doc, win)
    const cssWidth = box && Number.isFinite(box.width) ? box.width / parentZoom : 0
    const cssHeight = box && Number.isFinite(box.height) ? box.height / parentZoom : 0
    if (cssWidth > 120 && cssHeight > 120) {
      const normalizedRect = {
        left: (Number(box.left) || 0) / parentZoom,
        top: (Number(box.top) || 0) / parentZoom,
        right: (Number(box.right) || 0) / parentZoom,
        bottom: (Number(box.bottom) || 0) / parentZoom,
        width: cssWidth,
        height: cssHeight,
      }
      return { width: Math.round(cssWidth), height: Math.round(cssHeight), rect: normalizedRect }
    }
  }
  const docEl = doc && doc.documentElement
  const w = Number(docEl && docEl.clientWidth) || Math.round(vw)
  const h = Number(docEl && docEl.clientHeight) || Math.round(vh)
  return { width: w, height: h, rect: { left: 0, top: 0, right: w, bottom: h, width: w, height: h } }
}

function resolveHostSize(hostEl, doc, win) {
  if (!hostEl) return { width: 160, height: 38 }
  const w = Number(hostEl.offsetWidth)
  const h = Number(hostEl.offsetHeight)
  if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
    return { width: Math.round(w), height: Math.round(h) }
  }
  if (typeof hostEl.getBoundingClientRect === "function") {
    const r = hostEl.getBoundingClientRect()
    const hostZoom = resolveCssZoom(hostEl, doc, win)
    if (r && (r.width > 0 || r.height > 0)) {
      return {
        width: Math.max(48, Math.round(r.width / hostZoom)),
        height: Math.max(28, Math.round(r.height / hostZoom)),
      }
    }
  }
  return { width: 160, height: 38 }
}

/**
 * Clamp rightPx and bottomPx inside container bounds while respecting the composer avoidance floor.
 */
export function clampDockPosition(rawRightPx, rawBottomPx, bounds, hostSize, minBottomPx) {
  const maxRight = Math.max(DOCK_SAFE_MARGIN_PX, (bounds.width || 1280) - (hostSize.width || 48) - DOCK_SAFE_MARGIN_PX)
  const maxBottom = Math.max(DOCK_SAFE_MARGIN_PX, (bounds.height || 800) - (hostSize.height || 32) - DOCK_SAFE_MARGIN_PX)
  const rightPx = clampNumber(rawRightPx, DOCK_SAFE_MARGIN_PX, maxRight, DEFAULT_DOCK_RIGHT_PX)
  const floorBottom = Math.min(maxBottom, Math.max(DOCK_SAFE_MARGIN_PX, Number(minBottomPx) || DOCK_SAFE_MARGIN_PX))
  const bottomPx = clampNumber(rawBottomPx, floorBottom, maxBottom, Math.max(DEFAULT_DOCK_BOTTOM_PX, floorBottom))
  return {
    rightPx: Math.round(rightPx),
    bottomPx: Math.round(bottomPx),
  }
}

/**
 * Apply saved or default auto-avoidance position onto the v2-dock position host container.
 */
export function applyDockHostPosition(dockEl, doc, win, storage) {
  const hostEl = findDockPositionHost(dockEl)
  if (!hostEl || !hostEl.style) return null
  const saved = readSavedDockPos(storage)
  const composerInfo = measureComposerOverlapRect(doc, hostEl, win)
  const composerHeight = composerInfo && composerInfo.height > 0 ? composerInfo.height : measureComposerBarHeight(doc, hostEl, win)
  const bounds = resolveContainerBounds(hostEl, doc, win)
  const hostSize = resolveHostSize(hostEl, doc, win)
  const composerAvoidBottom = composerHeight > 0 ? composerHeight + DOCK_COMPOSER_GAP_PX : DEFAULT_DOCK_BOTTOM_PX
  const defaultMinBottom = Math.max(DEFAULT_DOCK_BOTTOM_PX, composerAvoidBottom)

  let targetRight = DEFAULT_DOCK_RIGHT_PX
  let targetBottom = defaultMinBottom
  let effectiveMinBottom = defaultMinBottom

  if (saved) {
    targetRight = saved.rightPx
    targetBottom = saved.bottomPx
    const overlapsX = doesDockOverlapComposerX(targetRight, bounds, hostSize, composerInfo || { height: composerHeight, left: null, right: null })
    effectiveMinBottom = overlapsX && composerHeight > 0 ? composerAvoidBottom : DOCK_SAFE_MARGIN_PX
  }

  const clamped = clampDockPosition(targetRight, targetBottom, bounds, hostSize, effectiveMinBottom)
  hostEl.style.right = `${clamped.rightPx}px`
  hostEl.style.bottom = `${clamped.bottomPx}px`
  if (typeof hostEl.setAttribute === "function") {
    hostEl.setAttribute("data-ks-dock-custom-pos", saved ? "true" : "false")
  }
  return clamped
}

/**
 * Return direct child pill bar (.kt-v2-float excluding v2-dock-more-menu) of a v2-dock root.
 */
export function findDockPillBar(dockEl) {
  if (!dockEl || !dockEl.children) return null
  for (const child of dockEl.children) {
    const className = typeof child.className === "string" ? child.className : ""
    const hasFloat =
      (child.classList && child.classList.contains("kt-v2-float")) ||
      className.split(/\s+/).includes("kt-v2-float")
    const dataTest = typeof child.getAttribute === "function" ? child.getAttribute("data-test") : null
    if (hasFloat && dataTest !== "v2-dock-more-menu") {
      return child
    }
  }
  return null
}

/**
 * Check whether an element has a non-empty layout presence.
 */
export function isElementVisible(el) {
  if (!el || el.isConnected === false) return false
  if (el.style && el.style.display === "none") return false
  if (el.offsetParent !== undefined && el.offsetParent !== null) return true
  if (typeof el.getClientRects === "function") {
    const rects = el.getClientRects()
    if (!rects || rects.length === 0) return false
    if (typeof el.getBoundingClientRect === "function") {
      const box = el.getBoundingClientRect()
      if (box && box.width === 0 && box.height === 0) return false
    }
    return true
  }
  if (el.offsetParent === null) return false
  return true
}

/**
 * Find the currently visible [data-test="v2-dock"] element, preferring a clicked dock.
 */
export function findVisibleDock(doc, preferredDock) {
  if (!doc) return null
  if (preferredDock && preferredDock.isConnected !== false && isElementVisible(preferredDock)) {
    return preferredDock
  }
  if (typeof doc.querySelectorAll !== "function") return null
  const docks = doc.querySelectorAll('[data-test="v2-dock"]')
  for (const dock of docks) {
    if (isElementVisible(dock)) return dock
  }
  return docks.length > 0 ? docks[0] : null
}

/**
 * Determine whether the adaptive fallback floating button should be rendered.
 * Hidden whenever a visible v2-dock, a visible SDK status-item button, or the Settings view is present.
 */
export function shouldShowFallbackFab(doc) {
  if (!doc || typeof doc.querySelectorAll !== "function") return false
  const docks = doc.querySelectorAll('[data-test="v2-dock"]')
  for (const dock of docks) {
    if (isElementVisible(dock)) return false
  }
  const statusButtons = doc.querySelectorAll('[data-test="ks-status-btn"]')
  for (const btn of statusButtons) {
    if (isElementVisible(btn)) return false
  }
  const settingsViews = doc.querySelectorAll(".ks-settings")
  for (const view of settingsViews) {
    if (isElementVisible(view)) return false
  }
  return true
}

/**
 * Resolve the best visible anchor element and bounding rect for positioning the popover.
 */
function resolvePopoverAnchor(doc, anchorEl) {
  if (
    anchorEl &&
    anchorEl.isConnected !== false &&
    isElementVisible(anchorEl) &&
    typeof anchorEl.getBoundingClientRect === "function"
  ) {
    const rect = anchorEl.getBoundingClientRect()
    if (rect && (rect.width > 0 || rect.height > 0)) {
      return { el: anchorEl, rect }
    }
  }
  const dockEl = findVisibleDock(doc, null)
  if (dockEl && typeof dockEl.getBoundingClientRect === "function") {
    const rect = dockEl.getBoundingClientRect()
    if (rect && (rect.width > 0 || rect.height > 0)) {
      return { el: dockEl, rect }
    }
  }
  return null
}

/**
 * Compute viewport-safe fixed coordinates anchoring the popover above the clicked anchor or visible dock.
 */
export function computePopoverStyle(doc, win, anchorEl) {
  const fallback = {
    position: "fixed",
    zIndex: "2450",
    right: "16px",
    bottom: "96px",
  }
  if (!doc || !win) return fallback
  const resolved = resolvePopoverAnchor(doc, anchorEl)
  if (!resolved) return fallback
  const rect = resolved.rect
  const zoom = resolveCssZoom(resolved.el, doc, win)
  const vw = (Number(win.innerWidth) || 1280) / zoom
  const vh = (Number(win.innerHeight) || 800) / zoom
  const anchorRight = (Number(rect.right) || 0) / zoom
  const anchorTop = (Number(rect.top) || 0) / zoom
  const popoverWidth = Math.min(352, Math.max(240, vw - 24))
  const maxRight = Math.max(12, vw - popoverWidth - 12)
  const rightPx = Math.max(12, Math.min(maxRight, Math.round(vw - anchorRight)))
  const maxBottom = Math.max(16, vh - 120)
  const bottomPx = Math.max(16, Math.min(maxBottom, Math.round(vh - anchorTop + 8)))
  return {
    position: "fixed",
    zIndex: "2450",
    right: `${rightPx}px`,
    bottom: `${bottomPx}px`,
  }
}

/**
 * Inject standalone icon-only skin buttons and a 6-dot drag handle into all [data-test="v2-dock"] pill bars
 * before pillBar.firstChild so Vue 3 fragment anchors are untouched.
 */
export function syncDockButtons(doc, options) {
  if (!doc || typeof doc.querySelectorAll !== "function") return []
  const docks = doc.querySelectorAll('[data-test="v2-dock"]')
  const buttons = []
  const winRef = (options && options.win) || (typeof window !== "undefined" ? window : null)
  const storageRef =
    (options && options.storage) ||
    (winRef && typeof winRef.localStorage === "object" ? winRef.localStorage : null)
  const dragTitle = (options && options.dragTitle) || "Drag to move dock · Double-click to reset"

  for (const dockEl of docks) {
    const pillBar = findDockPillBar(dockEl)
    if (!pillBar) continue

    let slotEl = null
    for (const child of pillBar.children || []) {
      const dt = typeof child.getAttribute === "function" ? child.getAttribute("data-test") : null
      if (dt === "ks-dock-slot") {
        slotEl = child
        break
      }
    }

    let handleEl = null
    let btnEl = null
    if (!slotEl) {
      slotEl = doc.createElement("span")
      slotEl.className = "ks-dock-slot"
      slotEl.setAttribute("data-test", "ks-dock-slot")

      handleEl = doc.createElement("button")
      handleEl.type = "button"
      handleEl.className = "ks-dock-drag-handle"
      handleEl.setAttribute("data-test", "ks-dock-drag-handle")
      handleEl.appendChild(buildGripIconSvg(doc))

      const bindDragEvents = () => {
        let dragSession = null

        const onMove = (moveEv) => {
          if (!dragSession || !moveEv) return
          const cx = Number(moveEv.clientX)
          const cy = Number(moveEv.clientY)
          if (!Number.isFinite(cx) || !Number.isFinite(cy)) return
          const zoom = resolveCssZoom(dragSession.hostEl, doc, winRef)
          const dx = (cx - dragSession.startX) / zoom
          const dy = (cy - dragSession.startY) / zoom
          if (!dragSession.moved && Math.abs(dx) + Math.abs(dy) >= 2) {
            dragSession.moved = true
            dragSession.hostEl.setAttribute("data-ks-dock-dragging", "true")
          }
          const rawRight = dragSession.startRight - dx
          const rawBottom = dragSession.startBottom - dy
          const composerInfo = measureComposerOverlapRect(doc, dragSession.hostEl, winRef)
          const composerHeight =
            composerInfo && composerInfo.height > 0
              ? composerInfo.height
              : measureComposerBarHeight(doc, dragSession.hostEl, winRef)
          const overlapsX = doesDockOverlapComposerX(
            rawRight,
            dragSession.bounds,
            dragSession.hostSize,
            composerInfo || { height: composerHeight, left: null, right: null },
          )
          const minBottom =
            overlapsX && composerHeight > 0 ? composerHeight + DOCK_COMPOSER_GAP_PX : DOCK_SAFE_MARGIN_PX
          const nextPos = clampDockPosition(
            rawRight,
            rawBottom,
            dragSession.bounds,
            dragSession.hostSize,
            minBottom,
          )
          dragSession.lastPos = nextPos
          dragSession.hostEl.style.right = `${nextPos.rightPx}px`
          dragSession.hostEl.style.bottom = `${nextPos.bottomPx}px`
          if (typeof options.onReposition === "function") {
            options.onReposition(nextPos)
          }
        }

        const onUp = () => {
          if (!dragSession) return
          const finished = dragSession
          dragSession = null
          if (typeof doc.removeEventListener === "function") {
            doc.removeEventListener("pointermove", onMove, true)
            doc.removeEventListener("pointerup", onUp, true)
            doc.removeEventListener("pointercancel", onUp, true)
          }
          if (typeof finished.hostEl.removeAttribute === "function") {
            finished.hostEl.removeAttribute("data-ks-dock-dragging")
          }
          if (finished.moved && finished.lastPos) {
            writeSavedDockPos(storageRef, finished.lastPos)
            if (typeof finished.hostEl.setAttribute === "function") {
              finished.hostEl.setAttribute("data-ks-dock-custom-pos", "true")
            }
            if (typeof options.onReposition === "function") {
              options.onReposition(finished.lastPos)
            }
          }
        }

        if (typeof handleEl.addEventListener === "function") {
          handleEl.addEventListener("pointerdown", (downEv) => {
            if (!downEv || (downEv.button !== undefined && downEv.button !== 0)) return
            if (typeof downEv.preventDefault === "function") downEv.preventDefault()
            if (typeof downEv.stopPropagation === "function") downEv.stopPropagation()
            const hostEl = findDockPositionHost(dockEl)
            if (!hostEl) return
            const bounds = resolveContainerBounds(hostEl, doc, winRef)
            const hostSize = resolveHostSize(hostEl, doc, winRef)
            const curPos = applyDockHostPosition(dockEl, doc, winRef, storageRef) || {
              rightPx: DEFAULT_DOCK_RIGHT_PX,
              bottomPx: DEFAULT_DOCK_BOTTOM_PX,
            }
            if (typeof handleEl.setPointerCapture === "function" && downEv.pointerId !== undefined) {
              try {
                handleEl.setPointerCapture(downEv.pointerId)
              } catch (_captureErr) {
                // Ignore synthetic pointer ids without active capture support.
              }
            }
            dragSession = {
              hostEl,
              startX: Number(downEv.clientX) || 0,
              startY: Number(downEv.clientY) || 0,
              startRight: curPos.rightPx,
              startBottom: curPos.bottomPx,
              bounds,
              hostSize,
              moved: false,
              lastPos: curPos,
            }
            if (typeof doc.addEventListener === "function") {
              doc.addEventListener("pointermove", onMove, true)
              doc.addEventListener("pointerup", onUp, true)
              doc.addEventListener("pointercancel", onUp, true)
            }
          })

          handleEl.addEventListener("click", (clickEv) => {
            if (clickEv && typeof clickEv.stopPropagation === "function") {
              clickEv.stopPropagation()
            }
          })

          handleEl.addEventListener("dblclick", (dblEv) => {
            if (dblEv && typeof dblEv.preventDefault === "function") dblEv.preventDefault()
            if (dblEv && typeof dblEv.stopPropagation === "function") dblEv.stopPropagation()
            clearSavedDockPos(storageRef)
            const resetPos = applyDockHostPosition(dockEl, doc, winRef, storageRef)
            if (typeof options.onReposition === "function") {
              options.onReposition(resetPos)
            }
          })
        }
      }
      bindDragEvents()

      btnEl = doc.createElement("button")
      btnEl.type = "button"
      btnEl.className = "ks-dock-icon-btn"
      btnEl.setAttribute("data-test", "ks-dock-btn")
      btnEl.appendChild(buildDockIconSvg(doc))

      const handleClick = (ev) => {
        if (ev && typeof ev.stopPropagation === "function") {
          ev.stopPropagation()
        }
        options.onToggle(btnEl, ev)
      }
      if (typeof btnEl.addEventListener === "function") {
        btnEl.addEventListener("click", handleClick)
      }
      slotEl.appendChild(handleEl)
      slotEl.appendChild(btnEl)

      if (pillBar.firstChild) {
        pillBar.insertBefore(slotEl, pillBar.firstChild)
      } else {
        pillBar.appendChild(slotEl)
      }
    } else {
      handleEl =
        typeof slotEl.querySelector === "function"
          ? slotEl.querySelector('[data-test="ks-dock-drag-handle"]')
          : (slotEl.children && slotEl.children[0]) || null
      btnEl =
        typeof slotEl.querySelector === "function"
          ? slotEl.querySelector('[data-test="ks-dock-btn"]')
          : (slotEl.children && (slotEl.children[1] || slotEl.children[0])) || null
    }

    if (handleEl) {
      handleEl.setAttribute("title", dragTitle)
      handleEl.setAttribute("aria-label", dragTitle)
    }

    if (btnEl) {
      btnEl.className = options.active ? "ks-dock-icon-btn ks-dock-icon-btn--active" : "ks-dock-icon-btn"
      btnEl.setAttribute("title", options.title)
      btnEl.setAttribute("aria-label", options.title)
      btnEl.setAttribute("aria-expanded", options.open ? "true" : "false")
      buttons.push(btnEl)
    }

    applyDockHostPosition(dockEl, doc, winRef, storageRef)
  }

  return buttons
}

/**
 * Remove all injected .ks-dock-slot elements from the document.
 */
export function removeInjectedDockButtons(doc) {
  if (!doc || typeof doc.querySelectorAll !== "function") return
  const slots = doc.querySelectorAll('[data-test="ks-dock-slot"]')
  for (const slot of slots) {
    if (slot.parentNode) {
      slot.parentNode.removeChild(slot)
    }
  }
}
