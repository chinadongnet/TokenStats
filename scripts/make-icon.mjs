import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeIco } from '../src/main/iconBitmap.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const outPath = path.resolve(__dirname, '..', 'build', 'icon.ico')
const sizes = [16, 24, 32, 48, 64, 128, 256]
const ico = encodeIco(sizes, [217, 119, 87])

fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, ico)
console.log(`wrote ${outPath} (${ico.length} bytes, sizes: ${sizes.join(', ')})`)
