import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseIdmlBuffer } from '../../src/renderer/lib/idml-parser'
import { extractCdrThumbnailFromBuffer } from '../../src/renderer/lib/cdr-thumbnail-extractor'

describe('idml-parser & cdr-thumbnail-extractor', () => {
  it('parses real business_cards_template.idml fixture into vector page and styled story', async () => {
    const fixturePath = resolve(
      __dirname,
      '../../pro/tests/fixtures/PRIVATE/design/graphic-ui/business_cards_template.idml'
    )
    const raw = new Uint8Array(readFileSync(fixturePath))
    const doc = await parseIdmlBuffer(raw)

    expect(doc.creatorTool).toContain('Adobe InDesign')
    expect(doc.pages.length).toBe(1)
    expect(doc.pages[0].widthPt).toBeCloseTo(252, 1)
    expect(doc.pages[0].heightPt).toBeCloseTo(144, 1)
    expect(doc.pages[0].margins).toEqual({ top: 9, bottom: 9, left: 9, right: 9 })
    expect(doc.pages[0].textFrames.length).toBe(1)
    expect(doc.fonts).toContain('Helvetica Neue')
    expect(doc.plainTextPreview).toContain('Involution Studios')
    expect(doc.plainTextPreview).toContain('###first### ###last###')
    expect(doc.plainTextPreview).toContain('###email###')
  })

  it('extracts embedded BMP thumbnail from real sample_drawing.cdr fixture', async () => {
    const fixturePath = resolve(
      __dirname,
      '../../pro/tests/fixtures/PRIVATE/design/graphic-ui/sample_drawing.cdr'
    )
    const raw = new Uint8Array(readFileSync(fixturePath))
    const thumb = await extractCdrThumbnailFromBuffer(raw)

    expect(thumb).not.toBeNull()
    expect(thumb!.entryName).toBe('metadata/thumbnails/thumbnail.bmp')
    expect(thumb!.mimeType).toBe('image/bmp')
    // BMP header signature 'BM' (0x42 0x4D)
    expect(thumb!.bytes[0]).toBe(0x42)
    expect(thumb!.bytes[1]).toBe(0x4d)
    expect(thumb!.bytes.byteLength).toBe(196662)
  })
})
