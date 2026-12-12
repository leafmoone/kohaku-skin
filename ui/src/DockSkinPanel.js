/**
 * Native Session Floating Dock integration ("v2-dock") and skin popover for kohaku-skin.
 * Injects a standalone icon-only button into [data-test="v2-dock"] > .kt-v2-float
 * outside Vue's v-if fragment anchors, and teleports a pure-text popover above the dock.
 */

import { Teleport, computed, onMounted, onUnmounted, ref, watch } from "vue"
import {
  notify,
  openTab,
  useExtension,
  useHost,
  useLocale,
  useOwner,
} from "@kohakuterrarium/ui-sdk"

import { bindOwnerToEngine } from "./engine.js"
import { resolveSkinName, syncSettingsHostLabels, translateSkinText } from "./i18n.js"
import { createIntroPlaybackControl, createIntroStageComponent } from "./IntroStage.js"
import {
  BACKGROUND_PRESETS,
  clampNumber,
  createMergedPatchScheduler,
  detectSkinImportFormat,
  extractErrorMessage,
  normalizeIntroPrefs,
  readFileAsBase64,
} from "./utils.js"

const SVG_NS = "http://www.w3.org/2000/svg"
const OWNS_ESC_SELECTOR =
  "input, textarea, select, [contenteditable='true'], [role='dialog'], .el-overlay, .el-popper"
const DOCK_POS_STORAGE_KEY = "kohaku_skin.v2_dock_pos"
const DEFAULT_DOCK_RIGHT_PX = 16
const DEFAULT_DOCK_BOTTOM_PX = 96
const DOCK_SAFE_MARGIN_PX = 8
const DOCK_COMPOSER_GAP_PX = 12

/**
 * Create a reactive panel control shared between the stage component, status item, command handler, and dispose hook.
 */
