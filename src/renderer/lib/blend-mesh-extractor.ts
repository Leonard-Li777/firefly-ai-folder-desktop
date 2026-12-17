/**
 * Blender (.blend) SDNA 自描述结构体解析与 3D 网格提取器
 *
 * 通过解析文件末尾的 DNA1 (SDNA) 元数据表，动态计算当前 Blender 版本的
 * Object / Mesh / MVert / MFace / MPoly / MLoop / CustomData 字段偏移，
 * 无需硬编码版本偏移即可跨 Blender 2.4x ~ 4.x 提取静态多边形网格与世界变换。
 */

export interface BlendRawBlock {
  code: string
  size: number
  oldAddr: bigint
  sdnaIndex: number
  count: number
  dataOffset: number
}

export interface BlendScene3D {
  /** 展开后的三角形顶点坐标（Y-up 右手坐标系，length = triangleCount * 9） */
  positions: Float32Array
  /** 对应的面法线（length = triangleCount * 9） */
  normals: Float32Array
  /** 线框边线段顶点（每条边 2 顶点 = 6 floats） */
  wireEdges: Float32Array
  /** 原始网格顶点数总计 */
  vertexCount: number
  /** 提取的三角形总数 */
  triangleCount: number
  /** 成功提取的 Mesh 物体数量 */
  meshCount: number
  /** 提取到的物体名称列表 */
  meshNames: string[]
  /** 是否因超过三角形上限而截断 */
  truncated: boolean
  /** 场景包围盒（Y-up 坐标系） */
  bounds: {
    min: [number, number, number]
    max: [number, number, number]
    center: [number, number, number]
    radius: number
  }
}

interface SdnaField {
  name: string
  rawName: string
  typeName: string
  offset: number
  size: number
  isPointer: boolean
  arrayLen: number
}

interface SdnaStruct {
  typeName: string
  size: number
  fields: Map<string, SdnaField>
}

interface SdnaSchema {
  structsByName: Map<string, SdnaStruct>
}

const MAX_TRIANGLES = 300_000
const MAX_VERTS_PER_MESH = 500_000
const MAX_FACES_PER_MESH = 500_000

function align4(n: number): number {
  return (n + 3) & ~3
}

function readCString(bytes: Uint8Array, start: number, end: number): { str: string; next: number } {
  let i = start
  let str = ''
  while (i < end && bytes[i] !== 0) {
    str += String.fromCharCode(bytes[i])
    i++
  }
  return { str, next: Math.min(i + 1, end) }
}

function parseFieldName(rawName: string): {
  baseName: string
  isPointer: boolean
  arrayLen: number
} {
  let s = rawName.trim()
  let isPointer = false

  // 函数指针如 (*func)()
  if (s.startsWith('(*')) {
    isPointer = true
    const parenEnd = s.indexOf(')')
    const inner = parenEnd > 2 ? s.slice(2, parenEnd) : s
    return { baseName: inner.replace(/^\*+/, ''), isPointer: true, arrayLen: 1 }
  }

  while (s.startsWith('*')) {
    isPointer = true
    s = s.slice(1)
  }

  let arrayLen = 1
  const bracketIdx = s.indexOf('[')
  if (bracketIdx >= 0) {
    const dims = s.slice(bracketIdx)
    s = s.slice(0, bracketIdx)
    const re = /\[(\d+)\]/g
    let match: RegExpExecArray | null
    while ((match = re.exec(dims)) !== null) {
      const dim = Number.parseInt(match[1], 10)
      if (Number.isFinite(dim) && dim > 0) {
        arrayLen *= dim
      }
    }
  }

  return { baseName: s, isPointer, arrayLen }
}

/**
 * 解析 DNA1 (SDNA) 块，构建结构体名 -> 字段偏移映射。
 */
