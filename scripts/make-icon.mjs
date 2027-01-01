import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeIco, encodePng } from '../src/main/iconBitmap.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const buildDir = path.resolve(__dirname, '..', 'build')
const icoPath = path.join(buildDir, 'icon.ico')
const pngPath = path.join(buildDir, 'icon.png')
const sizes = [16, 24, 32, 48, 64, 128, 256]
const ico = encodeIco(sizes, [217, 119, 87])
const png = encodePng(512, [217, 119, 87])

fs.mkdirSync(buildDir, { recursive: true })
fs.writeFileSync(icoPath, ico)
fs.writeFileSync(pngPath, png)
console.log(`wrote ${icoPath} (${ico.length} bytes, sizes: ${sizes.join(', ')})`)
console.log(`wrote ${pngPath} (${png.length} bytes, 512x512)`)
