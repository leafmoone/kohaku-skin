/**
 * Fullscreen one-shot cinematic boot intro stage for kohaku-skin.
 *
 * Supports three modes:
 * - "director": multi-layer smoothstep reveals (radial / wipe / fade) + camera breathing + mouse parallax
 * - "single": 1-image automatic 3-stage cinema (SVG glowing lineart -> neon bloom -> crisp hero)
 * - "video": fullscreen object-fit cover video playback with synced audio fade
 *
 * Uses quintic smootherstep outro dissolution with immediate pointer-events release,
 * Web Audio synth:starlight harmonic generator, and zero-error autoplay unlock UX.
 */

import { Teleport, computed, defineComponent, h, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue"
import { useLocale } from "@kohakuterrarium/ui-sdk"

import { createFxCanvasController } from "./IntroFxCanvas.js"
import { preloadImage } from "./imageReady.js"
import { translateSkinText } from "./i18n.js"
import {
  buildApiBase,
  buildIntroAssetUrl,
  clampNumber,
  computeLayerOpacity,
  escapeCssUrl,
  findActiveSubtitle,
  normalizeIntroPrefs,
  normalizeMotionPointPair,
  normalizePointPair,
  resolveWallpaper,
  smootherstep,
  smoothstep,
} from "./utils.js"

let hasAutoPlayedStartupInTab = false

/**
 * Create a reactive playback controller shared between DockSkinPanel, SettingsView, and IntroStage.
 */
export function createIntroPlaybackControl() {
  const playing = ref(false)
  const replaySeq = ref(0)
  const requestedPayload = ref(null)

  function requestReplay(payload) {
    requestedPayload.value = payload && typeof payload === "object" ? payload : null
    replaySeq.value += 1
  }

  function stop() {
    playing.value = false
    requestedPayload.value = null
  }

  return {
    playing,
    replaySeq,
    requestedPayload,
    requestReplay,
    stop,
  }
}

function createStarlightSynth(durationSec, outroStartSec, initialVolume) {
  const AudioCtx =
    typeof window !== "undefined" ? window.AudioContext || window.webkitAudioContext : null
  if (!AudioCtx) return null
  let ctx = null
  try {
    ctx = new AudioCtx()
  } catch (_err) {
    return null
  }
  const master = ctx.createGain()
  const baseVol = clampNumber(initialVolume, 0, 1, 0.85) * 0.22
  const now = ctx.currentTime
  master.gain.setValueAtTime(0.0001, now)
  master.gain.exponentialRampToValueAtTime(Math.max(0.0001, baseVol), now + 1.4)
  master.connect(ctx.destination)

  const notes = [261.63, 329.63, 392.0, 523.25, 659.25]
  const oscillators = []
  for (let i = 0; i < notes.length; i += 1) {
    const osc = ctx.createOscillator()
    const oscGain = ctx.createGain()
    osc.type = i % 2 === 0 ? "sine" : "triangle"
    osc.frequency.setValueAtTime(notes[i], now)
    oscGain.gain.setValueAtTime(0.16 / notes.length, now)
    osc.connect(oscGain)
    oscGain.connect(master)
    osc.start(now)
    osc.stop(now + durationSec + 0.3)
    oscillators.push(osc)
  }

  const climaxAt = now + Math.min(outroStartSec * 0.72, durationSec * 0.58)
  const chimeNotes = [783.99, 1046.5, 1318.51]
  for (let i = 0; i < chimeNotes.length; i += 1) {
    const chime = ctx.createOscillator()
    const chimeGain = ctx.createGain()
    const startAt = climaxAt + i * 0.14
    chime.type = "sine"
    chime.frequency.setValueAtTime(chimeNotes[i], startAt)
    chimeGain.gain.setValueAtTime(0.0001, startAt)
    chimeGain.gain.exponentialRampToValueAtTime(0.12, startAt + 0.08)
    chimeGain.gain.exponentialRampToValueAtTime(0.0001, startAt + 1.8)
    chime.connect(chimeGain)
    chimeGain.connect(master)
    chime.start(startAt)
    chime.stop(startAt + 1.9)
    oscillators.push(chime)
  }

  let closed = false

  function updateGain(volume, muted, fadeFactor) {
    if (closed || !ctx || ctx.state === "closed") return
    const target = muted ? 0 : clampNumber(volume, 0, 1, 0.85) * 0.22 * clampNumber(fadeFactor, 0, 1, 1)
    master.gain.setTargetAtTime(target, ctx.currentTime, 0.06)
  }

  function unlock() {
    if (closed || !ctx || ctx.state === "closed") return Promise.resolve(false)
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      return ctx.resume().then(() => true).catch(() => false)
    }
    return Promise.resolve(true)
  }

  function isSuspended() {
    return !closed && ctx && ctx.state === "suspended"
  }

  function close() {
    if (closed) return
    closed = true
    for (const osc of oscillators) {
      try {
        osc.stop()
      } catch (_err) {
        // Ignore already-stopped oscillator.
      }
    }
    try {
      void ctx.close()
    } catch (_err) {
      // Ignore close errors.
    }
  }

  return { updateGain, unlock, isSuspended, close }
}