function parseSdna(
  bytes: Uint8Array,
  dnaBlock: BlendRawBlock,
  ptrBytes: 4 | 8,
  littleEndian: boolean
): SdnaSchema | null {
  const start = dnaBlock.dataOffset
  const end = Math.min(bytes.length, start + dnaBlock.size)
  if (end - start < 16) return null

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = start

  const readTag = () => {
    if (pos + 4 > end) return ''
    const tag = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3])
    pos += 4
    return tag
  }

  if (readTag() !== 'SDNA') return null
  if (readTag() !== 'NAME') return null

  if (pos + 4 > end) return null
  const nameCount = view.getUint32(pos, littleEndian)
  pos += 4
  const names: string[] = []
  for (let i = 0; i < nameCount && pos < end; i++) {
    const res = readCString(bytes, pos, end)
    names.push(res.str)
    pos = res.next
  }
  pos = start + align4(pos - start)

  if (readTag() !== 'TYPE') return null
  if (pos + 4 > end) return null
  const typeCount = view.getUint32(pos, littleEndian)
  pos += 4
  const types: string[] = []
  for (let i = 0; i < typeCount && pos < end; i++) {
    const res = readCString(bytes, pos, end)
    types.push(res.str)
    pos = res.next
  }
  pos = start + align4(pos - start)

  if (readTag() !== 'TLEN') return null
  if (pos + typeCount * 2 > end) return null
  const typeLens: number[] = []
  for (let i = 0; i < typeCount; i++) {
    typeLens.push(view.getUint16(pos, littleEndian))
    pos += 2
  }
  pos = start + align4(pos - start)

  if (readTag() !== 'STRC') return null
  if (pos + 4 > end) return null
  const structCount = view.getUint32(pos, littleEndian)
  pos += 4

  const structsByName = new Map<string, SdnaStruct>()

  for (let i = 0; i < structCount && pos + 4 <= end; i++) {
    const structTypeIdx = view.getUint16(pos, littleEndian)
    const fieldCount = view.getUint16(pos + 2, littleEndian)
    pos += 4

    const structName = types[structTypeIdx] ?? ''
    const structSize = typeLens[structTypeIdx] ?? 0
    const fields = new Map<string, SdnaField>()
    let fieldOffset = 0

    for (let f = 0; f < fieldCount && pos + 4 <= end; f++) {
      const fTypeIdx = view.getUint16(pos, littleEndian)
      const fNameIdx = view.getUint16(pos + 2, littleEndian)
      pos += 4

      const fTypeName = types[fTypeIdx] ?? ''
      const fRawName = names[fNameIdx] ?? ''
      const { baseName, isPointer, arrayLen } = parseFieldName(fRawName)
      const elemSize = isPointer ? ptrBytes : (typeLens[fTypeIdx] ?? 0)
      const fieldSize = elemSize * arrayLen

      if (baseName) {
        fields.set(baseName, {
          name: baseName,
          rawName: fRawName,
          typeName: fTypeName,
          offset: fieldOffset,
          size: fieldSize,
          isPointer,
          arrayLen
        })
      }
      fieldOffset += fieldSize
    }

    if (structName) {
      structsByName.set(structName, { typeName: structName, size: structSize, fields })
    }
  }

  return { structsByName }
}

function readPointer(
  view: DataView,
  offset: number,
  ptrBytes: 4 | 8,
  littleEndian: boolean
): bigint {
  if (offset + ptrBytes > view.byteLength) return 0n
  if (ptrBytes === 8) {
    return view.getBigUint64(offset, littleEndian)
  }
  return BigInt(view.getUint32(offset, littleEndian))
}

function readIntField(
  view: DataView,
  baseOffset: number,
  struct: SdnaStruct,
  fieldName: string,
  littleEndian: boolean
): number | null {
  const f = struct.fields.get(fieldName)
  if (!f || f.isPointer) return null
  const off = baseOffset + f.offset
  if (off + f.size > view.byteLength) return null
  if (f.size === 4) return view.getInt32(off, littleEndian)
  if (f.size === 2) return view.getInt16(off, littleEndian)
  if (f.size === 1) return view.getInt8(off)
  return null
}

