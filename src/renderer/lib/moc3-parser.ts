/**
 * Live2D Cubism 3/4/5 (.moc3) 纯前端二进制解析与 2D 网格提取器
 *
 * 无需外置 Cubism Core WASM 或外部纹理贴图，直接解析 MOC3 段表：
 * - 头部魔数、Cubism 版本与字节序
 * - Canvas 尺寸与原点
 * - Parts / Deformers / ArtMeshes / Parameters 统计与名称
 * - 全部 ArtMesh 默认关键帧顶点 (x, y)、三角形索引与绘制顺序 (drawOrder)
 */

export interface Moc3ArtMesh {
  id: string
  drawOrder: number
  opacity: number
  /** 扁平化的 [x0, y0, x1, y1, ...] 顶点坐标（Cubism 单位坐标系，Y 向上） */
  vertices: Float32Array
  /** 三角形顶点索引（每 3 个构成一个三角形） */
  indices: Uint16Array
}

export interface Moc3ParseResult {
  version: number
  versionLabel: string
  isBigEndian: boolean
  fileSize: number
  canvas: {
    pixelsPerUnit: number
    originX: number
    originY: number
    width: number
    height: number
  }
  counts: {
    parts: number
    deformers: number
    warpDeformers: number
    rotationDeformers: number
    artMeshes: number
    parameters: number
  }
  totalVertices: number
  totalTriangles: number
  parameterNames: string[]
  partNames: string[]
  meshes: Moc3ArtMesh[]
  bounds: {
    minX: number
    minY: number
    maxX: number
    maxY: number
  } | null
}

const VERSION_LABELS: Record<number, string> = {
  1: 'Cubism 3.0 (v1)',
  2: 'Cubism 3.3 (v2)',
  3: 'Cubism 4.0 (v3)',
  4: 'Cubism 4.2 (v4)',
  5: 'Cubism 5.0 (v5)'
}

function readFixedCString(bytes: Uint8Array, offset: number, maxLen = 64): string {
  if (offset < 0 || offset >= bytes.length) return ''
  const endLimit = Math.min(bytes.length, offset + maxLen)
  let end = offset
  while (end < endLimit && bytes[end] !== 0) end++
  let out = ''
  for (let i = offset; i < end; i++) {
    out += String.fromCharCode(bytes[i])
  }
  return out.trim()
}