function revealMask(layer, t) {
  const reveal = layer && typeof layer.reveal === "string" ? layer.reveal : "fade"
  if (reveal !== "radial" && reveal !== "wipe") return ""
  const inSec = clampNumber(layer.in_sec, 0, 120, 0)
  const inDur = clampNumber(layer.in_dur, 0, 60, 0)
  if (t >= inSec + inDur) return ""
  const progress = smoothstep(inSec, inSec + inDur, t)

  if (reveal === "radial") {
    const origin = normalizeMotionPointPair(layer.origin, 0.5, 0.5)
    const ox = `${(origin[0] * 100).toFixed(1)}%`
    const oy = `${(origin[1] * 100).toFixed(1)}%`
    const radius = progress * 145
    const feather = Math.min(165, radius + 24)
    return `radial-gradient(circle at ${ox} ${oy}, #000 ${radius.toFixed(1)}%, transparent ${feather.toFixed(1)}%)`
  }

  const edge = progress * 135 - 15
  const feather = edge + 26
  return `linear-gradient(125deg, #000 ${edge.toFixed(1)}%, transparent ${feather.toFixed(1)}%)`
}

function buildLayers(payload, base, dur) {
  if (payload.mode === "video") return []
  if (payload.mode === "single") {
    const url = buildIntroAssetUrl(base, payload.id, payload.auto_stages_image)
    const focal = normalizePointPair(payload.focal_point, 0.5, 0.45)
    const stage1 = {
      in_sec: 0.05,
      in_dur: Math.max(0.8, dur * 0.28),
      out_sec: dur * 0.36,
      out_dur: Math.max(0.6, dur * 0.14),
      reveal: "radial",
      origin: focal,
    }
    const stage2 = {
      in_sec: dur * 0.16,
      in_dur: Math.max(0.8, dur * 0.24),
      out_sec: dur * 0.5,
      out_dur: Math.max(0.6, dur * 0.14),
      reveal: "radial",
      origin: focal,
    }
    const stage3 = {
      in_sec: dur * 0.34,
      in_dur: Math.max(0.9, dur * 0.24),
      out_sec: 0,
      out_dur: 0,
      reveal: "radial",
      origin: focal,
    }
    const stages = [
      { spec: stage1, cls: "ks-intro-layer ks-intro-layer--edge" },
      { spec: stage2, cls: "ks-intro-layer ks-intro-layer--neon" },
      { spec: stage3, cls: "ks-intro-layer ks-intro-layer--hero" },
    ]
    return stages.map((stage) => ({ ...stage, url }))
  }
  const layers = Array.isArray(payload.layers) ? payload.layers : []
  return layers.map((spec) => ({
    spec,
    cls: "ks-intro-layer",
    url: buildIntroAssetUrl(base, payload.id, spec.src),
  }))
}