function readPtrField(
  view: DataView,
  baseOffset: number,
  struct: SdnaStruct,
  fieldName: string,
  ptrBytes: 4 | 8,
  littleEndian: boolean
): bigint {
  const f = struct.fields.get(fieldName)
  if (!f || !f.isPointer) return 0n
  return readPointer(view, baseOffset + f.offset, ptrBytes, littleEndian)
}

function readIdName(
  bytes: Uint8Array,
  baseOffset: number,
  struct: SdnaStruct,
  schema: SdnaSchema
): string {
  const idField = struct.fields.get('id')
  const idStruct = schema.structsByName.get('ID')
  if (!idField || !idStruct) return ''
  const nameField = idStruct.fields.get('name')
  if (!nameField) return ''
  const start = baseOffset + idField.offset + nameField.offset
  const end = Math.min(bytes.length, start + nameField.size)
  const raw = readCString(bytes, start, end).str
  // Blender ID names carry a 2-char prefix like "OBCube" or "MECube"
  return raw.length > 2 ? raw.slice(2) : raw
}

function readObmat(
  view: DataView,
  baseOffset: number,
  objStruct: SdnaStruct,
  littleEndian: boolean
): Float32Array {
  const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
  // Blender <= 3.x: obmat[4][4]; Blender 4.x+: object_to_world / obmat
  const f = objStruct.fields.get('obmat')
  if (!f || f.size < 64) return identity
  const off = baseOffset + f.offset
  if (off + 64 > view.byteLength) return identity
  const m = new Float32Array(16)
  let nonZero = false
  for (let i = 0; i < 16; i++) {
    const val = view.getFloat32(off + i * 4, littleEndian)
    m[i] = Number.isFinite(val) ? val : 0
    if (m[i] !== 0) nonZero = true
  }
  return nonZero ? m : identity
}

interface ExtractedMeshLocal {
  vertices: Float32Array // xyz in Blender Z-up
  triangles: Uint32Array // triples of vertex indices
}

function extractVerticesFromCustomData(
  bytes: Uint8Array,
  view: DataView,
  meshBlock: BlendRawBlock,
  meshStruct: SdnaStruct,
  schema: SdnaSchema,
  blocksByAddr: Map<bigint, BlendRawBlock>,
  totvert: number,
  ptrBytes: 4 | 8,
  littleEndian: boolean
): Float32Array | null {
  const vdataField = meshStruct.fields.get('vdata')
  const cdStruct = schema.structsByName.get('CustomData')
  const layerStruct = schema.structsByName.get('CustomDataLayer')
  if (!vdataField || !cdStruct || !layerStruct || layerStruct.size <= 0) return null

  const vdataBase = meshBlock.dataOffset + vdataField.offset
  const totlayer = readIntField(view, vdataBase, cdStruct, 'totlayer', littleEndian) ?? 0
  const layersPtr = readPtrField(view, vdataBase, cdStruct, 'layers', ptrBytes, littleEndian)
  if (totlayer <= 0 || layersPtr === 0n) return null

  const layersBlock = blocksByAddr.get(layersPtr)
  if (!layersBlock) return null

  const nameField = layerStruct.fields.get('name')
  for (let i = 0; i < Math.min(totlayer, 64); i++) {
    const layerOff = layersBlock.dataOffset + i * layerStruct.size
    if (layerOff + layerStruct.size > bytes.length) break
    const layerType = readIntField(view, layerOff, layerStruct, 'type', littleEndian)
    const layerName = nameField
      ? readCString(
          bytes,
          layerOff + nameField.offset,
          Math.min(bytes.length, layerOff + nameField.offset + nameField.size)
        ).str
      : ''
    // Blender 4.0+ position attribute: name === 'position' (CD_PROP_FLOAT3 = 48)
    if (layerName === 'position' || layerType === 48) {
      const dataPtr = readPtrField(view, layerOff, layerStruct, 'data', ptrBytes, littleEndian)
      const dataBlock = blocksByAddr.get(dataPtr)
      if (!dataBlock) continue
      const safeVerts = Math.min(totvert, Math.floor(dataBlock.size / 12), MAX_VERTS_PER_MESH)
      if (safeVerts <= 0) continue
      const out = new Float32Array(safeVerts * 3)
      for (let v = 0; v < safeVerts; v++) {
        const o = dataBlock.dataOffset + v * 12
        out[v * 3] = view.getFloat32(o, littleEndian)
        out[v * 3 + 1] = view.getFloat32(o + 4, littleEndian)
        out[v * 3 + 2] = view.getFloat32(o + 8, littleEndian)
      }
      return out
    }
  }
  return null
}

