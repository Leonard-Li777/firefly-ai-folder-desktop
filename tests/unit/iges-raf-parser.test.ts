import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseIgesCurves } from '@/renderer/lib/iges-curve-parser'
import { extractRawEmbeddedJpegFromBuffer } from '@/renderer/lib/raw-jpeg-extractor'

const FIXTURE_ROOT = path.resolve(__dirname, '../../pro/tests/fixtures/PRIVATE/design')

describe('iges-curve-parser', () => {
  it('parses all 6 Type-126 NURBS curves from curve_geom_plate.igs', () => {
    const filePath = path.join(FIXTURE_ROOT, '3d-cad/curve_geom_plate.igs')
    if (!fs.existsSync(filePath)) return

    const text = fs.readFileSync(filePath, 'latin1')
    const result = parseIgesCurves(text)

    expect(result.polylines.length).toBe(6)
    expect(result.entityCounts[126]).toBe(6)
    expect(result.sourceSystem).toContain('Rhinoceros')
    expect(result.units).toBe('MM')
    expect(result.bounds).not.toBeNull()
    expect(result.bounds!.max.x - result.bounds!.min.x).toBeGreaterThan(20)
    expect(result.bounds!.max.y - result.bounds!.min.y).toBeGreaterThan(10)

    for (const pl of result.polylines) {
      expect(pl.entityType).toBe(126)
      expect(pl.points.length).toBeGreaterThanOrEqual(33)
      for (const p of pl.points) {
        expect(Number.isFinite(p.x)).toBe(true)
        expect(Number.isFinite(p.y)).toBe(true)
        expect(Number.isFinite(p.z)).toBe(true)
      }
    }
  })
})

describe('raw-jpeg-extractor', () => {
  it('extracts full embedded JPEG from fujifilm_s5500.raf without APP1 EXIF truncation', () => {
    const filePath = path.join(FIXTURE_ROOT, 'camera-raw/fujifilm_s5500.raf')
    if (!fs.existsSync(filePath)) return

    const bytes = new Uint8Array(fs.readFileSync(filePath))
    const extracted = extractRawEmbeddedJpegFromBuffer(bytes, 'raf')

    expect(extracted).not.toBeNull()
    expect(extracted!.mimeType).toBe('image/jpeg')
    expect(extracted!.bytes.byteLength).toBe(477460)
    expect(extracted!.bytes[0]).toBe(0xff)
    expect(extracted!.bytes[1]).toBe(0xd8)
    expect(extracted!.bytes[2]).toBe(0xff)
    expect(extracted!.width).toBeGreaterThan(640)
    expect(extracted!.height).toBeGreaterThan(480)
  })
})