function paintLayer(layer, elapsed, transform) {
  const opacity = computeLayerOpacity(layer.spec, elapsed)
  if (!opacity && !layer.visible) return
  const style = layer.el.style
  layer.visible = opacity > 0
  const alpha = opacity.toFixed(3)
  if (alpha !== layer.alpha) {
    layer.alpha = alpha
    style.opacity = alpha
  }
  const mask = opacity ? revealMask(layer.spec, elapsed) : ""
  if (mask !== (layer.mask || "")) {
    layer.mask = mask
    style.maskImage = mask
    style.webkitMaskImage = mask
  }
  if (opacity && layer.transform !== transform) {
    layer.transform = transform
    style.transform = transform
  }
}

function paintSubtitle(el, sub) {
  if (!sub) {
    if (!el.hidden) el.hidden = true
    return
  }
  const [primary, secondary] = el.children
  if (primary.textContent !== sub.primary) primary.textContent = sub.primary
  if (secondary.textContent !== sub.secondary) secondary.textContent = sub.secondary
  if (el.hidden) el.hidden = false
  const alpha = String(Number(sub.opacity.toFixed(3)))
  if (el.style.opacity !== alpha) el.style.opacity = alpha
}

function buildSvgControlIcon(paths) {
  return h(
    "svg",
    {
      viewBox: "0 0 24 24",
      width: "13",
      height: "13",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    paths.map((p) => h(p.tag, p.attrs)),
  )
}

function iconVolumeOn() {
  return buildSvgControlIcon([
    { tag: "polygon", attrs: { points: "11 5 6 9 2 9 2 15 6 15 11 19 11 5" } },
    { tag: "path", attrs: { d: "M15.54 8.46a5 5 0 0 1 0 7.07" } },
    { tag: "path", attrs: { d: "M19.07 4.93a10 10 0 0 1 0 14.14" } },
  ])
}

function iconVolumeOff() {
  return buildSvgControlIcon([
    { tag: "polygon", attrs: { points: "11 5 6 9 2 9 2 15 6 15 11 19 11 5" } },
    { tag: "line", attrs: { x1: "23", y1: "9", x2: "17", y2: "15" } },
    { tag: "line", attrs: { x1: "17", y1: "9", x2: "23", y2: "15" } },
  ])
}

function iconReplay() {
  return buildSvgControlIcon([
    { tag: "polyline", attrs: { points: "1 4 1 10 7 10" } },
    { tag: "path", attrs: { d: "M3.51 15a9 9 0 1 0 2.13-9.36L1 10" } },
  ])
}

export function createIntroStageComponent(playbackControl) {
  return defineComponent({
    name: "KohakuSkinIntroStage",
    props: {
      ownerState: { type: Object, default: null },
      hostInfo: { type: Object, default: null },
      pkgName: { type: String, required: true },
    },
    setup(props) {
      let locale = ref("en")
      try {
        locale = useLocale()
      } catch (_err) {
        locale = ref("en")
      }

      const tr = (key, params) => translateSkinText(locale.value, key, params)

      const activePayload = shallowRef(null)
      const audioMuted = ref(false)
      const audioBlocked = ref(false)
      const overlayEl = ref(null)
      const subtitleEl = ref(null)
      const canvasEl = ref(null)
      const videoEl = ref(null)

      let generation = 0
      let layers = []
      let rafId = null
      let readyTimer = null
      let skipStart = null
      let skipOpacity = 1
      let currentTime = 0
      let outroProgress = 0
      let parallaxX = 0
      let parallaxY = 0
      let targetParallaxX = 0
      let targetParallaxY = 0
      let fxController = null
      let htmlAudio = null
      let synthAudio = null
      let keyListenerBound = false

      const introPrefs = computed(() =>
        normalizeIntroPrefs(
          props.ownerState && props.ownerState.preferences ? props.ownerState.preferences.intro : null,
        ),
      )

      const apiBase = computed(() => buildApiBase(props.hostInfo, props.pkgName))

      function cleanupMediaAndTimers() {
        generation += 1
        clearTimeout(readyTimer)
        if (rafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(rafId)
          rafId = null
        }
        if (fxController) {
          fxController.dispose()
          fxController = null
        }
        if (htmlAudio) {
          try {
            htmlAudio.pause()
            htmlAudio.src = ""
          } catch (_err) {
            // Ignore audio teardown errors.
          }
          htmlAudio = null
        }
        if (synthAudio) {
          synthAudio.close()
          synthAudio = null
        }
        if (videoEl.value) {
          videoEl.value.onloadeddata = videoEl.value.onerror = null
          try {
            videoEl.value.pause()
          } catch (_err) {
            // Ignore video pause errors.
          }
        }
        if (keyListenerBound && typeof window !== "undefined") {
          window.removeEventListener("keydown", onWindowKeydown, true)
          window.removeEventListener("pointermove", onWindowPointerMove)
          keyListenerBound = false
        }
      }

      function finishPlayback() {
        cleanupMediaAndTimers()
        playbackControl.playing.value = false
        activePayload.value = null
        currentTime = 0
        outroProgress = 0
        layers = []
        audioBlocked.value = false
      }

      function skipPlayback() {
        if (skipStart !== null) return
        if (rafId === null) {
          finishPlayback()
          return
        }
        skipStart = performance.now()
        skipOpacity = Number(overlayEl.value.style.opacity)
        overlayEl.value.style.pointerEvents = "none"
      }

      function onWindowKeydown(event) {
        if (!playbackControl.playing.value || !event) return
        if (event.key === "Escape") {
          event.preventDefault()
          skipPlayback()
        }
      }

      function onWindowPointerMove(event) {
        if (!playbackControl.playing.value || typeof window === "undefined") return
        const nx = (event.clientX / Math.max(1, window.innerWidth) - 0.5) * 2
        const ny = (event.clientY / Math.max(1, window.innerHeight) - 0.5) * 2
        targetParallaxX = clampNumber(nx, -1, 1, 0)
        targetParallaxY = clampNumber(ny, -1, 1, 0)
      }

      function computeEffectiveBursts(payload) {
        if (Array.isArray(payload.bursts) && payload.bursts.length > 0) {
          return payload.bursts
        }
        if (payload.mode === "single") {
          const dur = clampNumber(payload.duration, 2, 120, 11.5)
          const focal = normalizePointPair(payload.focal_point, 0.5, 0.45)
          return [
            {
              start_sec: dur * 0.58,
              end_sec: Math.min(dur * 0.82, dur - 0.6),
              from_point: focal,
              to_point: focal,
              scale: 1.35,
              intensity: 1.25,
              anamorphic: 1.15,
            },
          ]
        }
        return []
      }

      function startAudioTrack(payload) {
        if (audioMuted.value || htmlAudio || synthAudio) return
        const audioSpec = typeof payload.audio === "string" ? payload.audio.trim() : ""
        if (!audioSpec) return
        const vol = introPrefs.value.volume
        const dur = clampNumber(payload.duration, 2, 120, 11.5)
        const outroStart = clampNumber(payload.outro_start, 0.5, dur, Math.max(0.5, dur - 2.2))

        if (audioSpec === "synth:starlight") {
          synthAudio = createStarlightSynth(dur, outroStart, vol)
          if (synthAudio && synthAudio.isSuspended()) {
            audioBlocked.value = true
          }
          return
        }

        if (typeof Audio !== "function") return
        const url = buildIntroAssetUrl(apiBase.value, payload.id, audioSpec)
        if (!url) return
        const audio = new Audio(url)
        audio.preload = "auto"
        audio.volume = vol * (1 - outroProgress)
        if (currentTime > 0) audio.currentTime = currentTime
        htmlAudio = audio
        const playPromise = audio.play()
        if (playPromise && typeof playPromise.catch === "function") {
          playPromise.catch(() => {
            if (htmlAudio === audio) {
              audioBlocked.value = true
            }
          })
        }
      }

      function unlockOrToggleAudio() {
        if (!activePayload.value || skipStart !== null) return
        if (audioBlocked.value) {
          audioBlocked.value = false
          audioMuted.value = false
          if (synthAudio) {
            void synthAudio.unlock()
            synthAudio.updateGain(introPrefs.value.volume, false, 1 - outroProgress)
          }
          if (htmlAudio) {
            htmlAudio.muted = false
            htmlAudio.volume = introPrefs.value.volume * (1 - outroProgress)
            try {
              if (Number.isFinite(htmlAudio.duration) && currentTime < htmlAudio.duration) {
                htmlAudio.currentTime = currentTime
              }
            } catch (_err) {
              // Ignore seek errors before metadata ready.
            }
            const audio = htmlAudio
            void audio.play().catch(() => {
              if (htmlAudio === audio) audioBlocked.value = true
            })
          }
          if (videoEl.value) {
            videoEl.value.muted = false
            videoEl.value.volume = introPrefs.value.volume * (1 - outroProgress)
          }
          return
        }

        audioMuted.value = !audioMuted.value
        if (!audioMuted.value && rafId !== null) startAudioTrack(activePayload.value)
        const fade = 1 - outroProgress
        if (synthAudio) {
          synthAudio.updateGain(introPrefs.value.volume, audioMuted.value, fade)
        }
        if (htmlAudio) {
          htmlAudio.muted = audioMuted.value
          htmlAudio.volume = audioMuted.value ? 0 : introPrefs.value.volume * fade
        }
        if (videoEl.value) {
          videoEl.value.muted = audioMuted.value
          videoEl.value.volume = audioMuted.value ? 0 : introPrefs.value.volume * fade
        }
      }

      async function beginPlayback(payload) {
        if (!payload || typeof payload !== "object" || !payload.id) return
        cleanupMediaAndTimers()
        const id = generation
        const dur = clampNumber(payload.duration, 2, 120, 11.5)
        const outroStart = clampNumber(payload.outro_start, 0.5, dur, Math.max(0.5, dur - 2.2))
        layers = buildLayers(payload, apiBase.value, dur)
        const first = layers.reduce((best, layer) => {
          if (!layer.url) return best
          return !best || (layer.spec.in_sec || 0) < (best.spec.in_sec || 0) ? layer : best
        }, null)
        let firstReady = preloadImage(first?.url)
        const wallpaper = resolveWallpaper(props.ownerState, apiBase.value)
        if (wallpaper) void preloadImage(wallpaper.kind === "video" ? wallpaper.posterUrl : wallpaper.url)

        // Key the DOM by playback so replay cannot inherit a partially revealed layer.
        activePayload.value = { ...payload }
        currentTime = 0
        outroProgress = 0
        skipStart = null
        audioMuted.value = Boolean(introPrefs.value.muted)
        audioBlocked.value = false
        parallaxX = parallaxY = targetParallaxX = targetParallaxY = 0
        playbackControl.playing.value = true
        window.addEventListener("keydown", onWindowKeydown, true)
        window.addEventListener("pointermove", onWindowPointerMove)
        keyListenerBound = true

        await nextTick()
        if (id !== generation || !playbackControl.playing.value) return
        const overlay = overlayEl.value
        const nodes = overlay.querySelectorAll(".ks-intro-layer")
        layers.forEach((layer, idx) => { layer.el = nodes[idx] })
        const video = videoEl.value
        if (video && video.readyState < 2) {
          firstReady = new Promise((resolve) => {
            video.onloadeddata = video.onerror = resolve
          })
        }
        await Promise.race([
          firstReady,
          new Promise((resolve) => { readyTimer = setTimeout(resolve, 1200) }),
        ])
        if (id !== generation || !playbackControl.playing.value) return
        clearTimeout(readyTimer)
        if (video) video.onloadeddata = video.onerror = null

        if (canvasEl.value && payload.fx_preset !== "minimal-clean") {
          fxController = createFxCanvasController(canvasEl.value, {
            preset: payload.fx_preset,
            mode: "intro",
            externalClock: true,
            bursts: computeEffectiveBursts(payload),
            doc: typeof document !== "undefined" ? document : null,
            win: typeof window !== "undefined" ? window : null,
          })
          fxController.start()
        }

        if (video) {
          video.muted = audioMuted.value
          video.volume = audioMuted.value ? 0 : introPrefs.value.volume
          const vp = video.play()
          if (vp && typeof vp.catch === "function") {
            vp.catch(() => {
              if (id === generation && !video.muted) {
                video.muted = true
                audioBlocked.value = true
                void video.play().catch(() => {
                  // Keep the decoded frame visible if muted autoplay is also blocked.
                })
              }
            })
          }
        }

        startAudioTrack(payload)

        const start = performance.now()
        const tick = (stamp) => {
          if (id !== generation || !playbackControl.playing.value) return
          const elapsed = Math.max(0, (stamp - start) / 1000)
          currentTime = elapsed
          parallaxX += (targetParallaxX - parallaxX) * 0.08
          parallaxY += (targetParallaxY - parallaxY) * 0.08
          const breath = 1.02 + 0.045 * smoothstep(0, dur, elapsed)
          const tx = (-parallaxX * 14).toFixed(1)
          const ty = (-parallaxY * 10).toFixed(1)
          const transform = `translate3d(${tx}px, ${ty}px, 0) scale(${breath.toFixed(4)})`
          for (const layer of layers) paintLayer(layer, elapsed, transform)
          if (video) video.style.transform = transform
          paintSubtitle(subtitleEl.value, findActiveSubtitle(payload.subtitles, elapsed))

          const skip = skipStart === null ? 0 : smoothstep(skipStart, skipStart + 200, stamp)
          const fade = (1 - smootherstep(outroStart, dur, elapsed)) * (1 - skip)
          outroProgress = 1 - fade
          if (elapsed >= outroStart && overlay.style.pointerEvents !== "none") {
            overlay.style.pointerEvents = "none"
          }
          const alpha = skipStart === null
            ? smoothstep(0, 0.18, elapsed) * fade
            : Math.min(fade, skipOpacity * (1 - skip))
          if (overlay.style.opacity !== String(alpha)) overlay.style.opacity = String(alpha)
          if (fxController) {
            fxController.setTime(elapsed)
            fxController.setOutroFade(outroProgress)
            fxController.setParallax(parallaxX, parallaxY)
            fxController.draw(stamp)
          }
          if (fade < 1) {
            const volume = audioMuted.value ? 0 : introPrefs.value.volume * fade
            if (synthAudio) synthAudio.updateGain(introPrefs.value.volume, audioMuted.value, fade)
            if (htmlAudio && !audioBlocked.value) htmlAudio.volume = volume
            if (video && !audioBlocked.value) video.volume = volume
          }
          if (elapsed >= dur || skip >= 1) {
            finishPlayback()
            return
          }
          rafId = window.requestAnimationFrame(tick)
        }
        rafId = window.requestAnimationFrame(tick)
      }

      function onBackdropClick() {
        if (audioBlocked.value) {
          unlockOrToggleAudio()
          return
        }
        skipPlayback()
      }

      watch(
        () => props.ownerState,
        (nextState) => {
          if (hasAutoPlayedStartupInTab || !nextState) return
          const prefs = normalizeIntroPrefs(
            nextState.preferences ? nextState.preferences.intro : null,
          )
          const payload = nextState.active_intro_payload
          if (prefs.enabled && prefs.play_on_startup && payload && payload.id) {
            hasAutoPlayedStartupInTab = true
            void beginPlayback(payload)
          }
        },
        { immediate: true },
      )

      watch(
        () => playbackControl.replaySeq.value,
        (seq) => {
          if (seq <= 0) return
          const payload =
            playbackControl.requestedPayload.value ||
            (props.ownerState ? props.ownerState.active_intro_payload : null)
          if (payload) {
            void beginPlayback(payload)
          }
        },
      )

      watch(
        () => playbackControl.playing.value,
        (val) => {
          if (!val && activePayload.value) {
            finishPlayback()
          }
        },
      )

      onBeforeUnmount(() => {
        finishPlayback()
      })

      function renderLayers(payload) {
        if (payload.mode === "video") {
          const videoUrl = buildIntroAssetUrl(apiBase.value, payload.id, payload.video)
          return [
            h("video", {
              ref: videoEl,
              class: "ks-intro-video",
              src: videoUrl,
              playsinline: true,
              preload: "auto",
              muted: audioMuted.value,
              "data-testid": "ks-intro-video",
            }),
          ]
        }

        return layers.map((layer, idx) => h("div", {
          key: idx,
          class: layer.cls,
          style: { backgroundImage: layer.url ? `url("${escapeCssUrl(layer.url)}")` : "none" },
        }))
      }

      return () => {
        const payload = activePayload.value
        if (!playbackControl.playing.value || !payload) return null

        return h(Teleport, { to: "body" }, [
          h(
            "div",
            {
              id: "kohaku-skin-intro-overlay",
              key: generation,
              ref: overlayEl,
              class: "ks-intro-overlay",
              "data-testid": "ks-intro-overlay",
              onClick: onBackdropClick,
            },
            [
              h(
                "svg",
                {
                  class: "ks-intro-svg-defs",
                  width: "0",
                  height: "0",
                  "aria-hidden": "true",
                },
                [
                  h("defs", null, [
                    h("filter", { id: "ks-intro-edge-filter" }, [
                      h("feConvolveMatrix", {
                        order: "3",
                        kernelMatrix: "-1 -1 -1 -1 8 -1 -1 -1 -1",
                        preserveAlpha: "true",
                        result: "edges",
                      }),
                      h("feColorMatrix", {
                        in: "edges",
                        type: "matrix",
                        values:
                          "0.2 0.2 0.6 0 0  0.3 0.8 1.0 0 0  0.4 0.9 1.2 0 0  0 0 0 1 0",
                        result: "glowTint",
                      }),
                      h("feGaussianBlur", {
                        in: "glowTint",
                        stdDeviation: "1.1",
                        result: "softGlow",
                      }),
                      h("feMerge", null, [
                        h("feMergeNode", { in: "softGlow" }),
                        h("feMergeNode", { in: "glowTint" }),
                      ]),
                    ]),
                  ]),
                ],
              ),
              ...renderLayers(payload),
              h("canvas", {
                ref: canvasEl,
                class: "ks-intro-fx-canvas",
                "aria-hidden": "true",
                "data-testid": "ks-intro-fx-canvas",
              }),
              h("div", {
                ref: subtitleEl,
                class: "ks-intro-subtitles",
                "data-testid": "ks-intro-subtitles",
              }, [
                h("div", { class: "ks-intro-sub-primary" }),
                h("div", { class: "ks-intro-sub-secondary" }),
              ]),
              h(
                "div",
                {
                  class: "ks-intro-controls",
                  "data-testid": "ks-intro-controls",
                  onClick: (ev) => ev.stopPropagation(),
                },
                [
                  h(
                    "button",
                    {
                      type: "button",
                      class: ["ks-intro-ctrl-btn", audioBlocked.value ? "is-accent" : ""],
                      "data-testid": "ks-intro-mute",
                      onClick: unlockOrToggleAudio,
                    },
                    [
                      audioMuted.value || audioBlocked.value ? iconVolumeOff() : iconVolumeOn(),
                      h(
                        "span",
                        null,
                        audioBlocked.value
                          ? tr("skin.introClickToUnmute", {})
                          : audioMuted.value
                            ? tr("skin.introSoundOff", {})
                            : tr("skin.introSoundOn", {}),
                      ),
                    ],
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      class: "ks-intro-ctrl-btn",
                      "data-testid": "ks-intro-replay",
                      onClick: () => void beginPlayback(payload),
                    },
                    [iconReplay(), h("span", null, tr("skin.introBtnReplay", {}))],
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      class: "ks-intro-ctrl-btn",
                      "data-testid": "ks-intro-skip",
                      onClick: skipPlayback,
                    },
                    [h("span", null, tr("skin.introBtnSkip", {}))],
                  ),
                ],
              ),
            ],
          ),
        ])
      }
    },
  })
}