function extractCornerVertsFromCustomData(
  bytes: Uint8Array,
  view: DataView,
  meshBlock: BlendRawBlock,
  meshStruct: SdnaStruct,
  schema: SdnaSchema,
  blocksByAddr: Map<bigint, BlendRawBlock>,
  totloop: number,
  ptrBytes: 4 | 8,
  littleEndian: boolean
): Int32Array | null {
  const ldataField = meshStruct.fields.get('ldata')
  const cdStruct = schema.structsByName.get('CustomData')
  const layerStruct = schema.structsByName.get('CustomDataLayer')
  if (!ldataField || !cdStruct || !layerStruct || layerStruct.size <= 0) return null

  const ldataBase = meshBlock.dataOffset + ldataField.offset
  const totlayer = readIntField(view, ldataBase, cdStruct, 'totlayer', littleEndian) ?? 0
  const layersPtr = readPtrField(view, ldataBase, cdStruct, 'layers', ptrBytes, littleEndian)
  if (totlayer <= 0 || layersPtr === 0n) return null

  const layersBlock = blocksByAddr.get(layersPtr)
  if (!layersBlock) return null

  const nameField = layerStruct.fields.get('name')
  for (let i = 0; i < Math.min(totlayer, 64); i++) {
    const layerOff = layersBlock.dataOffset + i * layerStruct.size
    if (layerOff + layerStruct.size > bytes.length) break
    const layerName = nameField
      ? readCString(
          bytes,
          layerOff + nameField.offset,
          Math.min(bytes.length, layerOff + nameField.offset + nameField.size)
        ).str
      : ''
    if (layerName === '.corner_vert') {
      const dataPtr = readPtrField(view, layerOff, layerStruct, 'data', ptrBytes, littleEndian)
      const dataBlock = blocksByAddr.get(dataPtr)
      if (!dataBlock) continue
      const safeLoops = Math.min(totloop, Math.floor(dataBlock.size / 4))
      const out = new Int32Array(safeLoops)
      for (let l = 0; l < safeLoops; l++) {
        out[l] = view.getInt32(dataBlock.dataOffset + l * 4, littleEndian)
      }
      return out
    }
  }
  return null
}

