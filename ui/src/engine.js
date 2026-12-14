/**
 * kohaku-skin DOM runtime engine.
 * Applies active skin tokens, rewritten CSS, and the background image layer,
 * and guarantees complete DOM cleanup when disabled or disposed.
 */

import { watch } from "vue"

import { preloadImage } from "./imageReady.js"
import { createFxCanvasController } from "./IntroFxCanvas.js"
import {
  buildApiBase,
  clampNumber,
  escapeCssUrl,
  resolveWallpaper,
  rewriteRelativeCssUrls,
  sanitizeCssIdentifier,
} from "./utils.js"

export const STYLE_ELEMENT_ID = "kohaku-skin-active-css"
export const BG_ROOT_ID = "kohaku-skin-bg-root"

const ALLOWED_TOKEN_NAME = /^--ks-[a-z0-9-]+$/i

/**
 * Ensure the background root DOM tree exists at the start of document.body.
 */
function ensureBgRoot(doc) {
  let root = doc.getElementById(BG_ROOT_ID)
  if (root) return root

  root = doc.createElement("div")
  root.id = BG_ROOT_ID
  root.setAttribute("aria-hidden", "true")

  const dimmerEl = doc.createElement("div")
  dimmerEl.className = "ks-bg-dimmer"

  root.appendChild(dimmerEl)

  if (doc.body) {
    if (doc.body.firstChild) {
      doc.body.insertBefore(root, doc.body.firstChild)
    } else {
      doc.body.appendChild(root)
    }
  }
  return root
}

/**
 * Remove the background root DOM tree if present.
 */
function removeBgRoot(doc) {
  const existing = doc.getElementById(BG_ROOT_ID)
  if (existing && existing.parentNode) {
    existing.parentNode.removeChild(existing)
  }
}

/**
 * Ensure the active skin <style> element exists inside document.head and set its CSS text.
 */
function upsertActiveStyle(doc, cssText) {
  let styleEl = doc.getElementById(STYLE_ELEMENT_ID)
  if (!styleEl) {
    styleEl = doc.createElement("style")
    styleEl.id = STYLE_ELEMENT_ID
    styleEl.setAttribute("data-kohaku-skin", "active")
    if (doc.head) {
      doc.head.appendChild(styleEl)
    }
  }
  if (styleEl.textContent !== cssText) {
    styleEl.textContent = cssText
  }
  return styleEl
}

/**
 * Remove the active skin <style> element if present.
 */
function removeActiveStyle(doc) {
  const existing = doc.getElementById(STYLE_ELEMENT_ID)
  if (existing && existing.parentNode) {
    existing.parentNode.removeChild(existing)
  }
}

/**
 * Create an isolated skin runtime engine bound to a package name.
 */