export function parseMoc3Buffer(rawBytes: Uint8Array): Moc3ParseResult | null {
  if (rawBytes.byteLength < 64 + 80 * 4) return null
  if (
    rawBytes[0] !== 0x4d || // 'M'
    rawBytes[1] !== 0x4f || // 'O'
    rawBytes[2] !== 0x43 || // 'C'
    rawBytes[3] !== 0x33 // '3'
  ) {
    return null
  }

  const version = rawBytes[4]
  const isBigEndian = rawBytes[5] !== 0
  const le = !isBigEndian
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)

  const u32 = (off: number) => (off + 4 <= rawBytes.byteLength ? view.getUint32(off, le) : 0)
  const i32 = (off: number) => (off + 4 <= rawBytes.byteLength ? view.getInt32(off, le) : 0)
  const f32 = (off: number) => (off + 4 <= rawBytes.byteLength ? view.getFloat32(off, le) : 0)
  const u16 = (off: number) => (off + 2 <= rawBytes.byteLength ? view.getUint16(off, le) : 0)

  // 段偏移表从字节 64 开始，每项 4 字节
  const sec = (idx: number) => u32(64 + idx * 4)

  const countOff = sec(0)
  const canvasOff = sec(1)
  if (countOff < 64 || countOff + 24 > rawBytes.byteLength) return null
  if (canvasOff < 64 || canvasOff + 20 > rawBytes.byteLength) return null

  const counts = {
    parts: u32(countOff),
    deformers: u32(countOff + 4),
    warpDeformers: u32(countOff + 8),
    rotationDeformers: u32(countOff + 12),
    artMeshes: u32(countOff + 16),
    parameters: u32(countOff + 20)
  }

  const canvas = {
    pixelsPerUnit: f32(canvasOff) || 1,
    originX: f32(canvasOff + 4),
    originY: f32(canvasOff + 8),
    width: f32(canvasOff + 12),
    height: f32(canvasOff + 16)
  }

  // 读取 Part / Parameter 名称列表
  const partIdsOff = sec(3)
  const partNames: string[] = []
  if (partIdsOff > 0) {
    for (let i = 0; i < Math.min(counts.parts, 256); i++) {
      const name = readFixedCString(rawBytes, partIdsOff + i * 64, 64)
      if (name) partNames.push(name)
    }
  }

  const paramIdsOff = sec(50)
  const parameterNames: string[] = []
  if (paramIdsOff > 0) {
    for (let i = 0; i < Math.min(counts.parameters, 256); i++) {
      const name = readFixedCString(rawBytes, paramIdsOff + i * 64, 64)
      if (name) parameterNames.push(name)
    }
  }

  // 提取全部 ArtMesh 网格
  const artMeshIdsOff = sec(33)
  const kfBeginOff = sec(35)
  const vertexCountsOff = sec(43)
  const idxBeginOff = sec(45)
  const idxCountOff = sec(46)

  const amKfOpacitiesOff = sec(68)
  const amKfDrawOrdersOff = sec(69)
  const amKfPosBeginOff = sec(70)
  const keyformPositionsOff = sec(71)
  const positionIndicesOff = sec(79)

  const meshes: Moc3ArtMesh[] = []
  let totalVertices = 0
  let totalTriangles = 0
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  const safeMeshCount = Math.min(counts.artMeshes, 4096)
  const canExtractMeshes =
    kfBeginOff > 0 &&
    vertexCountsOff > 0 &&
    idxBeginOff > 0 &&
    idxCountOff > 0 &&
    amKfPosBeginOff > 0 &&
    keyformPositionsOff > 0 &&
    positionIndicesOff > 0

  if (canExtractMeshes) {
    for (let i = 0; i < safeMeshCount; i++) {
      const vCount = i32(vertexCountsOff + i * 4)
      const iBegin = i32(idxBeginOff + i * 4)
      const iCount = i32(idxCountOff + i * 4)
      const kfIdx = i32(kfBeginOff + i * 4)
      if (vCount <= 0 || vCount > 65535 || iCount < 3 || iBegin < 0 || kfIdx < 0) continue

      const posBegin = i32(amKfPosBeginOff + kfIdx * 4)
      const opacity = amKfOpacitiesOff > 0 ? f32(amKfOpacitiesOff + kfIdx * 4) : 1
      const drawOrder = amKfDrawOrdersOff > 0 ? f32(amKfDrawOrdersOff + kfIdx * 4) : i

      const posByteStart = keyformPositionsOff + posBegin * 4
      const posByteEnd = posByteStart + vCount * 2 * 4
      const idxByteStart = positionIndicesOff + iBegin * 2
      const idxByteEnd = idxByteStart + iCount * 2
      if (posBegin < 0 || posByteEnd > rawBytes.byteLength || idxByteEnd > rawBytes.byteLength) {
        continue
      }

      const vertices = new Float32Array(vCount * 2)
      let valid = true
      for (let v = 0; v < vCount; v++) {
        const x = f32(posByteStart + v * 8)
        const y = f32(posByteStart + v * 8 + 4)
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          valid = false
          break
        }
        vertices[v * 2] = x
        vertices[v * 2 + 1] = y
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
      }
      if (!valid) continue

      const triCount = Math.floor(iCount / 3)
      const indices = new Uint16Array(triCount * 3)
      for (let k = 0; k < triCount * 3; k++) {
        const idxVal = u16(idxByteStart + k * 2)
        indices[k] = idxVal < vCount ? idxVal : 0
      }

      const id =
        artMeshIdsOff > 0
          ? readFixedCString(rawBytes, artMeshIdsOff + i * 64, 64) || `ArtMesh_${i}`
          : `ArtMesh_${i}`

      meshes.push({
        id,
        drawOrder: Number.isFinite(drawOrder) ? drawOrder : i,
        opacity: Number.isFinite(opacity) ? opacity : 1,
        vertices,
        indices
      })
      totalVertices += vCount
      totalTriangles += triCount
    }
  }

  meshes.sort((a, b) => a.drawOrder - b.drawOrder)

  const bounds =
    Number.isFinite(minX) && Number.isFinite(maxX) && maxX > minX && maxY > minY
      ? { minX, minY, maxX, maxY }
      : null

  return {
    version,
    versionLabel: VERSION_LABELS[version] || `Cubism (v${version})`,
    isBigEndian,
    fileSize: rawBytes.byteLength,
    canvas,
    counts,
    totalVertices,
    totalTriangles,
    parameterNames,
    partNames,
    meshes,
    bounds
  }
}
