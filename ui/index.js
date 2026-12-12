/**
 * KohakuTerrarium UI extension entry for kohaku-skin.
 * Boots the runtime stage + native Session Floating Dock integration,
 * Settings preferences section, and command palette toggle shortcut.
 */

import { defineAsyncComponent } from "vue"
import { defineExtension } from "@kohakuterrarium/ui-sdk"

import {
  createDockPanelControl,
  createDockSkinPanel,
  createStatusSkinItem,
} from "./src/DockSkinPanel.js"
import { createSkinEngine } from "./src/engine.js"
import { createIntroPlaybackControl } from "./src/IntroStage.js"

async function importUiModule(kt, relPath, relativeFallback) {
  let url = ""
  if (kt && typeof kt.assetUrl === "function") {
    try {
      url = kt.assetUrl(relPath)
    } catch (_noToken) {
      url = ""
    }
  }
  if (!url) {
    return relativeFallback()
  }
  try {
    return await import(/* @vite-ignore */ url)
  } catch (_first) {
    if (typeof kt.freshAssetUrl !== "function") {
      throw _first
    }
    const freshUrl = await kt.freshAssetUrl(relPath)
    return import(/* @vite-ignore */ freshUrl)
  }
}

export default defineExtension((kt) => {
  const engine = createSkinEngine(kt.package)
  const panelControl = createDockPanelControl()
  const introControl = createIntroPlaybackControl()

  const LazySettingsView = defineAsyncComponent(() =>
    importUiModule(kt, "src/SettingsView.js", () => import("./src/SettingsView.js")).then(
      (mod) => mod.createSettingsView(engine, introControl),
    ),
  )

  kt.onDispose(() => {
    introControl.stop()
    panelControl.dispose()
    engine.clearAll(typeof document !== "undefined" ? document : null)
  })

  kt.registerOverlay("stage", createDockSkinPanel(engine, panelControl, introControl), {})
  kt.registerStatusItem("quick-toggle", createStatusSkinItem(panelControl), {})
  kt.registerSettingsSection("preferences", LazySettingsView, {})
  kt.registerCommand("toggle-switcher", () => {
    panelControl.toggle()
  })
})
