/**
 * 纯前端 IFC2X3 / IFC4 BIM STEP (ISO-10303-21) 3D 几何解析器
 *
 * 零外部依赖、零 WASM、100% CSP 安全。
 * 支持：
 * - IFCLOCALPLACEMENT 级联 3D 局部坐标变换（IFCAXIS2PLACEMENT3D / IFCDIRECTION）
 * - IFCFACETEDBREP -> IFCCLOSEDSHELL -> IFCFACE -> IFCFACEOUTERBOUND -> IFCPOLYLOOP
 * - IFCSHELLBASEDSURFACEMODEL / IFCFACEBASEDSURFACEMODEL -> IFCOPENSHELL / IFCCONNECTEDFACESET
 * - IFCEXTRUDEDAREASOLID（IFCRECTANGLEPROFILEDEF / IFCARBITRARYCLOSEDPROFILEDEF / IFCCIRCLEPROFILEDEF）
 * - IFCBOOLEANCLIPPINGRESULT / IFCBOOLEANRESULT（提取基体实体）
 * - IFCMAPPEDITEM -> IFCREPRESENTATIONMAP + IFCCARTESIANTRANSFORMATIONOPERATOR3D
 * - 建筑构件语义配色（墙体/楼板/屋梁/门窗/家具/楼梯等）与透明玻璃分组
 */

export interface IfcHeaderInfo {
  schema: string
  fileName: string
  originatingSystem: string
  timestamp: string
}

export interface IfcMeshBuffer {
  /** 展平后的顶点坐标 [x0,y0,z0, ...]，已转为 Y-up 并居中 */
  positions: Float32Array
  /** 逐顶点线性 RGB 颜色 [r0,g0,b0, ...] */
  colors: Float32Array
  triangleCount: number
}

export interface IfcParseResult {
  header: IfcHeaderInfo
  entityCount: number
  buildingElementCount: number
  elementCounts: Record<string, number>
  storeyCount: number
  opaqueMesh: IfcMeshBuffer
  glassMesh: IfcMeshBuffer
  bounds: {
    min: [number, number, number]
    max: [number, number, number]
    radius: number
  }
}

interface RawEntity {
  type: string
  args: string
}

type Vec3 = [number, number, number]
type Vec2 = [number, number]
// 4x4 列主序变换矩阵
type Mat4 = Float64Array

const BUILDING_ELEMENT_TYPES = new Set([
  'IFCWALL',
  'IFCWALLSTANDARDCASE',
  'IFCWALLELEMENTEDCASE',
  'IFCSLAB',
  'IFCSLABSTANDARDCASE',
  'IFCROOF',
  'IFCBEAM',
  'IFCBEAMSTANDARDCASE',
  'IFCCOLUMN',
  'IFCCOLUMNSTANDARDCASE',
  'IFCDOOR',
  'IFCDOORSTANDARDCASE',
  'IFCWINDOW',
  'IFCWINDOWSTANDARDCASE',
  'IFCSTAIR',
  'IFCSTAIRFLIGHT',
  'IFCRAILING',
  'IFCRAMP',
  'IFCRAMPFLIGHT',
  'IFCFURNISHINGELEMENT',
  'IFCFURNITURE',
  'IFCBUILDINGELEMENTPROXY',
  'IFCMEMBER',
  'IFCPLATE',
  'IFCCOVERING',
  'IFCCURTAINWALL',
  'IFCFOOTING',
  'IFCPILE',
  'IFCFLOWTERMINAL',
  'IFCSANITARYTERMINAL',
  'IFCSITE'
])

const GLASS_ELEMENT_TYPES = new Set(['IFCWINDOW', 'IFCWINDOWSTANDARDCASE', 'IFCCURTAINWALL'])

