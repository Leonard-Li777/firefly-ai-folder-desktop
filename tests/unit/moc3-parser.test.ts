import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseMoc3Buffer } from '@/renderer/lib/moc3-parser'
import { getPreviewRouteType } from '@/renderer/lib/preview-utils'

const FIXTURE_PATH = path.resolve(
  __dirname,
  '../../pro/tests/fixtures/PRIVATE/design/game-motion/Haru.moc3'
)

describe('moc3-parser', () => {
  it('routes moc3 to native preview', () => {
    expect(getPreviewRouteType('moc3')).toBe('native')
  })

  it('extracts ArtMeshes, triangles, canvas info and rig counts from Haru.moc3', () => {
    if (!fs.existsSync(FIXTURE_PATH)) return

    const bytes = new Uint8Array(fs.readFileSync(FIXTURE_PATH))
    const parsed = parseMoc3Buffer(bytes)

    expect(parsed).not.toBeNull()
    expect(parsed!.version).toBe(1)
    expect(parsed!.canvas.width).toBe(2400)
    expect(parsed!.canvas.height).toBe(4500)
    expect(parsed!.counts.parts).toBe(19)
    expect(parsed!.counts.deformers).toBe(97)
    expect(parsed!.counts.artMeshes).toBe(84)
    expect(parsed!.counts.parameters).toBe(42)

    expect(parsed!.meshes.length).toBe(84)
    expect(parsed!.totalTriangles).toBe(4696)
    expect(parsed!.totalVertices).toBeGreaterThan(2000)
    expect(parsed!.bounds).not.toBeNull()
    expect(parsed!.bounds!.maxX - parsed!.bounds!.minX).toBeGreaterThan(0.5)
    expect(parsed!.bounds!.maxY - parsed!.bounds!.minY).toBeGreaterThan(1.0)
    expect(parsed!.parameterNames).toContain('ParamAngleX')
    expect(parsed!.partNames).toContain('Part01Core')
  })
})
