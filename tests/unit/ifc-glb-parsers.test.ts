import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { inspectGlbDraco } from '../../src/renderer/lib/glb-draco-detect'
import { parseIfcModel } from '../../src/renderer/lib/ifc-parser'

const FIXTURE_DIR = path.resolve(__dirname, '../../pro/tests/fixtures/PRIVATE/design/3d-cad')

describe('3D/CAD 扩展解析器 (duck.glb Draco & fzk_haus.ifc)', () => {
  it('能准确识别 duck.glb 的 KHR_draco_mesh_compression 扩展', () => {
    const glbPath = path.join(FIXTURE_DIR, 'duck.glb')
    const raw = fs.readFileSync(glbPath)
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)

    const info = inspectGlbDraco(ab, 'glb')
    expect(info.usesDraco).toBe(true)
    expect(info.extensionsRequired).toContain('KHR_draco_mesh_compression')
  })

  it('普通无 Draco 的 box_embedded.gltf 不误判为 Draco', () => {
    const gltfPath = path.join(FIXTURE_DIR, 'box_embedded.gltf')
    const raw = fs.readFileSync(gltfPath)
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)

    const info = inspectGlbDraco(ab, 'gltf')
    expect(info.usesDraco).toBe(false)
  })

  it('能从 fzk_haus.ifc 提取建筑构件与可渲染 3D 三角网格', () => {
    const ifcPath = path.join(FIXTURE_DIR, 'fzk_haus.ifc')
    const text = fs.readFileSync(ifcPath, 'utf-8')

    const t0 = performance.now()
    const result = parseIfcModel(text)
    const elapsedMs = performance.now() - t0

    expect(result.header.schema).toBe('IFC2X3')
    expect(result.storeyCount).toBe(2)
    expect(result.buildingElementCount).toBeGreaterThanOrEqual(100)
    expect(result.elementCounts.IFCWALLSTANDARDCASE).toBe(13)
    expect(result.elementCounts.IFCWINDOW).toBe(11)
    expect(result.elementCounts.IFCBEAM).toBe(51)
    expect(result.opaqueMesh.triangleCount).toBeGreaterThan(1000)
    expect(result.glassMesh.triangleCount).toBeGreaterThan(50)
    expect(result.bounds.radius).toBeGreaterThan(1)
    expect(Number.isFinite(result.bounds.radius)).toBe(true)
    // 4MB IFC 解析耗时应合理（< 5 秒）
    expect(elapsedMs).toBeLessThan(5000)
  })
})
