import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseEpsBuffer } from '@/renderer/lib/eps-parser'
import { extractInddXmpMetadata } from '@/renderer/lib/indd-xmp-parser'
import { getPreviewRouteType } from '@/renderer/lib/preview-utils'

const FIXTURE_DIR = path.resolve(__dirname, '../../pro/tests/fixtures/PRIVATE/design/graphic-ui')

describe('eps-parser', () => {
  it('routes eps to native preview', () => {
    expect(getPreviewRouteType('eps')).toBe('native')
  })

  it('decodes Photoshop %ImageData ASCII85 raster from sample_vector.eps', () => {
    const filePath = path.join(FIXTURE_DIR, 'sample_vector.eps')
    if (!fs.existsSync(filePath)) return

    const bytes = new Uint8Array(fs.readFileSync(filePath))
    const result = parseEpsBuffer(bytes)

    expect(result.creator).toContain('Adobe Photoshop')
    expect(result.boundingBox).toEqual([0, 0, 250, 250])
    expect(result.colorMode).toBe('RGB')
    expect(result.raster).not.toBeNull()
    expect(result.raster!.width).toBe(500)
    expect(result.raster!.height).toBe(500)
    expect(result.raster!.rgba.length).toBe(500 * 500 * 4)

    // 该文件底图为白色画布，实际图形为 8 个 Photoshop 矢量蒙版图层（黑色填充）
    expect(result.vectorLayers.length).toBe(8)
    for (const layer of result.vectorLayers) {
      expect(layer.pathData.startsWith('M')).toBe(true)
      expect(layer.pathData.length).toBeGreaterThan(500)
      expect(layer.fillCss).toBe('rgb(0, 0, 0)')
    }
  })
})

describe('indd-xmp-parser', () => {
  it('extracts XMP metadata and CMYK swatches from sample_layout.indd', () => {
    const filePath = path.join(FIXTURE_DIR, 'sample_layout.indd')
    if (!fs.existsSync(filePath)) return

    const bytes = new Uint8Array(fs.readFileSync(filePath))
    const meta = extractInddXmpMetadata(bytes)

    expect(meta).not.toBeNull()
    expect(meta!.creatorTool).toBe('Adobe InDesign 15.0 (Macintosh)')
    expect(meta!.docChangeCount).toBe(60)
    expect(meta!.thumbnailDataUrl).toBeNull()
    expect(meta!.swatches.length).toBeGreaterThan(0)
    const names = meta!.swatches.map(s => s.name)
    expect(names).toContain('Black')
    expect(names).toContain('Paper')
  })
})