export function createSkinEngine(pkgName) {
  const appliedTokenKeys = new Set()
  let liveFxController = null
  let requestId = 0
  let requested = null
  let currentLayer = null
  let pendingVideo = null
  let outgoing = null
  let retireTimer = null
  let liveFxPreset = ""
  let liveParallaxHandler = null
  let liveParallaxWin = null
  let liveParallaxRafId = null
  let liveParallaxRafIsTimeout = false
  let liveParallaxRootEl = null
  let liveParallaxPendingX = 0
  let liveParallaxPendingY = 0
  let liveParallaxHasPending = false
  let liveMotionMql = null
  let liveMotionHandler = null

  function isReducedMotionPreferred(winRef) {
    if (!winRef || typeof winRef.matchMedia !== "function") return false
    const mql = winRef.matchMedia("(prefers-reduced-motion: reduce)")
    return Boolean(mql && mql.matches)
  }

  function cancelParallaxFrame() {
    if (liveParallaxRafId === null) return
    if (liveParallaxRafIsTimeout) {
      clearTimeout(liveParallaxRafId)
    } else if (liveParallaxWin && typeof liveParallaxWin.cancelAnimationFrame === "function") {
      liveParallaxWin.cancelAnimationFrame(liveParallaxRafId)
    }
    liveParallaxRafId = null
    liveParallaxRafIsTimeout = false
  }

  function detachReducedMotionListener() {
    if (liveMotionMql && liveMotionHandler) {
      if (typeof liveMotionMql.removeEventListener === "function") {
        liveMotionMql.removeEventListener("change", liveMotionHandler)
      } else if (typeof liveMotionMql.removeListener === "function") {
        liveMotionMql.removeListener(liveMotionHandler)
      }
    }
    liveMotionMql = null
    liveMotionHandler = null
  }

  function detachImageParallaxListener(doc) {
    cancelParallaxFrame()
    liveParallaxHasPending = false
    if (liveParallaxHandler && liveParallaxWin && typeof liveParallaxWin.removeEventListener === "function") {
      liveParallaxWin.removeEventListener("pointermove", liveParallaxHandler)
    }
    liveParallaxHandler = null
    liveParallaxWin = null
    const cachedRoot = liveParallaxRootEl
    liveParallaxRootEl = null
    const targetRoot =
      cachedRoot && cachedRoot.isConnected !== false
        ? cachedRoot
        : doc
          ? doc.getElementById(BG_ROOT_ID)
          : null
    if (targetRoot) {
      targetRoot.removeAttribute("data-ks-live-image")
      if (targetRoot.style && typeof targetRoot.style.removeProperty === "function") {
        targetRoot.style.removeProperty("--ks-parallax-x")
        targetRoot.style.removeProperty("--ks-parallax-y")
      }
    }
    if (liveFxController && typeof liveFxController.setParallax === "function") {
      liveFxController.setParallax(0, 0)
    }
  }

  function attachImageParallaxListener(doc, bgRoot, winRef) {
    if (!doc || !bgRoot || !winRef || typeof winRef.addEventListener !== "function") return
    if (isReducedMotionPreferred(winRef)) {
      detachImageParallaxListener(doc)
      return
    }
    if (liveParallaxHandler && liveParallaxWin === winRef) {
      return
    }
    detachImageParallaxListener(doc)
    liveParallaxRootEl = bgRoot
    bgRoot.setAttribute("data-ks-live-image", "true")
    liveParallaxWin = winRef

    const flushParallaxFrame = () => {
      liveParallaxRafId = null
      liveParallaxRafIsTimeout = false
      if (!liveParallaxHasPending || doc.hidden === true) return
      liveParallaxHasPending = false
      const vw = Math.max(1, winRef.innerWidth || 1280)
      const vh = Math.max(1, winRef.innerHeight || 720)
      const nx = clampNumber((liveParallaxPendingX / vw - 0.5) * 2, -1, 1, 0)
      const ny = clampNumber((liveParallaxPendingY / vh - 0.5) * 2, -1, 1, 0)
      if (!liveParallaxRootEl || liveParallaxRootEl.isConnected === false) {
        liveParallaxRootEl = doc.getElementById(BG_ROOT_ID)
      }
      if (
        liveParallaxRootEl &&
        liveParallaxRootEl.style &&
        typeof liveParallaxRootEl.style.setProperty === "function"
      ) {
        liveParallaxRootEl.style.setProperty("--ks-parallax-x", `${(-nx * 10).toFixed(1)}px`)
        liveParallaxRootEl.style.setProperty("--ks-parallax-y", `${(-ny * 7).toFixed(1)}px`)
      }
      if (liveFxController) {
        liveFxController.setParallax(nx, ny)
      }
    }

    liveParallaxHandler = (ev) => {
      if (!ev || doc.hidden === true) return
      liveParallaxPendingX = Number(ev.clientX) || 0
      liveParallaxPendingY = Number(ev.clientY) || 0
      liveParallaxHasPending = true
      if (liveParallaxRafId !== null) return
      if (typeof winRef.requestAnimationFrame === "function") {
        liveParallaxRafIsTimeout = false
        liveParallaxRafId = winRef.requestAnimationFrame(flushParallaxFrame)
      } else {
        liveParallaxRafIsTimeout = true
        liveParallaxRafId = setTimeout(flushParallaxFrame, 16)
      }
    }
    winRef.addEventListener("pointermove", liveParallaxHandler, { passive: true })
  }

  function ensureReducedMotionListener(doc, winRef) {
    if (!winRef || typeof winRef.matchMedia !== "function") return
    if (liveMotionMql && liveMotionHandler) return
    const mql = winRef.matchMedia("(prefers-reduced-motion: reduce)")
    if (!mql) return
    liveMotionMql = mql
    liveMotionHandler = (ev) => {
      const reduced = Boolean(ev && "matches" in ev ? ev.matches : mql.matches)
      if (reduced) {
        detachImageParallaxListener(doc)
      } else {
        const curRoot = doc ? doc.getElementById(BG_ROOT_ID) : null
        if (curRoot) {
          attachImageParallaxListener(doc, curRoot, winRef)
        }
      }
    }
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", liveMotionHandler)
    } else if (typeof mql.addListener === "function") {
      mql.addListener(liveMotionHandler)
    }
  }

  function syncLiveEffects(doc, liveSource) {
    const bgRoot = doc.getElementById(BG_ROOT_ID)
    const winRef = doc.defaultView
    // Keep the outgoing layer's geometry independent of the new wallpaper mode.
    currentLayer?.el.classList.toggle("is-live", liveSource?.kind === "image")
    if (liveSource?.kind === "image") {
      ensureReducedMotionListener(doc, winRef)
      attachImageParallaxListener(doc, bgRoot, winRef)
    } else {
      detachReducedMotionListener()
      detachImageParallaxListener(doc)
    }

    if (!liveSource || liveSource.kind === "static" || liveSource.fxPreset === "minimal-clean") {
      liveFxController?.dispose()
      liveFxController = null
      liveFxPreset = ""
      bgRoot?.querySelector(".ks-bg-fx-canvas")?.remove()
      return
    }

    const dimmerEl = bgRoot.querySelector(".ks-bg-dimmer")
    let canvasEl =
      typeof bgRoot.querySelector === "function" ? bgRoot.querySelector(".ks-bg-fx-canvas") : null
    if (!canvasEl) {
      canvasEl = doc.createElement("canvas")
      canvasEl.className = "ks-bg-fx-canvas"
      canvasEl.setAttribute("aria-hidden", "true")
      if (dimmerEl && dimmerEl.parentNode === bgRoot) {
        bgRoot.insertBefore(canvasEl, dimmerEl)
      } else {
        bgRoot.appendChild(canvasEl)
      }
    }

    const enableAmbientFlares = liveSource.kind === "image"
    if (!liveFxController) {
      liveFxPreset = liveSource.fxPreset
      liveFxController = createFxCanvasController(canvasEl, {
        preset: liveSource.fxPreset,
        mode: "ambient",
        bursts: [],
        showAmbientFlares: enableAmbientFlares,
        focalPoint: liveSource.focalPoint,
        secondaryPoint: liveSource.secondaryPoint,
        doc,
        win: winRef,
      })
      liveFxController.start()
    } else {
      if (liveFxPreset !== liveSource.fxPreset) {
        liveFxPreset = liveSource.fxPreset
        liveFxController.setPreset(liveSource.fxPreset)
      }
      liveFxController.setAmbientFlares(
        enableAmbientFlares,
        liveSource.focalPoint,
        liveSource.secondaryPoint,
      )
    }
  }

  function removeLayer(el) {
    if (el.tagName === "VIDEO") {
      el.onplaying = el.onloadeddata = el.onerror = null
      el.pause()
      el.removeAttribute("src")
      el.load()
    }
    el.remove()
  }

  function syncVideoVisibility() {
    const video = currentLayer?.el
    if (video?.tagName !== "VIDEO") return
    if (video.ownerDocument.hidden) video.pause()
    else video.play()?.catch(() => {
      // Autoplay may be blocked; keep the decoded first frame on screen.
    })
  }

  function clearWallpaper(doc) {
    requestId += 1
    requested = null
    currentLayer = null
    pendingVideo = null
    outgoing = null
    clearTimeout(retireTimer)
    doc.removeEventListener("visibilitychange", syncVideoVisibility)
    syncLiveEffects(doc, null)
    doc.getElementById(BG_ROOT_ID)?.querySelectorAll("video").forEach(removeLayer)
    removeBgRoot(doc)
    doc.documentElement.removeAttribute("data-ks-bg-active")
    doc.documentElement.removeAttribute("data-ks-plate")
    doc.documentElement.removeAttribute("data-ks-blur-off")
  }

  function showLayer(doc, el, url) {
    const root = ensureBgRoot(doc)
    const video = el.tagName === "VIDEO"
    const previous = currentLayer?.el
    // Freeze the previous image before changing the inherited URL. It stays
    // fully opaque underneath the incoming layer for the entire crossfade.
    if (previous) {
      if (outgoing) {
        // Finish an interrupted entrance before releasing its underlay.
        previous.style.setProperty("--ks-bg-enter-time", "0s")
        removeLayer(outgoing)
      }
      outgoing = previous
      if (previous.tagName === "VIDEO") previous.pause()
      else previous.style.backgroundImage = doc.documentElement.style.getPropertyValue("--ks-bg-image")
    }
    const image = video ? requested.posterUrl : url
    setTrackedProperty(doc.documentElement, "--ks-bg-image", image ? `url("${escapeCssUrl(image)}")` : "none")
    setFlag(doc.documentElement, "data-ks-bg-active", true)
    currentLayer = { el, url }
    doc.removeEventListener("visibilitychange", syncVideoVisibility)
    if (video) {
      el.classList.add("is-ready")
      doc.addEventListener("visibilitychange", syncVideoVisibility)
      syncVideoVisibility()
    } else {
      el.className = "ks-bg-image"
      root.insertBefore(el, pendingVideo || root.querySelector(".ks-bg-fx-canvas, .ks-bg-dimmer"))
    }
    syncLiveEffects(doc, requested)
    if (previous) {
      clearTimeout(retireTimer)
      retireTimer = setTimeout(() => {
        removeLayer(previous)
        outgoing = null
      }, 260)
    }
  }

  function requestWallpaper(doc, source) {
    const last = requested
    requested = source
    const video = source.kind === "video"
    if (last?.url === source.url && (last.kind === "video") === video) {
      const effectsChanged = last.kind !== source.kind || last.fxPreset !== source.fxPreset ||
        String(last.focalPoint) !== String(source.focalPoint) ||
        String(last.secondaryPoint) !== String(source.secondaryPoint)
      if (effectsChanged && currentLayer?.url === source.url) syncLiveEffects(doc, source)
      return
    }

    const id = ++requestId
    if (pendingVideo) {
      removeLayer(pendingVideo)
      pendingVideo = null
    }
    if (currentLayer?.url === source.url && (currentLayer.el.tagName === "VIDEO") === video) {
      syncLiveEffects(doc, source)
      return
    }

    const imageUrl = video ? source.posterUrl : source.url
    if (imageUrl && (!video || !currentLayer)) {
      preloadImage(imageUrl).then((ready) => {
        if (id !== requestId || (video && currentLayer)) return
        if (ready) showLayer(doc, doc.createElement("div"), imageUrl)
        else if (!video) requested = null
      })
    }
    if (!video) return

    const root = ensureBgRoot(doc)
    const el = doc.createElement("video")
    pendingVideo = el
    el.className = "ks-bg-video"
    el.muted = true
    el.loop = true
    el.playsInline = true
    el.preload = "auto"
    el.onloadeddata = el.onplaying = () => {
      if (id !== requestId || pendingVideo !== el) return
      pendingVideo = null
      el.onplaying = el.onloadeddata = el.onerror = null
      showLayer(doc, el, source.url)
    }
    el.onerror = () => {
      if (id !== requestId) return
      pendingVideo = null
      removeLayer(el)
      requested = null
      if (source.posterUrl) {
        requestWallpaper(doc, { ...source, kind: "static", url: source.posterUrl })
      }
    }
    root.insertBefore(el, root.querySelector(".ks-bg-fx-canvas, .ks-bg-dimmer"))
    el.src = source.url
  }

  function clearInlineTokens(rootEl) {
    for (const key of appliedTokenKeys) {
      rootEl.style.removeProperty(key)
    }
    appliedTokenKeys.clear()
  }

  function setTrackedProperty(rootEl, key, value) {
    if (rootEl.style.getPropertyValue(key) !== value) rootEl.style.setProperty(key, value)
    appliedTokenKeys.add(key)
  }

  function clearAll(doc) {
    if (!doc || !doc.documentElement) return
    clearWallpaper(doc)
    const rootEl = doc.documentElement
    rootEl.removeAttribute("data-ks-active")
    rootEl.removeAttribute("data-ks-skin")
    clearInlineTokens(rootEl)
    removeActiveStyle(doc)
  }

  function applyOwnerState(ownerState, hostInfoValue, doc) {
    if (!doc || !doc.documentElement) return
    if (!ownerState || typeof ownerState !== "object") {
      clearAll(doc)
      return
    }

    const rootEl = doc.documentElement
    const prefs = ownerState.preferences && typeof ownerState.preferences === "object"
      ? ownerState.preferences
      : null
    if (!prefs) {
      clearAll(doc)
      return
    }

    const tokens = new Map()

    const apiBase = buildApiBase(hostInfoValue, pkgName)
    const payload = ownerState.active_skin_payload
    const skinActive =
      prefs.skin_enabled === true &&
      payload !== null &&
      typeof payload === "object" &&
      typeof payload.id === "string" &&
      payload.id.trim().length > 0

    if (skinActive) {
      const safeId = sanitizeCssIdentifier(payload.id)
      setFlag(rootEl, "data-ks-active", true)
      if (rootEl.getAttribute("data-ks-skin") !== safeId) rootEl.setAttribute("data-ks-skin", safeId)

      if (payload.tokens && typeof payload.tokens === "object") {
        for (const [tokenKey, tokenVal] of Object.entries(payload.tokens)) {
          if (
            ALLOWED_TOKEN_NAME.test(tokenKey) &&
            (typeof tokenVal === "string" || typeof tokenVal === "number")
          ) {
            const trimmed = String(tokenVal).trim()
            if (trimmed) {
              tokens.set(tokenKey, trimmed)
            }
          }
        }
      }

      const rawCss = typeof payload.css_text === "string" ? payload.css_text : ""
      const rewrittenCss = rewriteRelativeCssUrls(rawCss, apiBase, payload.id)
      if (rewrittenCss.trim().length > 0) {
        upsertActiveStyle(doc, rewrittenCss)
      } else {
        removeActiveStyle(doc)
      }
    } else {
      rootEl.removeAttribute("data-ks-active")
      rootEl.removeAttribute("data-ks-skin")
      removeActiveStyle(doc)
    }

    const source = resolveWallpaper(ownerState, apiBase)
    if (source) {
      const bg = prefs.background || {}
      tokens.set("--ks-bg-image", currentLayer ? rootEl.style.getPropertyValue("--ks-bg-image") : "none")
      tokens.set("--ks-bg-fit", bg.fit === "contain" ? "contain" : "cover")
      tokens.set("--ks-bg-dim", String(clampNumber(bg.dim, 0, 0.85, 0.24)))
      tokens.set("--ks-surface-alpha", String(clampNumber(bg.surface_alpha, 0.2, 1, 0.76)))
      tokens.set("--ks-backdrop-blur", `${Math.round(clampNumber(bg.blur, 0, 32, 14))}px`)
      tokens.set("--ks-readability", String(clampNumber(bg.readability_scrim, 0, 1, 0.55)))
    } else if (appliedTokenKeys.has("--ks-bg-image")) {
      clearWallpaper(doc)
    }
    for (const key of appliedTokenKeys) {
      if (!tokens.has(key)) {
        rootEl.style.removeProperty(key)
        appliedTokenKeys.delete(key)
      }
    }
    for (const [key, value] of tokens) setTrackedProperty(rootEl, key, value)
    if (source) {
      setFlag(rootEl, "data-ks-blur-off", tokens.get("--ks-backdrop-blur") === "0px")
      setFlag(rootEl, "data-ks-plate", Number(tokens.get("--ks-readability")) > 0.02)
      requestWallpaper(doc, source)
    }
  }

  function setFlag(rootEl, name, enabled) {
    if (enabled && rootEl.getAttribute(name) !== "true") rootEl.setAttribute(name, "true")
    if (!enabled && rootEl.hasAttribute(name)) rootEl.removeAttribute(name)
  }

  /**
   * Apply transient slider values directly to CSS variables while dragging
   * before the debounced RPC commits to the backend owner.
   */
  function previewBackgroundVars(partial, doc) {
    if (!doc || !doc.documentElement) return
    const rootEl = doc.documentElement
    if (!requested && !currentLayer) return
    if (partial.dim !== undefined) {
      setTrackedProperty(rootEl, "--ks-bg-dim", String(clampNumber(partial.dim, 0, 0.85, 0.24)))
    }
    if (partial.blur !== undefined) {
      const blur = Math.round(clampNumber(partial.blur, 0, 32, 14))
      setTrackedProperty(rootEl, "--ks-backdrop-blur", `${blur}px`)
      setFlag(rootEl, "data-ks-blur-off", blur === 0)
    }
    if (partial.surface_alpha !== undefined) {
      setTrackedProperty(
        rootEl,
        "--ks-surface-alpha",
        String(clampNumber(partial.surface_alpha, 0.2, 1.0, 0.76)),
      )
    }
    if (partial.readability_scrim !== undefined) {
      const readability = clampNumber(partial.readability_scrim, 0, 1, 0.55)
      setTrackedProperty(rootEl, "--ks-readability", String(readability))
      setFlag(rootEl, "data-ks-plate", readability > 0.02)
    }
  }

  return {
    applyOwnerState,
    previewBackgroundVars,
    clearAll,
    getAppliedTokenKeys: () => new Set(appliedTokenKeys),
  }
}