export function createDockPanelControl() {
  const open = ref(false)
  const active = ref(false)
  const cleanups = new Set()
  let onToggleHook = null

  function setToggleHook(fn) {
    onToggleHook = fn
  }

  function toggleFromAnchor(anchorEl) {
    if (typeof onToggleHook === "function") {
      onToggleHook(anchorEl)
      return
    }
    open.value = !open.value
  }

  function toggle() {
    toggleFromAnchor(null)
  }

  function close() {
    open.value = false
  }

  function registerCleanup(fn) {
    cleanups.add(fn)
    return () => {
      cleanups.delete(fn)
    }
  }

  function dispose() {
    open.value = false
    active.value = false
    onToggleHook = null
    for (const fn of cleanups) {
      fn()
    }
    cleanups.clear()
  }

  return {
    open,
    active,
    setToggleHook,
    toggle,
    toggleFromAnchor,
    close,
    registerCleanup,
    dispose,
  }
}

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
function findDockPillBar(dockEl) {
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
function isElementVisible(el) {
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
        options.onToggle(dockEl)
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

/**
 * Create the official SDK status-item component rendering a compact prism trigger button.
 */
export function createStatusSkinItem(panelControl) {
  return {
    name: "KohakuSkinStatusItem",
    setup() {
      let locale = ref("en")
      try {
        locale = useLocale()
      } catch (_outsideExt) {
        locale = ref("en")
      }
      const btnEl = ref(null)
      const open = panelControl.open
      const active = panelControl.active
      const label = computed(() => translateSkinText(locale.value, "skin.floatTitle", {}))

      function onToggle() {
        panelControl.toggleFromAnchor(btnEl.value)
      }

      return {
        btnEl,
        open,
        active,
        label,
        onToggle,
      }
    },
    template: `
      <button
        ref="btnEl"
        type="button"
        class="ks-status-icon-btn"
        :class="{ 'ks-status-icon-btn--active': open || active }"
        :title="label"
        :aria-label="label"
        :aria-expanded="open ? 'true' : 'false'"
        data-test="ks-status-btn"
        @click.stop="onToggle"
      >
        <svg
          viewBox="0 0 24 24"
          width="13"
          height="13"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M12 2.5L20.5 9.5L12 21.5L3.5 9.5L12 2.5Z" />
          <path d="M3.5 9.5H20.5" />
          <path d="M12 2.5L8.5 9.5L12 21.5L15.5 9.5L12 2.5Z" />
        </svg>
      </button>
    `,
  }
}

/**
 * Create the stage & dock skin popover component bound to the skin engine, panel control, and intro playback control.
 */
export function createDockSkinPanel(engine, panelControl, introControl) {
  const effectiveIntroControl = introControl || createIntroPlaybackControl()
  const IntroStage = createIntroStageComponent(effectiveIntroControl)

  return {
    name: "KohakuSkinDockPanel",
    components: {
      Teleport,
      IntroStage,
    },
    setup() {
      const kt = useExtension()
      const owner = useOwner()
      const host = useHost()
      const locale = useLocale()

      const docRef = typeof document !== "undefined" ? document : null
      const winRef = typeof window !== "undefined" ? window : null

      const stopEngineWatch = bindOwnerToEngine(engine, owner, host, docRef)

      const open = panelControl.open
      const busy = ref(false)
      const skinFileInput = ref(null)
      const bgFileInput = ref(null)
      const popoverEl = ref(null)
      const fallbackFabEl = ref(null)
      const showFallbackFab = ref(false)
      const alphaDraft = ref(0.76)
      const readabilityDraft = ref(0.55)
      const blurDraft = ref(14)
      const popoverStyle = ref(computePopoverStyle(docRef, winRef, null))

      let activeAnchorEl = null
      let mutationObserver = null
      let observingBody = false
      let observedAncestorNodes = []
      let rootZoomObserver = null
      let resizeObserver = null
      const observedComposerEls = new Set()
      let pendingRafId = null
      let listenersBound = false

      const bgSliderScheduler = createMergedPatchScheduler(
        160,
        (pending) => {
          if (docRef) {
            engine.previewBackgroundVars(pending, docRef)
          }
        },
        (patch, silent) => {
          const callPromise = silent
            ? owner.call("set_background", patch)
            : runAction("set_background", patch)
          return Promise.resolve(callPromise).catch(() => {})
        },
      )

      function tr(key, params) {
        return translateSkinText(locale.value, key, params)
      }

      function skinLabel(skin) {
        return resolveSkinName(locale.value, skin)
      }

      const ownerState = computed(() => owner.state.value)
      const prefs = computed(() => (ownerState.value && ownerState.value.preferences) || null)
      const bg = computed(() => (prefs.value && prefs.value.background) || null)
      const skins = computed(() =>
        ownerState.value && Array.isArray(ownerState.value.skins) ? ownerState.value.skins : [],
      )
      const skinEnabled = computed(() => Boolean(prefs.value && prefs.value.skin_enabled === true))
      const activeSkinId = computed(() => (prefs.value ? prefs.value.active_skin_id : null))
      const bgMode = computed(() => (bg.value && typeof bg.value.mode === "string" ? bg.value.mode : "off"))
      const hasCustomWallpaper = computed(
        () => Boolean(bg.value && (bg.value.uploaded_file || bg.value.custom_url)),
      )
      const intros = computed(() =>
        ownerState.value && Array.isArray(ownerState.value.intros) ? ownerState.value.intros : [],
      )
      const introPrefs = computed(() =>
        normalizeIntroPrefs(prefs.value ? prefs.value.intro : null),
      )
      const activeIntroPayload = computed(
        () => (ownerState.value && ownerState.value.active_intro_payload) || null,
      )
      const pkgName = computed(() => (kt && kt.package ? String(kt.package) : "kohaku-skin"))

      function refreshPopoverPosition() {
        popoverStyle.value = computePopoverStyle(docRef, winRef, activeAnchorEl)
      }

      function toggleFromAnchor(anchorEl) {
        if (anchorEl) {
          activeAnchorEl = anchorEl
        }
        if (!open.value) {
          refreshPopoverPosition()
          open.value = true
        } else {
          open.value = false
        }
      }

      function toggleFromFallback() {
        toggleFromAnchor(fallbackFabEl.value)
      }

      panelControl.setToggleHook((anchorEl) => {
        toggleFromAnchor(anchorEl || activeAnchorEl)
      })

      function refreshAllDockPositions() {
        if (!docRef || typeof docRef.querySelectorAll !== "function") return
        const storageRef = winRef && typeof winRef.localStorage === "object" ? winRef.localStorage : null
        for (const dockEl of docRef.querySelectorAll('[data-test="v2-dock"]')) {
          applyDockHostPosition(dockEl, docRef, winRef, storageRef)
        }
        if (open.value) {
          refreshPopoverPosition()
        }
      }

      function observeComposerHeight() {
        if (!docRef || typeof ResizeObserver === "undefined" || typeof docRef.querySelectorAll !== "function") {
          return
        }
        const targets = Array.from(docRef.querySelectorAll(".kt-v2-chatcol > .shrink-0"))
        if (targets.length === 0) {
          for (const el of docRef.querySelectorAll(".kt-v2-chatcol .shrink-0")) {
            targets.push(el)
          }
        }
        if (
          targets.length === observedComposerEls.size &&
          targets.every((el) => observedComposerEls.has(el))
        ) {
          return
        }
        if (resizeObserver) {
          resizeObserver.disconnect()
          resizeObserver = null
        }
        observedComposerEls.clear()
        if (targets.length === 0) return
        resizeObserver = new ResizeObserver(() => {
          refreshAllDockPositions()
        })
        for (const el of targets) {
          observedComposerEls.add(el)
          resizeObserver.observe(el)
        }
      }

      function collectMountedVisiblePillBars() {
        if (!docRef || typeof docRef.querySelectorAll !== "function") return []
        const mountedBars = []
        for (const dockEl of docRef.querySelectorAll('[data-test="v2-dock"]')) {
          if (!isElementVisible(dockEl)) continue
          const pillBar = findDockPillBar(dockEl)
          if (!pillBar) continue
          let hasSlot = false
          for (const child of pillBar.children || []) {
            const dt = typeof child.getAttribute === "function" ? child.getAttribute("data-test") : null
            if (dt === "ks-dock-slot") {
              hasSlot = true
              break
            }
          }
          if (hasSlot) {
            mountedBars.push(pillBar)
          }
        }
        return mountedBars
      }

      function configureDockObserver() {
        if (!mutationObserver || !docRef) return
        const mountedBars = collectMountedVisiblePillBars()
        if (mountedBars.length === 0) {
          if (!observingBody && docRef.body) {
            mutationObserver.disconnect()
            mutationObserver.observe(docRef.body, { childList: true, subtree: true })
            observingBody = true
            observedAncestorNodes = []
          }
          return
        }

        const chainSet = new Set()
        for (const pillBar of mountedBars) {
          let cur = pillBar
          while (cur) {
            if (!chainSet.has(cur)) {
              chainSet.add(cur)
            }
            if (cur === docRef.body) break
            cur = cur.parentNode
          }
        }
        const nextNodes = Array.from(chainSet)
        if (
          !observingBody &&
          nextNodes.length === observedAncestorNodes.length &&
          nextNodes.every((node, idx) => node === observedAncestorNodes[idx])
        ) {
          return
        }

        mutationObserver.disconnect()
        for (const node of nextNodes) {
          if (node === docRef.body) {
            mutationObserver.observe(node, { childList: true, subtree: false })
          } else {
            mutationObserver.observe(node, {
              childList: true,
              attributes: true,
              attributeFilter: ["style", "class", "hidden", "aria-hidden"],
              subtree: false,
            })
          }
        }
        observedAncestorNodes = nextNodes
        observingBody = false
      }

      function syncAllDocks() {
        if (!docRef) return
        const storageRef = winRef && typeof winRef.localStorage === "object" ? winRef.localStorage : null
        syncDockButtons(docRef, {
          active: Boolean(open.value || skinEnabled.value),
          open: Boolean(open.value),
          title: tr("skin.floatTitle", {}),
          dragTitle: tr("skin.dockDragHandle", {}),
          win: winRef,
          storage: storageRef,
          onToggle: toggleFromAnchor,
          onReposition: () => {
            if (open.value) {
              refreshPopoverPosition()
            }
          },
        })
        observeComposerHeight()
        syncSettingsHostLabels(docRef, tr("skin.title", {}))
        showFallbackFab.value = shouldShowFallbackFab(docRef)
        configureDockObserver()
      }

      function scheduleDockSync() {
        if (pendingRafId !== null) return
        if (winRef && typeof winRef.requestAnimationFrame === "function") {
          pendingRafId = winRef.requestAnimationFrame(() => {
            pendingRafId = null
            syncAllDocks()
          })
        } else {
          syncAllDocks()
        }
      }

      function onDocumentKeydown(ev) {
        if (!open.value || ev.key !== "Escape") return
        const target = ev.target
        if (target && typeof target.closest === "function" && target.closest(OWNS_ESC_SELECTOR)) {
          return
        }
        ev.preventDefault()
        open.value = false
      }

      function onDocumentPointerDown(ev) {
        if (!open.value) return
        const target = ev.target
        if (!target) return
        if (popoverEl.value && typeof popoverEl.value.contains === "function" && popoverEl.value.contains(target)) {
          return
        }
        if (
          typeof target.closest === "function" &&
          (target.closest('[data-test="ks-dock-slot"]') ||
            target.closest('[data-test="ks-status-btn"]') ||
            target.closest('[data-test="ks-fallback-fab"]'))
        ) {
          return
        }
        if (target === skinFileInput.value || target === bgFileInput.value) {
          return
        }
        open.value = false
      }

      function onWindowResize() {
        if (docRef) {
          refreshAllDockPositions()
          showFallbackFab.value = shouldShowFallbackFab(docRef)
        }
        if (open.value) {
          refreshPopoverPosition()
        }
      }

      function teardownDomIntegration() {
        bgSliderScheduler.flush(true)
        if (pendingRafId !== null && winRef && typeof winRef.cancelAnimationFrame === "function") {
          winRef.cancelAnimationFrame(pendingRafId)
          pendingRafId = null
        }
        if (resizeObserver !== null) {
          resizeObserver.disconnect()
          resizeObserver = null
        }
        observedComposerEls.clear()
        if (mutationObserver !== null) {
          mutationObserver.disconnect()
          mutationObserver = null
        }
        observingBody = false
        observedAncestorNodes = []
        if (rootZoomObserver !== null) {
          rootZoomObserver.disconnect()
          rootZoomObserver = null
        }
        if (listenersBound) {
          if (winRef && typeof winRef.removeEventListener === "function") {
            winRef.removeEventListener("keydown", onDocumentKeydown, true)
            winRef.removeEventListener("resize", onWindowResize)
          }
          if (docRef && typeof docRef.removeEventListener === "function") {
            docRef.removeEventListener("pointerdown", onDocumentPointerDown, true)
          }
          listenersBound = false
        }
        removeInjectedDockButtons(docRef)
      }

      const unregisterControlCleanup = panelControl.registerCleanup(teardownDomIntegration)

      function startDomIntegration() {
        if (!docRef) return
        if (!mutationObserver && typeof MutationObserver !== "undefined" && docRef.body) {
          mutationObserver = new MutationObserver(() => {
            scheduleDockSync()
          })
        }
        syncAllDocks()
        if (!rootZoomObserver && typeof MutationObserver !== "undefined" && docRef.documentElement) {
          rootZoomObserver = new MutationObserver(() => {
            refreshAllDockPositions()
          })
          rootZoomObserver.observe(docRef.documentElement, {
            attributes: true,
            attributeFilter: ["style"],
          })
        }
        if (!listenersBound) {
          if (winRef && typeof winRef.addEventListener === "function") {
            winRef.addEventListener("keydown", onDocumentKeydown, true)
            winRef.addEventListener("resize", onWindowResize)
          }
          if (docRef && typeof docRef.addEventListener === "function") {
            docRef.addEventListener("pointerdown", onDocumentPointerDown, true)
          }
          listenersBound = true
        }
      }

      onMounted(() => {
        startDomIntegration()
      })

      watch(
        skinEnabled,
        (enabled) => {
          panelControl.active.value = Boolean(enabled)
        },
        { immediate: true },
      )

      watch(
        [open, skinEnabled, locale],
        () => {
          syncAllDocks()
          if (open.value) {
            refreshPopoverPosition()
          }
        },
        { immediate: false },
      )

      watch(
        bg,
        (nextBg) => {
          if (!nextBg) return
          alphaDraft.value = clampNumber(nextBg.surface_alpha, 0.2, 1.0, 0.76)
          readabilityDraft.value = clampNumber(nextBg.readability_scrim, 0, 1, 0.55)
          blurDraft.value = Math.round(clampNumber(nextBg.blur, 0, 32, 14))
        },
        { immediate: true },
      )

      onUnmounted(() => {
        stopEngineWatch()
        unregisterControlCleanup()
        teardownDomIntegration()
      })

      function closePanel() {
        open.value = false
      }

      function openFullSettings() {
        open.value = false
        openTab({
          kind: "settings",
          id: "settings",
          section: `ext:${kt.package}/preferences`,
        })
      }

      async function runAction(actionName, payload) {
        busy.value = true
        try {
          return await owner.call(actionName, payload)
        } catch (err) {
          const message = extractErrorMessage(err, actionName)
          notify(tr("skin.toastActionFailed", { message }), "error")
          throw err
        } finally {
          busy.value = false
        }
      }

      async function selectDefault() {
        try {
          await runAction("set_skin", { skin_enabled: false, active_skin_id: null })
        } catch (_handled) {
          // Error already surfaced via notify in runAction.
        }
      }

      async function selectSkin(skinId) {
        try {
          await runAction("set_skin", { skin_enabled: true, active_skin_id: skinId })
        } catch (_handled) {
          // Error already surfaced via notify in runAction.
        }
      }

      function triggerSkinImport() {
        if (skinFileInput.value) {
          skinFileInput.value.value = ""
          skinFileInput.value.click()
        }
      }

      async function onSkinFileChange(ev) {
        const input = ev.target
        const file = input && input.files && input.files[0] ? input.files[0] : null
        if (!file) return
        const format = detectSkinImportFormat(file.name)
        if (!format) {
          notify(tr("skin.toastUnsupportedSkinFile", {}), "warning")
          return
        }
        try {
          const encoded = await readFileAsBase64(file)
          const updated = await runAction("install_custom_skin", {
            format,
            filename: encoded.filename,
            content_base64: encoded.base64,
            activate: true,
          })
          const activeName =
            (updated && updated.active_skin_payload && updated.active_skin_payload.name) ||
            encoded.filename
          notify(tr("skin.toastImported", { name: activeName }), "success")
        } catch (err) {
          if (!err || !err.code) {
            notify(
              tr("skin.toastActionFailed", { message: extractErrorMessage(err, file.name) }),
              "error",
            )
          }
        }
      }

      async function setBgMode(mode) {
        try {
          await runAction("set_background", { mode })
        } catch (_handled) {
          // Error already surfaced via notify in runAction.
        }
      }

      function triggerBgUpload() {
        if (bgFileInput.value) {
          bgFileInput.value.value = ""
          bgFileInput.value.click()
        }
      }

      async function onBgFileChange(ev) {
        const input = ev.target
        const file = input && input.files && input.files[0] ? input.files[0] : null
        if (!file) return
        try {
          const encoded = await readFileAsBase64(file)
          await runAction("upload_wallpaper", {
            filename: encoded.filename,
            content_base64: encoded.base64,
          })
          notify(tr("skin.toastWallpaperUploaded", {}), "success")
        } catch (err) {
          if (!err || !err.code) {
            notify(
              tr("skin.toastActionFailed", { message: extractErrorMessage(err, file.name) }),
              "error",
            )
          }
        }
      }

      async function clearWallpaper() {
        try {
          await runAction("clear_wallpaper", {})
          notify(tr("skin.toastWallpaperCleared", {}), "success")
        } catch (_handled) {
          // Error already surfaced via notify in runAction.
        }
      }

      function scheduleSliderCommit(partial) {
        bgSliderScheduler.schedule(partial)
      }

      function flushSliderCommit() {
        bgSliderScheduler.flush(false)
      }

      function onAlphaInput(ev) {
        const val = clampNumber(ev.target.value, 0.2, 1.0, 0.76)
        alphaDraft.value = val
        scheduleSliderCommit({ surface_alpha: val })
      }

      function onReadabilityInput(ev) {
        const val = clampNumber(ev.target.value, 0, 1, 0.55)
        readabilityDraft.value = val
        scheduleSliderCommit({ readability_scrim: val })
      }

      function onBlurInput(ev) {
        const val = Math.round(clampNumber(ev.target.value, 0, 32, 14))
        blurDraft.value = val
        scheduleSliderCommit({ blur: val })
      }

      async function applyPreset(presetKey) {
        const preset = BACKGROUND_PRESETS[presetKey]
        if (!preset) return
        bgSliderScheduler.cancel()
        alphaDraft.value = preset.surface_alpha
        readabilityDraft.value = preset.readability_scrim
        blurDraft.value = preset.blur
        if (docRef) {
          engine.previewBackgroundVars(preset, docRef)
        }
        try {
          await runAction("set_background", { ...preset })
        } catch (_handled) {
          // Error already surfaced via notify in runAction.
        }
      }

      async function disableIntro() {
        try {
          await runAction("set_intro", { enabled: false })
        } catch (_handled) {
          // Error already surfaced via notify in runAction.
        }
      }

      async function selectIntroPack(introId) {
        try {
          await runAction("set_intro", { enabled: true, active_intro_id: introId })
        } catch (_handled) {
          // Error already surfaced via notify in runAction.
        }
      }

      function previewActiveIntro() {
        const target =
          activeIntroPayload.value ||
          intros.value.find((item) => item && item.id === introPrefs.value.active_intro_id) ||
          intros.value[0] ||
          null
        if (!target) {
          notify(tr("skin.introToastNoActive", {}), "warning")
          return
        }
        open.value = false
        effectiveIntroControl.requestReplay(target)
      }

      return {
        open,
        busy,
        host,
        ownerState,
        pkgName,
        skinFileInput,
        bgFileInput,
        popoverEl,
        fallbackFabEl,
        showFallbackFab,
        alphaDraft,
        readabilityDraft,
        blurDraft,
        popoverStyle,
        skins,
        skinEnabled,
        activeSkinId,
        bgMode,
        hasCustomWallpaper,
        intros,
        introPrefs,
        activeIntroPayload,
        tr,
        skinLabel,
        startDomIntegration,
        teardownDomIntegration,
        toggleFromFallback,
        closePanel,
        openFullSettings,
        selectDefault,
        selectSkin,
        triggerSkinImport,
        onSkinFileChange,
        setBgMode,
        triggerBgUpload,
        onBgFileChange,
        clearWallpaper,
        onAlphaInput,
        onReadabilityInput,
        onBlurInput,
        flushSliderCommit,
        applyPreset,
        disableIntro,
        selectIntroPack,
        previewActiveIntro,
      }
    },
    template: `
      <span class="ks-stage-anchor" aria-hidden="true">
        <IntroStage :owner-state="ownerState" :host-info="host" :pkg-name="pkgName" />
        <Teleport to="body">
          <input
            ref="skinFileInput"
            class="ks-settings-hidden-input"
            type="file"
            accept=".zip,.css"
            data-test="ks-dock-skin-input"
            @change="onSkinFileChange"
          />
          <input
            ref="bgFileInput"
            class="ks-settings-hidden-input"
            type="file"
            accept=".png,.jpg,.jpeg,.webp,.gif,.svg"
            data-test="ks-dock-bg-input"
            @change="onBgFileChange"
          />

          <button
            v-if="showFallbackFab"
            ref="fallbackFabEl"
            type="button"
            class="ks-fallback-fab kt-v2-float kt-v2-edge"
            :class="{ 'ks-fallback-fab--active': open || skinEnabled }"
            :title="tr('skin.floatTitle', {})"
            :aria-label="tr('skin.floatTitle', {})"
            :aria-expanded="open ? 'true' : 'false'"
            data-test="ks-fallback-fab"
            @click.stop="toggleFromFallback"
          >
            <svg
              viewBox="0 0 24 24"
              width="15"
              height="15"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M12 2.5L20.5 9.5L12 21.5L3.5 9.5L12 2.5Z" />
              <path d="M3.5 9.5H20.5" />
              <path d="M12 2.5L8.5 9.5L12 21.5L15.5 9.5L12 2.5Z" />
            </svg>
          </button>

          <section
            v-if="open"
            ref="popoverEl"
            class="ks-dock-popover kt-v2-float kt-v2-edge"
            :style="popoverStyle"
            data-test="ks-dock-popover"
          >
            <header class="ks-dock-popover-header kt-v2-chrome kt-v2-line">
              <span class="ks-dock-popover-title">{{ tr("skin.floatTitle", {}) }}</span>
              <div class="ks-dock-popover-actions">
                <button
                  type="button"
                  class="ks-dock-text-btn"
                  data-test="ks-dock-open-settings"
                  @click="openFullSettings"
                >
                  {{ tr("skin.btnOpenSettingsShort", {}) }}
                </button>
                <button
                  type="button"
                  class="ks-dock-text-btn"
                  data-test="ks-dock-close"
                  @click="closePanel"
                >
                  {{ tr("skin.btnClose", {}) }}
                </button>
              </div>
            </header>

            <div class="ks-dock-popover-body">
              <div class="ks-dock-section">
                <div class="ks-dock-section-head">
                  <span>{{ tr("skin.floatSkinLabel", {}) }}</span>
                </div>
                <div class="ks-dock-skin-list">
                  <button
                    type="button"
                    class="ks-dock-chip"
                    :class="{ 'ks-dock-chip--active': !skinEnabled }"
                    :disabled="busy"
                    data-test="ks-dock-skin-default"
                    @click="selectDefault"
                  >
                    {{ tr("skin.defaultName", {}) }}
                  </button>
                  <button
                    v-for="skin in skins"
                    :key="skin.id"
                    type="button"
                    class="ks-dock-chip"
                    :class="{ 'ks-dock-chip--active': skinEnabled && activeSkinId === skin.id }"
                    :disabled="busy"
                    :data-test="'ks-dock-skin-' + skin.id"
                    @click="selectSkin(skin.id)"
                  >
                    {{ skinLabel(skin) }}
                  </button>
                </div>
                <div class="ks-dock-btn-row">
                  <button
                    type="button"
                    class="ks-dock-btn"
                    :disabled="busy"
                    data-test="ks-dock-import-btn"
                    @click="triggerSkinImport"
                  >
                    {{ tr("skin.floatQuickImport", {}) }}
                  </button>
                </div>
              </div>

              <div class="ks-dock-section">
                <div class="ks-dock-section-head">
                  <span>{{ tr("skin.floatBgLabel", {}) }}</span>
                </div>
                <div class="ks-dock-mode-row">
                  <button
                    type="button"
                    class="ks-dock-mode-btn"
                    :class="{ 'ks-dock-mode-btn--active': bgMode === 'off' }"
                    :disabled="busy"
                    data-test="ks-dock-bg-off"
                    @click="setBgMode('off')"
                  >
                    {{ tr("skin.modeOff", {}) }}
                  </button>
                  <button
                    type="button"
                    class="ks-dock-mode-btn"
                    :class="{ 'ks-dock-mode-btn--active': bgMode === 'skin' }"
                    :disabled="busy"
                    data-test="ks-dock-bg-skin"
                    @click="setBgMode('skin')"
                  >
                    {{ tr("skin.modeSkin", {}) }}
                  </button>
                  <button
                    type="button"
                    class="ks-dock-mode-btn"
                    :class="{ 'ks-dock-mode-btn--active': bgMode === 'custom' }"
                    :disabled="busy"
                    data-test="ks-dock-bg-custom"
                    @click="setBgMode('custom')"
                  >
                    {{ tr("skin.modeCustom", {}) }}
                  </button>
                </div>

                <div class="ks-dock-btn-row">
                  <button
                    type="button"
                    class="ks-dock-btn"
                    :disabled="busy"
                    data-test="ks-dock-upload-bg"
                    @click="triggerBgUpload"
                  >
                    {{ tr("skin.btnUploadBg", {}) }}
                  </button>
                  <button
                    type="button"
                    class="ks-dock-btn"
                    :disabled="busy || !hasCustomWallpaper"
                    data-test="ks-dock-clear-bg"
                    @click="clearWallpaper"
                  >
                    {{ tr("skin.btnClearBg", {}) }}
                  </button>
                </div>

                <div class="ks-dock-btn-row">
                  <button
                    type="button"
                    class="ks-dock-btn"
                    :disabled="busy"
                    data-test="ks-dock-preset-clear-reading"
                    @click="applyPreset('clearReading')"
                  >
                    {{ tr("skin.presetClearReading", {}) }}
                  </button>
                  <button
                    type="button"
                    class="ks-dock-btn"
                    :disabled="busy"
                    data-test="ks-dock-preset-vivid-artwork"
                    @click="applyPreset('vividArtwork')"
                  >
                    {{ tr("skin.presetVividArtwork", {}) }}
                  </button>
                </div>

                <div class="ks-dock-slider-row">
                  <span class="ks-dock-slider-label">{{ tr("skin.floatReadabilityLabel", {}) }}</span>
                  <input
                    class="ks-dock-slider-input"
                    type="range"
                    min="0.00"
                    max="1.00"
                    step="0.02"
                    :value="readabilityDraft"
                    data-test="ks-dock-slider-readability"
                    @input="onReadabilityInput"
                    @pointerup="flushSliderCommit"
                    @change="flushSliderCommit"
                  />
                  <span class="ks-dock-slider-num">{{ Math.round(readabilityDraft * 100) }}%</span>
                </div>

                <div class="ks-dock-slider-row">
                  <span class="ks-dock-slider-label">{{ tr("skin.floatOpacityLabel", {}) }}</span>
                  <input
                    class="ks-dock-slider-input"
                    type="range"
                    min="0.20"
                    max="1.00"
                    step="0.02"
                    :value="alphaDraft"
                    data-test="ks-dock-slider-alpha"
                    @input="onAlphaInput"
                    @pointerup="flushSliderCommit"
                    @change="flushSliderCommit"
                  />
                  <span class="ks-dock-slider-num">{{ Math.round(alphaDraft * 100) }}%</span>
                </div>

                <div class="ks-dock-slider-row">
                  <span class="ks-dock-slider-label">{{ tr("skin.floatBlurLabel", {}) }}</span>
                  <input
                    class="ks-dock-slider-input"
                    type="range"
                    min="0"
                    max="32"
                    step="1"
                    :value="blurDraft"
                    data-test="ks-dock-slider-blur"
                    @input="onBlurInput"
                    @pointerup="flushSliderCommit"
                    @change="flushSliderCommit"
                  />
                  <span class="ks-dock-slider-num">{{ blurDraft }}px</span>
                </div>
              </div>

              <div v-if="intros.length > 0" class="ks-dock-section" data-testid="ks-dock-intro-section">
                <div class="ks-dock-section-head">
                  <span>{{ tr("skin.floatIntroLabel", {}) }}</span>
                </div>
                <div class="ks-dock-skin-list">
                  <button
                    type="button"
                    class="ks-dock-chip"
                    :class="{ 'ks-dock-chip--active': !introPrefs.enabled }"
                    :disabled="busy"
                    data-testid="ks-dock-intro-off"
                    @click="disableIntro"
                  >
                    {{ tr("skin.floatIntroOff", {}) }}
                  </button>
                  <button
                    v-for="pack in intros"
                    :key="pack.id"
                    type="button"
                    class="ks-dock-chip"
                    :class="{ 'ks-dock-chip--active': introPrefs.enabled && introPrefs.active_intro_id === pack.id }"
                    :disabled="busy"
                    :data-testid="'ks-dock-intro-' + pack.id"
                    @click="selectIntroPack(pack.id)"
                  >
                    {{ pack.name || pack.id }}
                  </button>
                </div>
                <div class="ks-dock-btn-row">
                  <button
                    type="button"
                    class="ks-dock-btn"
                    :disabled="busy || intros.length === 0"
                    data-testid="ks-dock-intro-preview"
                    @click="previewActiveIntro"
                  >
                    {{ tr("skin.floatIntroPreview", {}) }}
                  </button>
                </div>
              </div>
            </div>
          </section>
        </Teleport>
      </span>
    `,
  }
}
