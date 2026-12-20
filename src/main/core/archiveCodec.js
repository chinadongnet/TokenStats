import zlib from 'node:zlib'

const GZIP_PREFIX = 'gz1:'

export function encodeArchiveJson(json) {
  const str = typeof json === 'string' ? json : JSON.stringify(json)
  if (!str) return str
  if (str.startsWith(GZIP_PREFIX)) return str
  return GZIP_PREFIX + zlib.gzipSync(Buffer.from(str, 'utf8'), { level: 6 }).toString('base64')
}

export function decodeArchiveJson(text) {
  if (typeof text !== 'string' || !text.startsWith(GZIP_PREFIX)) return text
  const raw = Buffer.from(text.slice(GZIP_PREFIX.length), 'base64')
  return zlib.gunzipSync(raw).toString('utf8')
}

export function isCompressedArchive(text) {
  return typeof text === 'string' && text.startsWith(GZIP_PREFIX)
}
