import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  detectBlendCompression,
  parseBlendBuffer,
  parseUncompressedBlend
} from '../../src/renderer/lib/blend-parser'
import { getPreviewRouteType, NATIVE_EXTENSIONS } from '../../src/renderer/lib/preview-utils'

function buildSyntheticBlend(options?: {
  pointerSize?: 32 | 64
  endianness?: 'little' | 'big'
  version?: string
  thumbnail?: { width: number; height: number; bottomUpRgba: Uint8Array }
  blocks?: Array<{ code: string; payloadSize?: number }>
}): Uint8Array {
  const ptrBytes = options?.pointerSize === 32 ? 4 : 8
  const littleEndian = options?.endianness !== 'big'
  const ver = options?.version ?? '402'
  const blockHdrLen = 4 + 4 + ptrBytes + 4 + 4

  const parts: Uint8Array[] = []

  // 12-byte header
  const hdr = new Uint8Array(12)
  const hdrStr = `BLENDER${ptrBytes === 8 ? '-' : '_'}${littleEndian ? 'v' : 'V'}${ver}`
  for (let i = 0; i < 12; i++) hdr[i] = hdrStr.charCodeAt(i)
  parts.push(hdr)

  const pushBlock = (code: string, payload: Uint8Array) => {
    const bh = new Uint8Array(blockHdrLen)
    const view = new DataView(bh.buffer)
    for (let i = 0; i < Math.min(4, code.length); i++) {
      bh[i] = code.charCodeAt(i)
    }
    view.setUint32(4, payload.byteLength, littleEndian)
    parts.push(bh)
    if (payload.byteLength > 0) parts.push(payload)
  }

  if (options?.thumbnail) {
    const { width, height, bottomUpRgba } = options.thumbnail
    const payload = new Uint8Array(8 + bottomUpRgba.byteLength)
    const view = new DataView(payload.buffer)
    view.setUint32(0, width, littleEndian)
    view.setUint32(4, height, littleEndian)
    payload.set(bottomUpRgba, 8)
    pushBlock('TEST', payload)
  }

  for (const b of options?.blocks ?? []) {
    pushBlock(b.code, new Uint8Array(b.payloadSize ?? 0))
  }

  pushBlock('ENDB', new Uint8Array(0))

  const totalLen = parts.reduce((sum, p) => sum + p.byteLength, 0)
  const out = new Uint8Array(totalLen)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}

