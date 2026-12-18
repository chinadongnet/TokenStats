import { decompress } from 'fzstd'

// Pure-JS zstd so Electron's Node 20 (no zlib.zstdDecompressSync) can read
// Codex rollout-*.jsonl.zst files.
export function zstdToString(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  return Buffer.from(decompress(bytes)).toString('utf8')
}