const ELEMENT_PALETTE: Record<string, [number, number, number]> = {
  IFCWALL: [0.91, 0.89, 0.85],
  IFCWALLSTANDARDCASE: [0.91, 0.89, 0.85],
  IFCWALLELEMENTEDCASE: [0.91, 0.89, 0.85],
  IFCSLAB: [0.74, 0.76, 0.79],
  IFCSLABSTANDARDCASE: [0.74, 0.76, 0.79],
  IFCROOF: [0.72, 0.38, 0.28],
  IFCBEAM: [0.68, 0.48, 0.32],
  IFCBEAMSTANDARDCASE: [0.68, 0.48, 0.32],
  IFCCOLUMN: [0.78, 0.79, 0.81],
  IFCCOLUMNSTANDARDCASE: [0.78, 0.79, 0.81],
  IFCDOOR: [0.62, 0.42, 0.26],
  IFCDOORSTANDARDCASE: [0.62, 0.42, 0.26],
  IFCWINDOW: [0.46, 0.74, 0.92],
  IFCWINDOWSTANDARDCASE: [0.46, 0.74, 0.92],
  IFCCURTAINWALL: [0.46, 0.74, 0.92],
  IFCSTAIR: [0.76, 0.72, 0.66],
  IFCSTAIRFLIGHT: [0.76, 0.72, 0.66],
  IFCRAILING: [0.42, 0.46, 0.52],
  IFCFURNISHINGELEMENT: [0.58, 0.66, 0.76],
  IFCFURNITURE: [0.58, 0.66, 0.76],
  IFCSITE: [0.52, 0.66, 0.48],
  DEFAULT: [0.8, 0.82, 0.85]
}

function createIdentityMat4(): Mat4 {
  const m = new Float64Array(16)
  m[0] = 1
  m[5] = 1
  m[10] = 1
  m[15] = 1
  return m
}

function multiplyMat4(a: Mat4, b: Mat4): Mat4 {
  const out = new Float64Array(16)
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]
    const b1 = b[col * 4 + 1]
    const b2 = b[col * 4 + 2]
    const b3 = b[col * 4 + 3]
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3
  }
  return out
}

function transformPoint(m: Mat4, p: Vec3): Vec3 {
  const x = p[0]
  const y = p[1]
  const z = p[2]
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14]
  ]
}

function normalize3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2])
  if (len < 1e-12) return [0, 0, 1]
  return [v[0] / len, v[1] / len, v[2] / len]
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

/** 切分 STEP 顶层参数列表（正确处理括号嵌套与单引号字符串） */
function splitStepArgs(raw: string): string[] {
  const args: string[] = []
  let depth = 0
  let inQuote = false
  let start = 0
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i)
    if (inQuote) {
      if (ch === 39) {
        if (i + 1 < raw.length && raw.charCodeAt(i + 1) === 39) {
          i++
        } else {
          inQuote = false
        }
      }
      continue
    }
    if (ch === 39) {
      inQuote = true
    } else if (ch === 40) {
      depth++
    } else if (ch === 41) {
      depth--
    } else if (ch === 44 && depth === 0) {
      args.push(raw.slice(start, i).trim())
      start = i + 1
    }
  }
  const tail = raw.slice(start).trim()
  if (tail.length > 0 || args.length > 0) {
    args.push(tail)
  }
  return args
}

function parseRefId(token: string | undefined): number | null {
  if (!token) return null
  const t = token.trim()
  if (t.length < 2 || t.charCodeAt(0) !== 35) return null
  const id = parseInt(t.slice(1), 10)
  return Number.isFinite(id) ? id : null
}

function parseRefList(token: string | undefined): number[] {
  if (!token) return []
  const ids: number[] = []
  const re = /#(\d+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(token)) !== null) {
    ids.push(parseInt(m[1], 10))
  }
  return ids
}

function parseNumberList(token: string | undefined): number[] {
  if (!token) return []
  const trimmed = token.trim()
  const inner = trimmed.startsWith('(') && trimmed.endsWith(')') ? trimmed.slice(1, -1) : trimmed
  const parts = inner.split(',')
  const nums: number[] = []
  for (const part of parts) {
    const n = parseFloat(part.trim())
    if (Number.isFinite(n)) nums.push(n)
  }
  return nums
}

function parseStepHeader(text: string): IfcHeaderInfo {
  const headerEnd = text.indexOf('ENDSEC;')
  const headerBlock = headerEnd > 0 ? text.slice(0, headerEnd) : text.slice(0, 4096)

  const schemaMatch = headerBlock.match(/FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i)
  const fileNameMatch = headerBlock.match(
    /FILE_NAME\s*\(\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*\([^)]*\)\s*,\s*\([^)]*\)\s*,\s*'([^']*)'\s*,\s*'([^']*)'/i
  )

  return {
    schema: schemaMatch?.[1] || 'IFC',
    fileName: fileNameMatch?.[1] || '',
    timestamp: fileNameMatch?.[2] || '',
    originatingSystem: fileNameMatch?.[4] || fileNameMatch?.[3] || ''
  }
}

/**
 * 构建 3D 局部坐标系矩阵（位置 + Z 轴 + X 参考方向）
 */
