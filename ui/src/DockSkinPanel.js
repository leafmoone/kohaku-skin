/**
 * Native Session Floating Dock integration ("v2-dock") and skin popover for kohaku-skin.
 * Injects a standalone icon-only button into [data-test="v2-dock"] > .kt-v2-float
 * outside Vue's v-if fragment anchors, and teleports a pure-text popover above the dock.
 */

import { Teleport, computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue"
import {
  notify,
  openTab,
  useExtension,
  useHost,
  useLocale,
  useOwner,
} from "@kohakuterrarium/ui-sdk"

import {
  applyDockHostPosition,
  computePopoverStyle,
  findDockPillBar,
  isElementVisible,
  removeInjectedDockButtons,
  shouldShowFallbackFab,
  syncDockButtons,
} from "./dockPosition.js"
import { bindOwnerToEngine } from "./engine.js"
import { createPackActions } from "./packActions.js"
import { resolveSkinName, syncSettingsHostLabels, translateSkinText } from "./i18n.js"
import { createIntroPlaybackControl, createIntroStageComponent } from "./IntroStage.js"
import {
  BACKGROUND_PRESETS,
  clampNumber,
  createMergedPatchScheduler,
  normalizeIntroPrefs,
} from "./utils.js"

const OWNS_ESC_SELECTOR =
  "input, textarea, select, [contenteditable='true'], [role='dialog'], .el-overlay, .el-popper"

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

  function toggleFromAnchor(anchorEl, event) {
    if (typeof onToggleHook === "function") {
      onToggleHook(anchorEl, event)
      return
    }
    open.value = !open.value
  }

  function toggle() {
    toggleFromAnchor(null, null)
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

      function onToggle(event) {
        panelControl.toggleFromAnchor(btnEl.value, event)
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
      const {
        runAction,
        skinFileInput,
        bgFileInput,
        triggerSkinImport,
        triggerBgUpload,
        onSkinFileChange,
        onBgFileChange,
      } = createPackActions(owner, busy, tr)
      const popoverEl = ref(null)
      const fallbackFabEl = ref(null)
      const showFallbackFab = ref(false)
      const alphaDraft = ref(0.76)
      const readabilityDraft = ref(0.55)
      const blurDraft = ref(14)
      const popoverStyle = ref(computePopoverStyle(docRef, winRef, null))

      let activeAnchorEl = null
      let returnFocusEl = null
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

      function toggleFromAnchor(anchorEl, event) {
        if (open.value) {
          open.value = false
          return
        }
        if (anchorEl) activeAnchorEl = anchorEl
        returnFocusEl = anchorEl || docRef?.activeElement
        refreshPopoverPosition()
        open.value = true
        // Keyboard activation produces a click with zero detail. Commands have no event.
        if (!event || event.detail === 0) {
          nextTick(() => {
            if (open.value) popoverEl.value?.querySelector("button:not(:disabled)")?.focus()
          })
        }
      }

      function toggleFromFallback(event) {
        toggleFromAnchor(fallbackFabEl.value, event)
      }

      panelControl.setToggleHook(toggleFromAnchor)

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
        if (!popoverEl.value?.contains(target) && target?.closest?.(OWNS_ESC_SELECTOR)) return
        ev.preventDefault()
        ev.stopPropagation()
        open.value = false
        if (returnFocusEl?.isConnected !== false) returnFocusEl?.focus?.()
        returnFocusEl = null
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

      async function setBgMode(mode) {
        try {
          await runAction("set_background", { mode })
        } catch (_handled) {
          // Error already surfaced via notify in runAction.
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
                  <label class="ks-dock-slider-label" for="ks-dock-slider-readability">
                    {{ tr("skin.floatReadabilityLabel", {}) }}
                  </label>
                  <input
                    class="ks-dock-slider-input"
                    type="range"
                    min="0.00"
                    max="1.00"
                    step="0.02"
                    :value="readabilityDraft"
                    id="ks-dock-slider-readability"
                    data-test="ks-dock-slider-readability"
                    @input="onReadabilityInput"
                    @pointerup="flushSliderCommit"
                    @change="flushSliderCommit"
                  />
                  <span class="ks-dock-slider-num">{{ Math.round(readabilityDraft * 100) }}%</span>
                </div>

                <div class="ks-dock-slider-row">
                  <label class="ks-dock-slider-label" for="ks-dock-slider-alpha">
                    {{ tr("skin.floatOpacityLabel", {}) }}
                  </label>
                  <input
                    class="ks-dock-slider-input"
                    type="range"
                    min="0.20"
                    max="1.00"
                    step="0.02"
                    :value="alphaDraft"
                    id="ks-dock-slider-alpha"
                    data-test="ks-dock-slider-alpha"
                    @input="onAlphaInput"
                    @pointerup="flushSliderCommit"
                    @change="flushSliderCommit"
                  />
                  <span class="ks-dock-slider-num">{{ Math.round(alphaDraft * 100) }}%</span>
                </div>

                <div class="ks-dock-slider-row">
                  <label class="ks-dock-slider-label" for="ks-dock-slider-blur">
                    {{ tr("skin.floatBlurLabel", {}) }}
                  </label>
                  <input
                    class="ks-dock-slider-input"
                    type="range"
                    min="0"
                    max="32"
                    step="1"
                    :value="blurDraft"
                    id="ks-dock-slider-blur"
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
