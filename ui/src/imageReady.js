// The engine and the intro can request the same poster during the same mount.
const pending = new Map()

export function preloadImage(url) {
  if (!url) return Promise.resolve(false)
  if (pending.has(url)) return pending.get(url)

  const ready = new Promise((resolve) => {
    const ImageCtor = typeof Image === "function" ? Image : window.Image
    const image = new ImageCtor()
    let decoding = typeof image.decode === "function"
    let loaded = false
    const finish = (ok) => {
      image.onload = image.onerror = null
      resolve(ok)
    }
    image.onload = () => {
      loaded = true
      if (!decoding) finish(true)
    }
    image.onerror = () => finish(false)
    image.src = url
    if (decoding) {
      // A load event can precede a rejected decode, notably for SVGs.
      const useLoadEvent = () => {
        decoding = false
        if (loaded || (image.complete && image.naturalWidth > 0)) finish(true)
      }
      try {
        image.decode().then(() => finish(true), useLoadEvent)
      } catch {
        useLoadEvent()
      }
    }
  }).finally(() => pending.delete(url))
  pending.set(url, ready)
  return ready
}