function buildAxis2Placement3DMatrix(origin: Vec3, axisZ: Vec3 | null, refDirX: Vec3 | null): Mat4 {
  const z = axisZ ? normalize3(axisZ) : ([0, 0, 1] as Vec3)
  let x: Vec3
  if (refDirX) {
    const d = dot3(refDirX, z)
    const proj: Vec3 = [refDirX[0] - d * z[0], refDirX[1] - d * z[1], refDirX[2] - d * z[2]]
    const len = Math.hypot(proj[0], proj[1], proj[2])
    if (len > 1e-8) {
      x = [proj[0] / len, proj[1] / len, proj[2] / len]
    } else {
      x = Math.abs(z[0]) < 0.9 ? normalize3(cross3([1, 0, 0], z)) : normalize3(cross3([0, 1, 0], z))
    }
  } else {
    x = Math.abs(z[2]) > 0.999 ? [1, 0, 0] : normalize3(cross3([0, 0, 1], z))
  }
  const y = normalize3(cross3(z, x))

  const m = new Float64Array(16)
  m[0] = x[0]
  m[1] = x[1]
  m[2] = x[2]
  m[3] = 0
  m[4] = y[0]
  m[5] = y[1]
  m[6] = y[2]
  m[7] = 0
  m[8] = z[0]
  m[9] = z[1]
  m[10] = z[2]
  m[11] = 0
  m[12] = origin[0]
  m[13] = origin[1]
  m[14] = origin[2]
  m[15] = 1
  return m
}

/**
 * 简单多边形耳切三角化（2D 投影），可正确处理凹多边形（如带门窗洞口或 L 形墙面）
 */
function triangulatePolygon2D(pts: Vec2[]): number[] {
  const n = pts.length
  if (n < 3) return []
  if (n === 3) return [0, 1, 2]

  // 计算有向面积以确定绕向
  let area2 = 0
  for (let i = 0; i < n; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % n]
    area2 += a[0] * b[1] - b[0] * a[1]
  }
  const sign = area2 >= 0 ? 1 : -1

  const indices: number[] = []
  for (let i = 0; i < n; i++) indices.push(i)

  const triangles: number[] = []
  let guard = n * n

  const pointInTri = (p: Vec2, a: Vec2, b: Vec2, c: Vec2): boolean => {
    const c1 = ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) * sign
    const c2 = ((c[0] - b[0]) * (p[1] - b[1]) - (c[1] - b[1]) * (p[0] - b[0])) * sign
    const c3 = ((a[0] - c[0]) * (p[1] - c[1]) - (a[1] - c[1]) * (p[0] - c[0])) * sign
    return c1 >= -1e-9 && c2 >= -1e-9 && c3 >= -1e-9
  }

  while (indices.length > 3 && guard-- > 0) {
    let earFound = false
    const len = indices.length
    for (let i = 0; i < len; i++) {
      const prevIdx = indices[(i + len - 1) % len]
      const currIdx = indices[i]
      const nextIdx = indices[(i + 1) % len]
      const a = pts[prevIdx]
      const b = pts[currIdx]
      const c = pts[nextIdx]
      const cross = ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) * sign
      if (cross <= 1e-10) continue

      let hasInside = false
      for (let j = 0; j < len; j++) {
        const testIdx = indices[j]
        if (testIdx === prevIdx || testIdx === currIdx || testIdx === nextIdx) continue
        if (pointInTri(pts[testIdx], a, b, c)) {
          hasInside = true
          break
        }
      }
      if (!hasInside) {
        triangles.push(prevIdx, currIdx, nextIdx)
        indices.splice(i, 1)
        earFound = true
        break
      }
    }
    if (!earFound) break
  }

  if (indices.length === 3) {
    triangles.push(indices[0], indices[1], indices[2])
  } else if (indices.length > 3) {
    // 退化兜底：扇形三角化
    for (let i = 1; i + 1 < indices.length; i++) {
      triangles.push(indices[0], indices[i], indices[i + 1])
    }
  }
  return triangles
}

