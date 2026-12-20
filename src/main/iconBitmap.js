import zlib from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([len, tag, data, crcBuf])
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function bars(x, y, size) {
  const s = size
  const heights = [0.32, 0.55, 0.42]
  const barW = s * 0.12
  const gap = s * 0.07
  const groupW = heights.length * barW + (heights.length - 1) * gap
  const startX = (s - groupW) / 2
  const baseY = s * 0.66
  for (let k = 0; k < heights.length; k++) {
    const bx = startX + k * (barW + gap)
    const bh = s * heights[k]
    if (x >= bx && x < bx + barW && y >= baseY - bh && y < baseY) return true
  }
  return false
}

// Render the TokenStats icon as non-premultiplied RGBA bytes (rounded square
// with three mini chart bars).
export function renderRGBA(size, color = [217, 119, 87]) {
  const buf = Buffer.alloc(size * size * 4)
  const [r, g, b] = color
  const radius = size * 0.28
  const cx = size / 2
  const cy = size / 2
  const half = size * 0.34

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4
      const dx = Math.abs(x + 0.5 - cx)
      const dy = Math.abs(y + 0.5 - cy)
      const qx = dx - (half - radius)
      const qy = dy - (half - radius)
      const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - radius
      const inside = Math.min(Math.max(qx, qy), 0)
      const d = outside + inside
      const alpha = clamp01(0.5 - d)

      let pr = r
      let pg = g
      let pb = b
      if (bars(x, y, size)) {
        pr = pg = pb = 245
      }
      buf[i] = pr
      buf[i + 1] = pg
      buf[i + 2] = pb
      buf[i + 3] = Math.round(255 * alpha)
    }
  }
  return buf
}

export function encodePng(size, color = [217, 119, 87]) {
  const rgba = renderRGBA(size, color)
  const stride = size * 4
  const raw = Buffer.alloc((stride + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0 // filter type None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type RGBA
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace
  const idat = zlib.deflateSync(raw, { level: 9 })
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

export function encodeIco(sizes = [16, 24, 32, 48, 64, 128, 256], color = [217, 119, 87]) {
  const images = sizes.map((size) => ({ size, png: encodePng(size, color) }))
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // icon type
  header.writeUInt16LE(images.length, 4)

  const dir = Buffer.alloc(16 * images.length)
  let offset = header.length + dir.length
  for (let i = 0; i < images.length; i++) {
    const { size, png } = images[i]
    const entry = i * 16
    dir[entry] = size >= 256 ? 0 : size
    dir[entry + 1] = size >= 256 ? 0 : size
    dir[entry + 2] = 0 // palette count
    dir[entry + 3] = 0 // reserved
    dir.writeUInt16LE(1, entry + 4) // color planes
    dir.writeUInt16LE(32, entry + 6) // bits per pixel
    dir.writeUInt32LE(png.length, entry + 8)
    dir.writeUInt32LE(offset, entry + 12)
    offset += png.length
  }
  return Buffer.concat([header, dir, ...images.map((im) => im.png)])
}
