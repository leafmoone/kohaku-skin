import { ref } from "vue"
import { notify } from "@kohakuterrarium/ui-sdk"
import { detectSkinImportFormat, extractErrorMessage, readFileAsBase64 } from "./utils.js"

function pickFile(input) {
  if (!input) return
  input.value = ""
  input.click()
}

export function createPackActions(owner, busy, tr) {
  const skinFileInput = ref(null)
  const bgFileInput = ref(null)

  function reportError(err, fallback) {
    const message = extractErrorMessage(err, fallback)
    notify(tr("skin.toastActionFailed", { message }), "error")
  }

  async function runAction(actionName, payload) {
    busy.value = true
    try {
      return await owner.call(actionName, payload)
    } catch (err) {
      reportError(err, actionName)
      throw err
    } finally {
      busy.value = false
    }
  }

  async function upload(file, actionName, fields) {
    busy.value = true
    try {
      const { filename, base64 } = await readFileAsBase64(file)
      const result = await owner.call(actionName, { filename, content_base64: base64, ...fields })
      if (actionName === "install_custom_skin") {
        const name = result?.active_skin_payload?.name || filename
        notify(tr("skin.toastImported", { name }), "success")
      } else {
        notify(tr("skin.toastWallpaperUploaded", {}), "success")
      }
    } catch (err) {
      reportError(err, file.name)
    } finally {
      busy.value = false
    }
  }

  function onSkinFileChange(event) {
    const file = event.target.files?.[0]
    if (!file) return
    const format = detectSkinImportFormat(file.name)
    if (!format) {
      notify(tr("skin.toastUnsupportedSkinFile", {}), "warning")
      return
    }
    return upload(file, "install_custom_skin", { format, activate: true })
  }

  function onBgFileChange(event) {
    const file = event.target.files?.[0]
    if (file) return upload(file, "upload_wallpaper", {})
  }

  return {
    runAction,
    skinFileInput,
    bgFileInput,
    triggerSkinImport: () => pickFile(skinFileInput.value),
    triggerBgUpload: () => pickFile(bgFileInput.value),
    onSkinFileChange,
    onBgFileChange,
  }
}

export async function downloadZip(api, path, filename) {
  const { data } = await api.get(path, { responseType: "blob" })
  const link = document.createElement("a")
  const url = URL.createObjectURL(data)
  try {
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
  } finally {
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
