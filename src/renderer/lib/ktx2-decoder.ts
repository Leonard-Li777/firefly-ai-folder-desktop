/**
 * Khronos KTX2 (.ktx2) GPU 纹理（含 Basis Universal UASTC / ETC1S）纯前端解码器
 *
 * 利用已随 Three.js 离线部署的 `public/file-viewer/wasm/basis/basis_transcoder.{js,wasm}`
 *（零 eval / 100% CSP 合规），将 Basis Universal 压缩的 KTX2（含多层纹理数组）转码为 RGBA32 位图。
 */

export interface Ktx2DecodedLayer {
  width: number
  height: number
  rgba: Uint8ClampedArray
  /** 浏览器环境下自动转换的 PNG DataURL，避免 Canvas ref 挂载时序问题 */
  dataUrl?: string
}

export interface Ktx2DecodeResult {
  width: number
  height: number
  layerCount: number
  levelCount: number
  vkFormat: number
  isUastc: boolean
  layers: Ktx2DecodedLayer[]
}

const KTX2_MAGIC = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]
// TranscoderTextureFormat.cTFRGBA32 = 13
const BASIS_FORMAT_RGBA32 = 13

let basisModulePromise: Promise<any> | null = null

function resolveBasisAssetBaseUrl(): string {
  if (typeof document === 'undefined') return '/file-viewer/wasm/basis/'
  return new URL('file-viewer/wasm/basis/', document.baseURI).href
}

function loadBasisTranscoder(): Promise<any> {
  if (basisModulePromise) return basisModulePromise
  basisModulePromise = (async () => {
    const win = window as unknown as Record<string, any>
    const baseUrl = resolveBasisAssetBaseUrl()

    if (typeof win.BASIS !== 'function') {
      await new Promise<void>((resolve, reject) => {
        const script = document.createElement('script')
        script.src = `${baseUrl}basis_transcoder.js`
        script.async = true
        script.onload = () => resolve()
        script.onerror = () => reject(new Error(`Failed to load ${baseUrl}basis_transcoder.js`))
        document.head.appendChild(script)
      })
    }

    if (typeof win.BASIS !== 'function') {
      throw new Error('BASIS transcoder factory unavailable')
    }

    // 显式预取 WASM 二进制并通过 wasmBinary 注入，规避 Emscripten 路径解析差异
    let wasmBinary: ArrayBuffer | undefined
    try {
      const resp = await fetch(`${baseUrl}basis_transcoder.wasm`)
      if (resp.ok) {
        wasmBinary = await resp.arrayBuffer()
      }
    } catch {
      // 回退由 locateFile 自行加载
    }

    const mod = await Promise.resolve(
      win.BASIS({
        ...(wasmBinary ? { wasmBinary } : {}),
        locateFile: (file: string) => `${baseUrl}${file}`
      })
    )
    mod.initializeBasis()
    return mod
  })().catch(err => {
    // 加载失败时清空缓存，允许后续重试
    basisModulePromise = null
    throw err
  })
  return basisModulePromise
}

function rgbaToPngDataUrl(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): string | undefined {
  if (typeof document === 'undefined') return undefined
  try {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined
    const imageData = new ImageData(new Uint8ClampedArray(rgba), width, height)
    ctx.putImageData(imageData, 0, 0)
    return canvas.toDataURL('image/png')
  } catch {
    return undefined
  }
}

export function parseKtx2Header(bytes: Uint8Array): {
  vkFormat: number
  width: number
  height: number
  layerCount: number
  levelCount: number
} | null {
  if (bytes.byteLength < 80) return null
  for (let i = 0; i < KTX2_MAGIC.length; i++) {
    if (bytes[i] !== KTX2_MAGIC[i]) return null
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    vkFormat: view.getUint32(12, true),
    width: view.getUint32(20, true),
    height: view.getUint32(24, true),
    layerCount: Math.max(1, view.getUint32(32, true)),
    levelCount: Math.max(1, view.getUint32(40, true))
  }
}

export async function decodeKtx2Buffer(rawBytes: Uint8Array): Promise<Ktx2DecodeResult | null> {
  const header = parseKtx2Header(rawBytes)
  if (!header) return null

  const basis = await loadBasisTranscoder()
  const ktx2File = new basis.KTX2File(rawBytes)
  try {
    if (!ktx2File.isValid()) return null
    const width = ktx2File.getWidth()
    const height = ktx2File.getHeight()
    const levelCount = Math.max(1, ktx2File.getLevels())
    const layerCount = Math.max(1, header.layerCount)
    const isUastc = Boolean(ktx2File.isUASTC?.())

    if (!ktx2File.startTranscoding()) return null

    const layers: Ktx2DecodedLayer[] = []
    const maxLayersToDecode = Math.min(layerCount, 16)
    for (let layerIdx = 0; layerIdx < maxLayersToDecode; layerIdx++) {
      const dstSize = ktx2File.getImageTranscodedSizeInBytes(0, layerIdx, 0, BASIS_FORMAT_RGBA32)
      if (!dstSize || dstSize <= 0) break
      const dst = new Uint8Array(dstSize)
      const ok = ktx2File.transcodeImage(dst, 0, layerIdx, 0, BASIS_FORMAT_RGBA32, 0, -1, -1)
      if (!ok) break
      const rgba = new Uint8ClampedArray(dst.buffer, dst.byteOffset, dst.byteLength)
      layers.push({
        width,
        height,
        rgba,
        dataUrl: rgbaToPngDataUrl(rgba, width, height)
      })
    }

    if (layers.length === 0) return null
    return {
      width,
      height,
      layerCount,
      levelCount,
      vkFormat: header.vkFormat,
      isUastc,
      layers
    }
  } finally {
    ktx2File.close()
    ktx2File.delete()
  }
}
