import { nativeImage } from 'electron'
import { encodePng } from './iconBitmap.js'

const SCALE_FACTORS = [1, 1.25, 1.5, 1.75, 2, 2.5, 3]

// Build a multi-DPI tray icon at runtime with crisp PNG representations for
// each Windows scaling factor (100% through 300%).
export function makeTrayIcon({ color = [217, 119, 87] } = {}) {
  const img = nativeImage.createEmpty()
  for (const scaleFactor of SCALE_FACTORS) {
    const px = Math.round(16 * scaleFactor)
    img.addRepresentation({
      scaleFactor,
      buffer: encodePng(px, color),
    })
  }
  return img
}