const engineActiveBindings = new WeakMap()

/**
 * Subscribe a reactive owner state ref and host ref to the skin engine.
 * Ensures only a single active owner watcher drives engine updates at a time.
 * Returns the Vue watch stop handle.
 */
export function bindOwnerToEngine(engine, owner, hostRef, doc) {
  let bindings = engineActiveBindings.get(engine)
  if (!bindings) {
    bindings = new Set()
    engineActiveBindings.set(engine, bindings)
  }

  const binding = {
    applyCurrent() {
      const stateVal = owner.state ? owner.state.value : null
      if (stateVal !== null && stateVal !== undefined) {
        engine.applyOwnerState(stateVal, hostRef ? hostRef.value : null, doc)
      }
    },
  }
  bindings.add(binding)

  const stopWatch = watch(
    [owner.state, hostRef],
    ([stateVal, hostVal]) => {
      if (bindings.values().next().value !== binding) return
      if (stateVal !== null && stateVal !== undefined) {
        engine.applyOwnerState(stateVal, hostVal, doc)
      }
    },
    { immediate: true },
  )

  return () => {
    const wasActive = bindings.values().next().value === binding
    bindings.delete(binding)
    stopWatch()
    if (wasActive && bindings.size > 0) {
      bindings.values().next().value.applyCurrent()
    }
  }
}