/** 将 3D 共面多边形环投影到主平面并三角化 */
function triangulatePolygon3D(loop: Vec3[]): number[] {
  const n = loop.length
  if (n < 3) return []
  if (n === 3) return [0, 1, 2]
  if (n === 4) return [0, 1, 2, 0, 2, 3]

  // Newell 法线估算
  let nx = 0
  let ny = 0
  let nz = 0
  for (let i = 0; i < n; i++) {
    const a = loop[i]
    const b = loop[(i + 1) % n]
    nx += (a[1] - b[1]) * (a[2] + b[2])
    ny += (a[2] - b[2]) * (a[0] + b[0])
    nz += (a[0] - b[0]) * (a[1] + b[1])
  }
  const ax = Math.abs(nx)
  const ay = Math.abs(ny)
  const az = Math.abs(nz)

  const pts2d: Vec2[] = new Array(n)
  if (az >= ax && az >= ay) {
    for (let i = 0; i < n; i++) pts2d[i] = [loop[i][0], loop[i][1]]
  } else if (ax >= ay && ax >= az) {
    for (let i = 0; i < n; i++) pts2d[i] = [loop[i][1], loop[i][2]]
  } else {
    for (let i = 0; i < n; i++) pts2d[i] = [loop[i][0], loop[i][2]]
  }
  return triangulatePolygon2D(pts2d)
}