describe('blend-parser & routing', () => {
  it('routes .blend and .blend1 to native builtin_react preview', () => {
    expect(NATIVE_EXTENSIONS.has('blend')).toBe(true)
    expect(NATIVE_EXTENSIONS.has('blend1')).toBe(true)
    expect(getPreviewRouteType('blend')).toBe('native')
    expect(getPreviewRouteType('blend1')).toBe('native')
  })

  it('parses real gzip-compressed blender_default.blend fixture', async () => {
    const fixturePath = resolve(
      __dirname,
      '../../pro/tests/fixtures/PRIVATE/design/3d-cad/blender_default.blend'
    )
    const raw = new Uint8Array(readFileSync(fixturePath))
    expect(detectBlendCompression(raw)).toBe('gzip')

    const parsed = await parseBlendBuffer(raw)
    expect(parsed.compression).toBe('gzip')
    expect(parsed.version).toBe('2.52')
    expect(parsed.rawVersion).toBe('252')
    expect(parsed.pointerSize).toBe(64)
    expect(parsed.endianness).toBe('little')
    expect(parsed.compressedSize).toBe(raw.byteLength)
    expect(parsed.decompressedSize).toBeGreaterThan(300_000)
    expect(parsed.truncated).toBe(false)
    expect(parsed.blockCounts.SC).toBe(1)
    expect(parsed.blockCounts.OB).toBe(3)
    expect(parsed.blockCounts.ME).toBe(1)
    expect(parsed.blockCounts.MA).toBe(1)
    expect(parsed.blockCounts.CA).toBe(1)
    expect(parsed.blockCounts.LA).toBe(1)
    expect(parsed.blockCounts.WO).toBe(1)
    expect(parsed.thumbnail).toBeNull()

    // 验证 SDNA 3D 网格提取：blender_default.blend 默认包含 1 个 8 顶点 12 三角面的标准 Cube
    expect(parsed.scene3d).not.toBeNull()
    expect(parsed.scene3d!.meshCount).toBe(1)
    expect(parsed.scene3d!.meshNames).toContain('Cube')
    expect(parsed.scene3d!.vertexCount).toBe(8)
    expect(parsed.scene3d!.triangleCount).toBe(12)
    expect(parsed.scene3d!.positions.length).toBe(12 * 9)
    expect(parsed.scene3d!.normals.length).toBe(12 * 9)
    expect(parsed.scene3d!.bounds.min[0]).toBeCloseTo(-1, 3)
    expect(parsed.scene3d!.bounds.max[0]).toBeCloseTo(1, 3)
    expect(parsed.scene3d!.bounds.min[1]).toBeCloseTo(-1, 3)
    expect(parsed.scene3d!.bounds.max[1]).toBeCloseTo(1, 3)
    expect(parsed.scene3d!.bounds.min[2]).toBeCloseTo(-1, 3)
    expect(parsed.scene3d!.bounds.max[2]).toBeCloseTo(1, 3)
  })

  it('extracts and vertically flips TEST RGBA thumbnail (64-bit little-endian & gzip)', async () => {
    // 2x2 bottom-up: bottom row (y=0 in file) is RED, top row (y=1 in file) is BLUE
    const bottomUp = new Uint8Array([
      255,
      0,
      0,
      255,
      255,
      0,
      0,
      255, // bottom row
      0,
      0,
      255,
      255,
      0,
      0,
      255,
      255 // top row
    ])
    const raw = buildSyntheticBlend({
      pointerSize: 64,
      endianness: 'little',
      version: '402',
      thumbnail: { width: 2, height: 2, bottomUpRgba: bottomUp },
      blocks: [
        { code: 'SC', payloadSize: 16 },
        { code: 'OB', payloadSize: 8 },
        { code: 'OB', payloadSize: 8 },
        { code: 'ME', payloadSize: 32 }
      ]
    })

    const gzipped = new Uint8Array(gzipSync(raw))
    const parsed = await parseBlendBuffer(gzipped)
    expect(parsed.compression).toBe('gzip')
    expect(parsed.version).toBe('4.02')
    expect(parsed.blockCounts.SC).toBe(1)
    expect(parsed.blockCounts.OB).toBe(2)
    expect(parsed.blockCounts.ME).toBe(1)
    expect(parsed.thumbnail).not.toBeNull()
    expect(parsed.thumbnail?.width).toBe(2)
    expect(parsed.thumbnail?.height).toBe(2)
    // After vertical flip, top row (y=0) must be BLUE and bottom row (y=1) must be RED
    expect(Array.from(parsed.thumbnail!.rgba.slice(0, 4))).toEqual([0, 0, 255, 255])
    expect(Array.from(parsed.thumbnail!.rgba.slice(8, 12))).toEqual([255, 0, 0, 255])
  })

  it('supports 32-bit big-endian uncompressed .blend files', () => {
    const raw = buildSyntheticBlend({
      pointerSize: 32,
      endianness: 'big',
      version: '249',
      blocks: [{ code: 'SC' }, { code: 'CA' }]
    })
    const parsed = parseUncompressedBlend(raw, {
      compression: 'none',
      compressedSize: raw.byteLength,
      truncated: false
    })
    expect(parsed.pointerSize).toBe(32)
    expect(parsed.endianness).toBe('big')
    expect(parsed.version).toBe('2.49')
    expect(parsed.blockCounts.SC).toBe(1)
    expect(parsed.blockCounts.CA).toBe(1)
  })

  it('rejects non-blend binary payloads cleanly', async () => {
    await expect(parseBlendBuffer(new Uint8Array([0x00, 0x01, 0x02, 0x03]))).rejects.toThrow(
      /Unrecognized/
    )
  })

  it('FilePreview renders BlendPreviewSection before UNKNOWN text-detection spinner', () => {
    const filePreviewPath = resolve(
      __dirname,
      '../../src/renderer/components/file-explorer/FilePreview.tsx'
    )
    const source = readFileSync(filePreviewPath, 'utf-8')
    const blendReturnIdx = source.indexOf('if (isBlendFile)')
    const unknownSpinnerIdx = source.indexOf(
      'if (category === FileCategory.UNKNOWN && isTextFile === null)'
    )
    expect(blendReturnIdx).toBeGreaterThan(-1)
    expect(unknownSpinnerIdx).toBeGreaterThan(-1)
    expect(blendReturnIdx).toBeLessThan(unknownSpinnerIdx)
  })
})