function extractSingleMesh(
  bytes: Uint8Array,
  view: DataView,
  meshBlock: BlendRawBlock,
  schema: SdnaSchema,
  blocksByAddr: Map<bigint, BlendRawBlock>,
  ptrBytes: 4 | 8,
  littleEndian: boolean
): ExtractedMeshLocal | null {
  const meshStruct = schema.structsByName.get('Mesh')
  if (!meshStruct) return null

  const base = meshBlock.dataOffset
  const totvert =
    readIntField(view, base, meshStruct, 'totvert', littleEndian) ??
    readIntField(view, base, meshStruct, 'verts_num', littleEndian) ??
    0
  if (totvert <= 0) return null

  // 1. 提取顶点（优先 mvert，其次 Blender 4.0+ CustomData position）
  let vertices: Float32Array | null = null
  const mvertPtr = readPtrField(view, base, meshStruct, 'mvert', ptrBytes, littleEndian)
  const mvertStruct = schema.structsByName.get('MVert')
  if (mvertPtr !== 0n && mvertStruct && mvertStruct.size > 0) {
    const mvertBlock = blocksByAddr.get(mvertPtr)
    const coField = mvertStruct.fields.get('co')
    if (mvertBlock && coField) {
      const safeVerts = Math.min(
        totvert,
        Math.floor(mvertBlock.size / mvertStruct.size),
        MAX_VERTS_PER_MESH
      )
      if (safeVerts > 0) {
        vertices = new Float32Array(safeVerts * 3)
        for (let i = 0; i < safeVerts; i++) {
          const o = mvertBlock.dataOffset + i * mvertStruct.size + coField.offset
          vertices[i * 3] = view.getFloat32(o, littleEndian)
          vertices[i * 3 + 1] = view.getFloat32(o + 4, littleEndian)
          vertices[i * 3 + 2] = view.getFloat32(o + 8, littleEndian)
        }
      }
    }
  }

  if (!vertices) {
    vertices = extractVerticesFromCustomData(
      bytes,
      view,
      meshBlock,
      meshStruct,
      schema,
      blocksByAddr,
      totvert,
      ptrBytes,
      littleEndian
    )
  }
  if (!vertices) return null
  const vertCount = vertices.length / 3

  const triIndices: number[] = []
  const pushTri = (a: number, b: number, c: number) => {
    if (
      a >= 0 &&
      b >= 0 &&
      c >= 0 &&
      a < vertCount &&
      b < vertCount &&
      c < vertCount &&
      a !== b &&
      b !== c &&
      a !== c
    ) {
      triIndices.push(a, b, c)
    }
  }

  // 2A. Blender 2.63 - 3.x: MPoly + MLoop
  const totpoly =
    readIntField(view, base, meshStruct, 'totpoly', littleEndian) ??
    readIntField(view, base, meshStruct, 'faces_num', littleEndian) ??
    0
  const totloop =
    readIntField(view, base, meshStruct, 'totloop', littleEndian) ??
    readIntField(view, base, meshStruct, 'corners_num', littleEndian) ??
    0
  const mpolyPtr = readPtrField(view, base, meshStruct, 'mpoly', ptrBytes, littleEndian)
  const mloopPtr = readPtrField(view, base, meshStruct, 'mloop', ptrBytes, littleEndian)
  const mpolyStruct = schema.structsByName.get('MPoly')
  const mloopStruct = schema.structsByName.get('MLoop')

  if (
    totpoly > 0 &&
    totloop > 0 &&
    mpolyPtr !== 0n &&
    mloopPtr !== 0n &&
    mpolyStruct &&
    mloopStruct &&
    mpolyStruct.size > 0 &&
    mloopStruct.size > 0
  ) {
    const mpolyBlock = blocksByAddr.get(mpolyPtr)
    const mloopBlock = blocksByAddr.get(mloopPtr)
    if (mpolyBlock && mloopBlock) {
      const safeLoops = Math.min(totloop, Math.floor(mloopBlock.size / mloopStruct.size))
      const loopVerts = new Int32Array(safeLoops)
      for (let i = 0; i < safeLoops; i++) {
        loopVerts[i] =
          readIntField(
            view,
            mloopBlock.dataOffset + i * mloopStruct.size,
            mloopStruct,
            'v',
            littleEndian
          ) ?? -1
      }
      const safePolys = Math.min(
        totpoly,
        Math.floor(mpolyBlock.size / mpolyStruct.size),
        MAX_FACES_PER_MESH
      )
      for (let p = 0; p < safePolys; p++) {
        const pOff = mpolyBlock.dataOffset + p * mpolyStruct.size
        const loopStart = readIntField(view, pOff, mpolyStruct, 'loopstart', littleEndian) ?? 0
        const count = readIntField(view, pOff, mpolyStruct, 'totloop', littleEndian) ?? 0
        if (count >= 3 && loopStart >= 0 && loopStart + count <= safeLoops) {
          const v0 = loopVerts[loopStart]
          for (let k = 1; k < count - 1; k++) {
            pushTri(v0, loopVerts[loopStart + k], loopVerts[loopStart + k + 1])
          }
        }
      }
    }
  }

  // 2B. Blender 4.0+: face_offset_indices + CustomData .corner_vert
  if (triIndices.length === 0 && totpoly > 0 && totloop > 0) {
    const faceOffsetsPtr = readPtrField(
      view,
      base,
      meshStruct,
      'face_offset_indices',
      ptrBytes,
      littleEndian
    )
    const faceOffsetsBlock = faceOffsetsPtr !== 0n ? blocksByAddr.get(faceOffsetsPtr) : undefined
    const cornerVerts = extractCornerVertsFromCustomData(
      bytes,
      view,
      meshBlock,
      meshStruct,
      schema,
      blocksByAddr,
      totloop,
      ptrBytes,
      littleEndian
    )
    if (faceOffsetsBlock && cornerVerts && faceOffsetsBlock.size >= (totpoly + 1) * 4) {
      const safePolys = Math.min(totpoly, MAX_FACES_PER_MESH)
      for (let p = 0; p < safePolys; p++) {
        const startLoop = view.getInt32(faceOffsetsBlock.dataOffset + p * 4, littleEndian)
        const endLoop = view.getInt32(faceOffsetsBlock.dataOffset + (p + 1) * 4, littleEndian)
        const count = endLoop - startLoop
        if (count >= 3 && startLoop >= 0 && endLoop <= cornerVerts.length) {
          const v0 = cornerVerts[startLoop]
          for (let k = 1; k < count - 1; k++) {
            pushTri(v0, cornerVerts[startLoop + k], cornerVerts[startLoop + k + 1])
          }
        }
      }
    }
  }

  // 2C. Blender 2.4x - 2.62: MFace (v1, v2, v3, v4)
  if (triIndices.length === 0) {
    const totface = readIntField(view, base, meshStruct, 'totface', littleEndian) ?? 0
    const mfacePtr = readPtrField(view, base, meshStruct, 'mface', ptrBytes, littleEndian)
    const mfaceStruct = schema.structsByName.get('MFace')
    if (totface > 0 && mfacePtr !== 0n && mfaceStruct && mfaceStruct.size > 0) {
      const mfaceBlock = blocksByAddr.get(mfacePtr)
      if (mfaceBlock) {
        const safeFaces = Math.min(
          totface,
          Math.floor(mfaceBlock.size / mfaceStruct.size),
          MAX_FACES_PER_MESH
        )
        for (let f = 0; f < safeFaces; f++) {
          const fOff = mfaceBlock.dataOffset + f * mfaceStruct.size
          const v1 = readIntField(view, fOff, mfaceStruct, 'v1', littleEndian) ?? -1
          const v2 = readIntField(view, fOff, mfaceStruct, 'v2', littleEndian) ?? -1
          const v3 = readIntField(view, fOff, mfaceStruct, 'v3', littleEndian) ?? -1
          const v4 = readIntField(view, fOff, mfaceStruct, 'v4', littleEndian) ?? 0
          pushTri(v1, v2, v3)
          if (v4 !== 0) {
            pushTri(v1, v3, v4)
          }
        }
      }
    }
  }

  if (triIndices.length === 0) return null
  return { vertices, triangles: new Uint32Array(triIndices) }
}