export function parseIfcModel(text: string): IfcParseResult {
  const header = parseStepHeader(text)
  const entities = new Map<number, RawEntity>()

  // 索引 DATA 段中的所有 STEP 实体（兼容跨行语句）
  const dataStart = text.indexOf('DATA;')
  const dataBlock = dataStart >= 0 ? text.slice(dataStart + 5) : text
  const stmtRe = /#(\d+)\s*=\s*([A-Z0-9_]+)\s*\(([\s\S]*?)\)\s*;/g
  let match: RegExpExecArray | null
  while ((match = stmtRe.exec(dataBlock)) !== null) {
    entities.set(parseInt(match[1], 10), {
      type: match[2].toUpperCase(),
      args: match[3]
    })
  }

  // 缓存解析结果，加速重复引用的点、方向和局部坐标系
  const pointCache = new Map<number, Vec3>()
  const dirCache = new Map<number, Vec3>()
  const placementCache = new Map<number, Mat4>()
  const axis3DCache = new Map<number, Mat4>()

  const getPoint3D = (id: number | null): Vec3 | null => {
    if (id == null) return null
    const cached = pointCache.get(id)
    if (cached) return cached
    const ent = entities.get(id)
    if (!ent || ent.type !== 'IFCCARTESIANPOINT') return null
    const nums = parseNumberList(ent.args)
    const pt: Vec3 = [nums[0] || 0, nums[1] || 0, nums[2] || 0]
    pointCache.set(id, pt)
    return pt
  }

  const getDirection = (id: number | null): Vec3 | null => {
    if (id == null) return null
    const cached = dirCache.get(id)
    if (cached) return cached
    const ent = entities.get(id)
    if (!ent || ent.type !== 'IFCDIRECTION') return null
    const nums = parseNumberList(ent.args)
    const dir: Vec3 = [nums[0] || 0, nums[1] || 0, nums[2] || 0]
    dirCache.set(id, dir)
    return dir
  }

  const getAxis2Placement3D = (id: number | null): Mat4 => {
    if (id == null) return createIdentityMat4()
    const cached = axis3DCache.get(id)
    if (cached) return cached
    const ent = entities.get(id)
    if (!ent) return createIdentityMat4()

    if (ent.type === 'IFCAXIS2PLACEMENT3D') {
      const args = splitStepArgs(ent.args)
      const loc = getPoint3D(parseRefId(args[0])) || ([0, 0, 0] as Vec3)
      const axis = getDirection(parseRefId(args[1]))
      const refDir = getDirection(parseRefId(args[2]))
      const m = buildAxis2Placement3DMatrix(loc, axis, refDir)
      axis3DCache.set(id, m)
      return m
    }

    if (ent.type === 'IFCAXIS2PLACEMENT2D') {
      const args = splitStepArgs(ent.args)
      const loc = getPoint3D(parseRefId(args[0])) || ([0, 0, 0] as Vec3)
      const refDir = getDirection(parseRefId(args[1]))
      const m = buildAxis2Placement3DMatrix(
        loc,
        [0, 0, 1],
        refDir ? [refDir[0], refDir[1], 0] : [1, 0, 0]
      )
      axis3DCache.set(id, m)
      return m
    }

    return createIdentityMat4()
  }

  const getLocalPlacement = (id: number | null, depth = 0): Mat4 => {
    if (id == null || depth > 24) return createIdentityMat4()
    const cached = placementCache.get(id)
    if (cached) return cached
    const ent = entities.get(id)
    if (!ent || ent.type !== 'IFCLOCALPLACEMENT') return createIdentityMat4()
    const args = splitStepArgs(ent.args)
    const parentId = parseRefId(args[0])
    const relPlacementId = parseRefId(args[1])
    const localMat = getAxis2Placement3D(relPlacementId)
    const worldMat =
      parentId != null ? multiplyMat4(getLocalPlacement(parentId, depth + 1), localMat) : localMat
    placementCache.set(id, worldMat)
    return worldMat
  }

  const getTransformOperator3D = (id: number | null): Mat4 => {
    if (id == null) return createIdentityMat4()
    const ent = entities.get(id)
    if (!ent || !ent.type.startsWith('IFCCARTESIANTRANSFORMATIONOPERATOR')) {
      return createIdentityMat4()
    }
    const args = splitStepArgs(ent.args)
    const axis1 = getDirection(parseRefId(args[0]))
    const axis2 = getDirection(parseRefId(args[1]))
    const origin = getPoint3D(parseRefId(args[2])) || ([0, 0, 0] as Vec3)
    const scale = parseFloat(args[3])
    const s = Number.isFinite(scale) && scale !== 0 ? scale : 1
    const axis3 = getDirection(parseRefId(args[4]))

    const x = axis1 ? normalize3(axis1) : ([1, 0, 0] as Vec3)
    const z = axis3 ? normalize3(axis3) : axis2 ? normalize3(cross3(x, axis2)) : ([0, 0, 1] as Vec3)
    const y = axis2 ? normalize3(axis2) : normalize3(cross3(z, x))

    const m = new Float64Array(16)
    m[0] = x[0] * s
    m[1] = x[1] * s
    m[2] = x[2] * s
    m[4] = y[0] * s
    m[5] = y[1] * s
    m[6] = y[2] * s
    m[8] = z[0] * s
    m[9] = z[1] * s
    m[10] = z[2] * s
    m[12] = origin[0]
    m[13] = origin[1]
    m[14] = origin[2]
    m[15] = 1
    return m
  }

  // 解析 2D 轮廓用于 IFCEXTRUDEDAREASOLID
  const getProfile2D = (profileId: number | null): Vec2[] => {
    if (profileId == null) return []
    const ent = entities.get(profileId)
    if (!ent) return []
    const args = splitStepArgs(ent.args)

    if (ent.type === 'IFCRECTANGLEPROFILEDEF' || ent.type === 'IFCRECTANGLEHOLLOWPROFILEDEF') {
      const posMat = getAxis2Placement3D(parseRefId(args[2]))
      const xDim = parseFloat(args[3])
      const yDim = parseFloat(args[4])
      if (!Number.isFinite(xDim) || !Number.isFinite(yDim) || xDim <= 0 || yDim <= 0) return []
      const hx = xDim * 0.5
      const hy = yDim * 0.5
      const corners: Vec3[] = [
        [-hx, -hy, 0],
        [hx, -hy, 0],
        [hx, hy, 0],
        [-hx, hy, 0]
      ]
      return corners.map(c => {
        const t = transformPoint(posMat, c)
        return [t[0], t[1]] as Vec2
      })
    }

    if (ent.type === 'IFCCIRCLEPROFILEDEF' || ent.type === 'IFCCIRCLEHOLLOWPROFILEDEF') {
      const posMat = getAxis2Placement3D(parseRefId(args[2]))
      const r = parseFloat(args[3])
      if (!Number.isFinite(r) || r <= 0) return []
      const segs = 16
      const pts: Vec2[] = []
      for (let i = 0; i < segs; i++) {
        const a = (i / segs) * Math.PI * 2
        const t = transformPoint(posMat, [Math.cos(a) * r, Math.sin(a) * r, 0])
        pts.push([t[0], t[1]])
      }
      return pts
    }

    if (
      ent.type === 'IFCARBITRARYCLOSEDPROFILEDEF' ||
      ent.type === 'IFCARBITRARYPROFILEDEFWITHVOIDS'
    ) {
      const curveId = parseRefId(args[2])
      if (curveId == null) return []
      const curve = entities.get(curveId)
      if (!curve) return []
      if (curve.type === 'IFCPOLYLINE') {
        const ptIds = parseRefList(curve.args)
        const pts: Vec2[] = []
        for (const pid of ptIds) {
          const p = getPoint3D(pid)
          if (p) pts.push([p[0], p[1]])
        }
        if (pts.length > 2) {
          const first = pts[0]
          const last = pts[pts.length - 1]
          if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-6) {
            pts.pop()
          }
        }
        return pts
      }
      if (curve.type === 'IFCINDEXEDPOLYCURVE') {
        const cArgs = splitStepArgs(curve.args)
        const ptListEnt = entities.get(parseRefId(cArgs[0]) ?? -1)
        if (ptListEnt && ptListEnt.type.startsWith('IFCCARTESIANPOINTLIST')) {
          const coordRe = /\(\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)/g
          const pts: Vec2[] = []
          let cm: RegExpExecArray | null
          while ((cm = coordRe.exec(ptListEnt.args)) !== null) {
            pts.push([parseFloat(cm[1]), parseFloat(cm[2])])
          }
          return pts
        }
      }
    }

    return []
  }

  // 构建颜色查找表：GeometryItem ID -> RGB（来自 IFCSTYLEDITEM）
  const itemColorMap = new Map<number, [number, number, number]>()
  const resolveColourFromStyle = (
    styleId: number | null,
    depth = 0
  ): [number, number, number] | null => {
    if (styleId == null || depth > 6) return null
    const ent = entities.get(styleId)
    if (!ent) return null
    if (ent.type === 'IFCCOLOURRGB') {
      const args = splitStepArgs(ent.args)
      const r = parseFloat(args[1])
      const g = parseFloat(args[2])
      const b = parseFloat(args[3])
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return [r, g, b]
      }
      return null
    }
    if (ent.type === 'IFCSURFACESTYLERENDERING' || ent.type === 'IFCSURFACESTYLESHADING') {
      const args = splitStepArgs(ent.args)
      return resolveColourFromStyle(parseRefId(args[0]), depth + 1)
    }
    if (ent.type === 'IFCSURFACESTYLE') {
      const args = splitStepArgs(ent.args)
      for (const ref of parseRefList(args[2])) {
        const c = resolveColourFromStyle(ref, depth + 1)
        if (c) return c
      }
      return null
    }
    if (ent.type === 'IFCPRESENTATIONSTYLEASSIGNMENT') {
      for (const ref of parseRefList(ent.args)) {
        const c = resolveColourFromStyle(ref, depth + 1)
        if (c) return c
      }
      return null
    }
    return null
  }

  for (const [, ent] of entities) {
    if (ent.type === 'IFCSTYLEDITEM') {
      const args = splitStepArgs(ent.args)
      const targetId = parseRefId(args[0])
      if (targetId == null) continue
      const styleRefs = parseRefList(args[1])
      for (const sRef of styleRefs) {
        const color = resolveColourFromStyle(sRef)
        if (color) {
          itemColorMap.set(targetId, color)
          break
        }
      }
    }
  }

  const opaquePos: number[] = []
  const opaqueCol: number[] = []
  const glassPos: number[] = []
  const glassCol: number[] = []

  const pushTri = (isGlass: boolean, a: Vec3, b: Vec3, c: Vec3, col: [number, number, number]) => {
    const pos = isGlass ? glassPos : opaquePos
    const cols = isGlass ? glassCol : opaqueCol
    // IFC 为 Z-up，转换为 Three.js Y-up: (x, z, -y)
    pos.push(a[0], a[2], -a[1], b[0], b[2], -b[1], c[0], c[2], -c[1])
    cols.push(col[0], col[1], col[2], col[0], col[1], col[2], col[0], col[1], col[2])
  }

  const emitFaceSet = (
    faceIds: number[],
    worldMat: Mat4,
    color: [number, number, number],
    isGlass: boolean
  ) => {
    for (const faceId of faceIds) {
      const faceEnt = entities.get(faceId)
      if (!faceEnt || faceEnt.type !== 'IFCFACE') continue
      const boundIds = parseRefList(faceEnt.args)
      for (const boundId of boundIds) {
        const boundEnt = entities.get(boundId)
        if (!boundEnt || boundEnt.type !== 'IFCFACEOUTERBOUND') continue
        const bArgs = splitStepArgs(boundEnt.args)
        const loopId = parseRefId(bArgs[0])
        if (loopId == null) continue
        const loopEnt = entities.get(loopId)
        if (!loopEnt || loopEnt.type !== 'IFCPOLYLOOP') continue
        const ptIds = parseRefList(loopEnt.args)
        if (ptIds.length < 3) continue

        const pts: Vec3[] = []
        for (const pid of ptIds) {
          const p = getPoint3D(pid)
          if (p) pts.push(transformPoint(worldMat, p))
        }
        if (pts.length < 3) continue
        const tris = triangulatePolygon3D(pts)
        for (let i = 0; i + 2 < tris.length; i += 3) {
          pushTri(isGlass, pts[tris[i]], pts[tris[i + 1]], pts[tris[i + 2]], color)
        }
      }
    }
  }

  const emitGeometryItem = (
    itemId: number | null,
    worldMat: Mat4,
    fallbackColor: [number, number, number],
    isGlass: boolean,
    depth = 0
  ) => {
    if (itemId == null || depth > 12) return
    const ent = entities.get(itemId)
    if (!ent) return
    const color = itemColorMap.get(itemId) || fallbackColor

    if (ent.type === 'IFCFACETEDBREP') {
      const shellId = parseRefId(splitStepArgs(ent.args)[0])
      const shellEnt = shellId != null ? entities.get(shellId) : undefined
      if (shellEnt && (shellEnt.type === 'IFCCLOSEDSHELL' || shellEnt.type === 'IFCOPENSHELL')) {
        emitFaceSet(parseRefList(shellEnt.args), worldMat, color, isGlass)
      }
      return
    }

    if (ent.type === 'IFCSHELLBASEDSURFACEMODEL' || ent.type === 'IFCFACEBASEDSURFACEMODEL') {
      const shellIds = parseRefList(ent.args)
      for (const sid of shellIds) {
        const shellEnt = entities.get(sid)
        if (
          shellEnt &&
          (shellEnt.type === 'IFCOPENSHELL' ||
            shellEnt.type === 'IFCCLOSEDSHELL' ||
            shellEnt.type === 'IFCCONNECTEDFACESET')
        ) {
          emitFaceSet(parseRefList(shellEnt.args), worldMat, color, isGlass)
        }
      }
      return
    }

    if (ent.type === 'IFCEXTRUDEDAREASOLID') {
      const args = splitStepArgs(ent.args)
      const profilePts = getProfile2D(parseRefId(args[0]))
      if (profilePts.length < 3) return
      const posMat = getAxis2Placement3D(parseRefId(args[1]))
      const dir = getDirection(parseRefId(args[2])) || ([0, 0, 1] as Vec3)
      const extrudeDepth = parseFloat(args[3])
      if (!Number.isFinite(extrudeDepth) || Math.abs(extrudeDepth) < 1e-8) return

      const fullMat = multiplyMat4(worldMat, posMat)
      const d = normalize3(dir)
      const dx = d[0] * extrudeDepth
      const dy = d[1] * extrudeDepth
      const dz = d[2] * extrudeDepth

      const bottom: Vec3[] = profilePts.map(p => transformPoint(fullMat, [p[0], p[1], 0]))
      const top: Vec3[] = profilePts.map(p => transformPoint(fullMat, [p[0] + dx, p[1] + dy, dz]))

      // 底面与顶面
      const capTris = triangulatePolygon2D(profilePts)
      for (let i = 0; i + 2 < capTris.length; i += 3) {
        const i0 = capTris[i]
        const i1 = capTris[i + 1]
        const i2 = capTris[i + 2]
        pushTri(isGlass, bottom[i0], bottom[i2], bottom[i1], color)
        pushTri(isGlass, top[i0], top[i1], top[i2], color)
      }

      // 侧面
      const n = profilePts.length
      for (let i = 0; i < n; i++) {
        const next = (i + 1) % n
        pushTri(isGlass, bottom[i], bottom[next], top[next], color)
        pushTri(isGlass, bottom[i], top[next], top[i], color)
      }
      return
    }

    if (ent.type === 'IFCBOOLEANCLIPPINGRESULT' || ent.type === 'IFCBOOLEANRESULT') {
      const args = splitStepArgs(ent.args)
      // 取第一操作数（主实体）
      emitGeometryItem(parseRefId(args[1]), worldMat, color, isGlass, depth + 1)
      return
    }

    if (ent.type === 'IFCMAPPEDITEM') {
      const args = splitStepArgs(ent.args)
      const mapId = parseRefId(args[0])
      const opId = parseRefId(args[1])
      if (mapId == null) return
      const mapEnt = entities.get(mapId)
      if (!mapEnt || mapEnt.type !== 'IFCREPRESENTATIONMAP') return
      const mArgs = splitStepArgs(mapEnt.args)
      const originMat = getAxis2Placement3D(parseRefId(mArgs[0]))
      const repId = parseRefId(mArgs[1])
      const opMat = getTransformOperator3D(opId)
      const nextMat = multiplyMat4(multiplyMat4(worldMat, opMat), originMat)
      if (repId != null) {
        emitShapeRepresentation(repId, nextMat, color, isGlass, depth + 1)
      }
    }
  }

  const emitShapeRepresentation = (
    repId: number,
    worldMat: Mat4,
    fallbackColor: [number, number, number],
    isGlass: boolean,
    depth = 0
  ) => {
    const repEnt = entities.get(repId)
    if (!repEnt || repEnt.type !== 'IFCSHAPEREPRESENTATION') return
    const args = splitStepArgs(repEnt.args)
    // 跳过 2D 轴线/标注/包围盒，只提取 3D 实体/表面表示
    const repIdentifier = (args[1] || '').replace(/'/g, '').trim().toLowerCase()
    const repType = (args[2] || '').replace(/'/g, '').trim().toLowerCase()
    if (
      repIdentifier === 'axis' ||
      repIdentifier === 'footprint' ||
      repIdentifier === 'box' ||
      repType === 'boundingbox' ||
      repType === 'curve2d' ||
      repType === 'geometriccurveset'
    ) {
      return
    }
    const items = parseRefList(args[3])
    for (const itemId of items) {
      emitGeometryItem(itemId, worldMat, fallbackColor, isGlass, depth + 1)
    }
  }

  const elementCounts: Record<string, number> = {}
  let buildingElementCount = 0
  let storeyCount = 0

  for (const [, ent] of entities) {
    if (ent.type === 'IFCBUILDINGSTOREY') {
      storeyCount++
      continue
    }
    if (!BUILDING_ELEMENT_TYPES.has(ent.type)) continue

    buildingElementCount++
    elementCounts[ent.type] = (elementCounts[ent.type] || 0) + 1

    const args = splitStepArgs(ent.args)
    // IfcProduct 属性顺序: GlobalId(0), OwnerHistory(1), Name(2), Description(3), ObjectType(4), ObjectPlacement(5), Representation(6)
    const placementId = parseRefId(args[5])
    const repDefId = parseRefId(args[6])
    if (repDefId == null) continue

    const repDefEnt = entities.get(repDefId)
    if (!repDefEnt || repDefEnt.type !== 'IFCPRODUCTDEFINITIONSHAPE') continue
    const rdArgs = splitStepArgs(repDefEnt.args)
    const shapeRepIds = parseRefList(rdArgs[2])
    if (shapeRepIds.length === 0) continue

    const worldMat = getLocalPlacement(placementId)
    const baseColor = ELEMENT_PALETTE[ent.type] || ELEMENT_PALETTE.DEFAULT
    const isGlass = GLASS_ELEMENT_TYPES.has(ent.type)

    for (const repId of shapeRepIds) {
      emitShapeRepresentation(repId, worldMat, baseColor, isGlass, 0)
    }
  }

  // 计算全局包围盒并将模型居中到原点、底部贴近 Y=0
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  const scanBounds = (arr: number[]) => {
    for (let i = 0; i + 2 < arr.length; i += 3) {
      const x = arr[i]
      const y = arr[i + 1]
      const z = arr[i + 2]
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (z < minZ) minZ = z
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
      if (z > maxZ) maxZ = z
    }
  }
  scanBounds(opaquePos)
  scanBounds(glassPos)

  if (!Number.isFinite(minX)) {
    minX = minY = minZ = 0
    maxX = maxY = maxZ = 0
  }

  const cx = (minX + maxX) * 0.5
  const cy = minY
  const cz = (minZ + maxZ) * 0.5

  const centerPositions = (arr: number[]): Float32Array => {
    const out = new Float32Array(arr.length)
    for (let i = 0; i + 2 < arr.length; i += 3) {
      out[i] = arr[i] - cx
      out[i + 1] = arr[i + 1] - cy
      out[i + 2] = arr[i + 2] - cz
    }
    return out
  }

  const spanX = maxX - minX
  const spanY = maxY - minY
  const spanZ = maxZ - minZ
  const radius = Math.max(Math.hypot(spanX, spanY, spanZ) * 0.5, 1)

  return {
    header,
    entityCount: entities.size,
    buildingElementCount,
    elementCounts,
    storeyCount,
    opaqueMesh: {
      positions: centerPositions(opaquePos),
      colors: new Float32Array(opaqueCol),
      triangleCount: Math.floor(opaquePos.length / 9)
    },
    glassMesh: {
      positions: centerPositions(glassPos),
      colors: new Float32Array(glassCol),
      triangleCount: Math.floor(glassPos.length / 9)
    },
    bounds: {
      min: [minX - cx, 0, minZ - cz],
      max: [maxX - cx, spanY, maxZ - cz],
      radius
    }
  }
}