/**
 * 从已收集的 .blend File Blocks 中提取可渲染的 3D 场景。
 */
export function extractBlendScene3D(
  bytes: Uint8Array,
  blocks: BlendRawBlock[],
  ptrBytes: 4 | 8,
  littleEndian: boolean
): BlendScene3D | null {
  const dnaBlock = blocks.find(b => b.code === 'DNA1')
  if (!dnaBlock) return null

  const schema = parseSdna(bytes, dnaBlock, ptrBytes, littleEndian)
  if (!schema) return null

  const blocksByAddr = new Map<bigint, BlendRawBlock>()
  const obBlocks: BlendRawBlock[] = []
  const meBlocks: BlendRawBlock[] = []

  for (const b of blocks) {
    if (b.oldAddr !== 0n) {
      blocksByAddr.set(b.oldAddr, b)
    }
    if (b.code === 'OB') obBlocks.push(b)
    else if (b.code === 'ME') meBlocks.push(b)
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const objStruct = schema.structsByName.get('Object')
  const meshStruct = schema.structsByName.get('Mesh')
  const meshCache = new Map<bigint, ExtractedMeshLocal | null>()

  const getMesh = (meshBlock: BlendRawBlock): ExtractedMeshLocal | null => {
    if (meshCache.has(meshBlock.oldAddr)) {
      return meshCache.get(meshBlock.oldAddr) ?? null
    }
    const parsed = extractSingleMesh(
      bytes,
      view,
      meshBlock,
      schema,
      blocksByAddr,
      ptrBytes,
      littleEndian
    )
    meshCache.set(meshBlock.oldAddr, parsed)
    return parsed
  }

  interface RenderInstance {
    name: string
    mesh: ExtractedMeshLocal
    obmat: Float32Array
  }

  const instances: RenderInstance[] = []

  // 优先按 OB (type === 1 OB_MESH) 提取带世界变换的实例
  if (objStruct) {
    for (const ob of obBlocks) {
      const obType = readIntField(view, ob.dataOffset, objStruct, 'type', littleEndian)
      if (obType !== 1) continue // OB_MESH = 1
      const dataPtr = readPtrField(view, ob.dataOffset, objStruct, 'data', ptrBytes, littleEndian)
      if (dataPtr === 0n) continue
      const meshBlock = blocksByAddr.get(dataPtr)
      if (!meshBlock || meshBlock.code !== 'ME') continue
      const mesh = getMesh(meshBlock)
      if (!mesh) continue
      const name = readIdName(bytes, ob.dataOffset, objStruct, schema) || 'Mesh'
      const obmat = readObmat(view, ob.dataOffset, objStruct, littleEndian)
      instances.push({ name, mesh, obmat })
    }
  }

  // 若未通过 OB 找到实例，则直接扫描 ME 块使用单位矩阵展示
  if (instances.length === 0 && meshStruct) {
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
    for (const me of meBlocks) {
      const mesh = getMesh(me)
      if (!mesh) continue
      const name = readIdName(bytes, me.dataOffset, meshStruct, schema) || 'Mesh'
      instances.push({ name, mesh, obmat: identity })
    }
  }

  if (instances.length === 0) return null

  let totalTriangles = 0
  let totalVerts = 0
  let truncated = false
  for (const inst of instances) {
    totalVerts += inst.mesh.vertices.length / 3
    const instTris = inst.mesh.triangles.length / 3
    if (totalTriangles + instTris > MAX_TRIANGLES) {
      totalTriangles = MAX_TRIANGLES
      truncated = true
      break
    }
    totalTriangles += instTris
  }

  if (totalTriangles === 0) return null

  const positions = new Float32Array(totalTriangles * 9)
  const normals = new Float32Array(totalTriangles * 9)
  const wireEdges = new Float32Array(totalTriangles * 18) // 3 edges * 2 verts * 3 floats

  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  let triWritten = 0
  const meshNames: string[] = []

  for (const inst of instances) {
    if (triWritten >= totalTriangles) break
    meshNames.push(inst.name)
    const { vertices, triangles } = inst.mesh
    const m = inst.obmat

    const transformVertex = (idx: number): [number, number, number] => {
      const vx = vertices[idx * 3]
      const vy = vertices[idx * 3 + 1]
      const vz = vertices[idx * 3 + 2]
      // Blender obmat 为列主序 4x4 矩阵
      const wx = m[0] * vx + m[4] * vy + m[8] * vz + m[12]
      const wy = m[1] * vx + m[5] * vy + m[9] * vz + m[13]
      const wz = m[2] * vx + m[6] * vy + m[10] * vz + m[14]
      // Z-up (Blender) -> Y-up (WebGL 右手系): (x, z, -y)
      return [wx, wz, -wy]
    }

    const instTriCount = triangles.length / 3
    for (let t = 0; t < instTriCount && triWritten < totalTriangles; t++) {
      const p0 = transformVertex(triangles[t * 3])
      const p1 = transformVertex(triangles[t * 3 + 1])
      const p2 = transformVertex(triangles[t * 3 + 2])

      // 更新包围盒
      for (const p of [p0, p1, p2]) {
        if (p[0] < minX) minX = p[0]
        if (p[1] < minY) minY = p[1]
        if (p[2] < minZ) minZ = p[2]
        if (p[0] > maxX) maxX = p[0]
        if (p[1] > maxY) maxY = p[1]
        if (p[2] > maxZ) maxZ = p[2]
      }

      // 写入顶点
      const po = triWritten * 9
      positions[po] = p0[0]
      positions[po + 1] = p0[1]
      positions[po + 2] = p0[2]
      positions[po + 3] = p1[0]
      positions[po + 4] = p1[1]
      positions[po + 5] = p1[2]
      positions[po + 6] = p2[0]
      positions[po + 7] = p2[1]
      positions[po + 8] = p2[2]

      // 计算面法线
      const ux = p1[0] - p0[0]
      const uy = p1[1] - p0[1]
      const uz = p1[2] - p0[2]
      const vx = p2[0] - p0[0]
      const vy = p2[1] - p0[1]
      const vz = p2[2] - p0[2]
      let nx = uy * vz - uz * vy
      let ny = uz * vx - ux * vz
      let nz = ux * vy - uy * vx
      const len = Math.hypot(nx, ny, nz)
      if (len > 1e-8) {
        nx /= len
        ny /= len
        nz /= len
      } else {
        nx = 0
        ny = 1
        nz = 0
      }
      normals[po] = nx
      normals[po + 1] = ny
      normals[po + 2] = nz
      normals[po + 3] = nx
      normals[po + 4] = ny
      normals[po + 5] = nz
      normals[po + 6] = nx
      normals[po + 7] = ny
      normals[po + 8] = nz

      // 写入线框边 (p0-p1, p1-p2, p2-p0)
      const eo = triWritten * 18
      wireEdges[eo] = p0[0]
      wireEdges[eo + 1] = p0[1]
      wireEdges[eo + 2] = p0[2]
      wireEdges[eo + 3] = p1[0]
      wireEdges[eo + 4] = p1[1]
      wireEdges[eo + 5] = p1[2]

      wireEdges[eo + 6] = p1[0]
      wireEdges[eo + 7] = p1[1]
      wireEdges[eo + 8] = p1[2]
      wireEdges[eo + 9] = p2[0]
      wireEdges[eo + 10] = p2[1]
      wireEdges[eo + 11] = p2[2]

      wireEdges[eo + 12] = p2[0]
      wireEdges[eo + 13] = p2[1]
      wireEdges[eo + 14] = p2[2]
      wireEdges[eo + 15] = p0[0]
      wireEdges[eo + 16] = p0[1]
      wireEdges[eo + 17] = p0[2]

      triWritten += 1
    }
  }

  const cx = (minX + maxX) * 0.5
  const cy = (minY + maxY) * 0.5
  const cz = (minZ + maxZ) * 0.5
  const radius = Math.max(0.01, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.5)

  return {
    positions,
    normals,
    wireEdges,
    vertexCount: totalVerts,
    triangleCount: triWritten,
    meshCount: meshNames.length,
    meshNames,
    truncated,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      center: [cx, cy, cz],
      radius
    }
  }
}
