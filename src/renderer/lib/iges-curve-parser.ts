/**
 * 轻量级纯前端 IGES (.igs / .iges) 曲线与线框几何解析器
 *
 * 用于补充 occt-import-js 仅三角化 B-Rep 实体面的局限：当 IGES 文件仅包含
 * 曲线/线框实体（无曲面/实体）时，解析以下核心几何实体并离散化为 3D 折线：
 * - Type 126: Rational B-Spline Curve (NURBS) —— 精确 Cox-de Boor 求值
 * - Type 110: Line
 * - Type 100: Circular Arc
 * - Type 106: Copious Data (2D/3D Polyline)
 * - Type 124: Transformation Matrix（支持 Directory Entry 第 7 字段变换引用）
 */

export interface IgesPoint3D {
  x: number
  y: number
  z: number
}

export interface IgesPolyline {
  entityType: number
  label: string
  points: IgesPoint3D[]
}

export interface IgesCurveParseResult {
  polylines: IgesPolyline[]
  entityCounts: Record<number, number>
  sourceSystem?: string
  units?: string
  bounds: {
    min: IgesPoint3D
    max: IgesPoint3D
  } | null
}

type Matrix3x4 = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number
]

function parseIgesNumber(token: string | undefined): number {
  if (!token) return NaN
  const cleaned = token.trim().replace(/[dD]/g, 'e')
  if (!cleaned) return NaN
  return Number(cleaned)
}

function applyTransform(p: IgesPoint3D, m: Matrix3x4 | undefined): IgesPoint3D {
  if (!m) return p
  return {
    x: m[0] * p.x + m[1] * p.y + m[2] * p.z + m[3],
    y: m[4] * p.x + m[5] * p.y + m[6] * p.z + m[7],
    z: m[8] * p.x + m[9] * p.y + m[10] * p.z + m[11]
  }
}

/**
 * 精确 Cox-de Boor 有理 B 样条（NURBS）求值
 */
function evaluateNurbsPoint(
  degree: number,
  knots: number[],
  weights: number[],
  ctrlPts: IgesPoint3D[],
  u: number
): IgesPoint3D {
  const n = ctrlPts.length - 1
  const p = Math.min(degree, n)

  // 找到满足 knots[span] <= u < knots[span+1] 的节点区间
  let span = p
  if (u >= knots[n + 1]) {
    span = n
  } else if (u <= knots[p]) {
    span = p
  } else {
    let low = p
    let high = n + 1
    let mid = (low + high) >> 1
    while (u < knots[mid] || u >= knots[mid + 1]) {
      if (u < knots[mid]) high = mid
      else low = mid
      mid = (low + high) >> 1
      if (high - low <= 1) {
        mid = low
        break
      }
    }
    span = mid
  }

  // 计算非零基函数 N[0..p]
  const N = new Float64Array(p + 1)
  const left = new Float64Array(p + 1)
  const right = new Float64Array(p + 1)
  N[0] = 1.0

  for (let j = 1; j <= p; j++) {
    left[j] = u - knots[span + 1 - j]
    right[j] = knots[span + j] - u
    let saved = 0.0
    for (let r = 0; r < j; r++) {
      const denom = right[r + 1] + left[j - r]
      const temp = denom === 0 ? 0 : N[r] / denom
      N[r] = saved + right[r + 1] * temp
      saved = left[j - r] * temp
    }
    N[j] = saved
  }

  let wx = 0
  let wy = 0
  let wz = 0
  let wSum = 0
  for (let i = 0; i <= p; i++) {
    const idx = span - p + i
    if (idx < 0 || idx > n) continue
    const bw = N[i] * (weights[idx] ?? 1)
    wx += bw * ctrlPts[idx].x
    wy += bw * ctrlPts[idx].y
    wz += bw * ctrlPts[idx].z
    wSum += bw
  }

  if (Math.abs(wSum) < 1e-12) {
    return ctrlPts[Math.min(Math.max(0, span), n)]
  }
  return { x: wx / wSum, y: wy / wSum, z: wz / wSum }
}

function parseHollerithStrings(globalText: string): string[] {
  const out: string[] = []
  const re = /(\d+)H/g
  let m: RegExpExecArray | null
  while ((m = re.exec(globalText)) !== null) {
    const len = Number(m[1])
    if (len > 0 && len < 256) {
      const start = m.index + m[0].length
      out.push(globalText.slice(start, start + len).trim())
      re.lastIndex = start + len
    }
  }
  return out
}

/**
 * 判断 IGES Directory Entry 统计中是否包含曲面/实体/裁剪面等 B-Rep 可三角化实体。
 * 若为 false，则该 IGES 为纯曲线/线框文件，occt-import-js 必然返回 0 网格。
 */
export function hasIgesSurfaceOrSolidEntities(entityCounts: Record<number, number>): boolean {
  for (const rawType of Object.keys(entityCounts)) {
    const count = entityCounts[Number(rawType)] ?? 0
    if (count <= 0) continue
    const t = Number(rawType)
    if (
      t === 108 ||
      t === 114 ||
      t === 118 ||
      t === 120 ||
      t === 122 ||
      t === 128 ||
      (t >= 140 && t <= 144) ||
      (t >= 150 && t <= 168) ||
      (t >= 180 && t <= 198)
    ) {
      return true
    }
  }
  return false
}

export function parseIgesCurves(text: string): IgesCurveParseResult {
  const lines = text.split(/\r?\n/)
  const globalParts: string[] = []
  const dirLines: Array<{ seq: number; raw: string }> = []
  const paramByDe = new Map<number, string[]>()

  for (const rawLine of lines) {
    if (rawLine.length < 73) continue
    const sec = rawLine[72]
    const body = rawLine.slice(0, 72)
    if (sec === 'G') {
      globalParts.push(body)
    } else if (sec === 'D') {
      const seq = parseInt(rawLine.slice(73).trim(), 10)
      if (Number.isFinite(seq)) {
        dirLines.push({ seq, raw: body })
      }
    } else if (sec === 'P') {
      const dePtr = parseInt(rawLine.slice(64, 72).trim(), 10)
      if (Number.isFinite(dePtr)) {
        const list = paramByDe.get(dePtr) || []
        list.push(rawLine.slice(0, 64))
        paramByDe.set(dePtr, list)
      }
    }
  }

  // 解析全局元信息（来源 CAD 软件与单位）
  const globalJoined = globalParts.join('')
  const hStrings = parseHollerithStrings(globalJoined)
  const sourceSystem = hStrings.find(
    s =>
      !/[/\\]/.test(s) &&
      /rhino|solidworks|catia|autocad|pro\/e|nx|fusion|creo|inventor|freecad|opencascade/i.test(s)
  )
  const units = hStrings.find(s => /^(MM|IN|M|CM|FT|UM)$/i.test(s))

  // Directory Entry 成对读取（每个实体占 2 行，奇数序列号为 DE 指针）
  interface DirEntry {
    deSeq: number
    entityType: number
    xformDe: number
    label: string
  }
  const entries: DirEntry[] = []
  const entityCounts: Record<number, number> = {}

  for (let i = 0; i + 1 < dirLines.length; i += 2) {
    const l1 = dirLines[i]
    const l2 = dirLines[i + 1]
    const entityType = parseInt(l1.raw.slice(0, 8).trim(), 10)
    const xformDe = parseInt(l1.raw.slice(48, 56).trim(), 10) || 0
    const label = l2.raw.slice(56, 64).trim() || `Entity ${entityType}`
    if (!Number.isFinite(entityType)) continue
    entries.push({ deSeq: l1.seq, entityType, xformDe, label })
    entityCounts[entityType] = (entityCounts[entityType] || 0) + 1
  }

  // 先解析所有 Type 124 变换矩阵
  const transforms = new Map<number, Matrix3x4>()
  for (const entry of entries) {
    if (entry.entityType !== 124) continue
    const chunks = paramByDe.get(entry.deSeq)
    if (!chunks) continue
    const joined = chunks.join('').split(';')[0]
    const toks = joined.split(',')
    if (toks.length >= 13) {
      const m = toks.slice(1, 13).map(parseIgesNumber)
      if (m.every(Number.isFinite)) {
        transforms.set(entry.deSeq, m as Matrix3x4)
      }
    }
  }

  const polylines: IgesPolyline[] = []

  for (const entry of entries) {
    const chunks = paramByDe.get(entry.deSeq)
    if (!chunks) continue
    const joined = chunks.join('').split(';')[0]
    const toks = joined.split(',')
    const xform = entry.xformDe > 0 ? transforms.get(entry.xformDe) : undefined

    if (entry.entityType === 126) {
      // Rational B-Spline Curve: 126, K, M, PROP1..4, T(-M)..T(K+1), W(0)..W(K), X0,Y0,Z0..XK,YK,ZK, V0, V1
      const k = parseInt(toks[1], 10)
      const m = parseInt(toks[2], 10)
      if (!Number.isFinite(k) || !Number.isFinite(m) || k < 1 || m < 1 || k > 4096) continue

      const numKnots = k + m + 2
      const numCtrl = k + 1
      const knotStart = 7
      const weightStart = knotStart + numKnots
      const ctrlStart = weightStart + numCtrl
      const rangeStart = ctrlStart + numCtrl * 3

      if (toks.length < ctrlStart + numCtrl * 3) continue

      const knots: number[] = []
      for (let i = 0; i < numKnots; i++) knots.push(parseIgesNumber(toks[knotStart + i]))
      const weights: number[] = []
      for (let i = 0; i < numCtrl; i++) {
        const w = parseIgesNumber(toks[weightStart + i])
        weights.push(Number.isFinite(w) && w > 0 ? w : 1)
      }
      const ctrlPts: IgesPoint3D[] = []
      for (let i = 0; i < numCtrl; i++) {
        const base = ctrlStart + i * 3
        const pt: IgesPoint3D = {
          x: parseIgesNumber(toks[base]),
          y: parseIgesNumber(toks[base + 1]),
          z: parseIgesNumber(toks[base + 2])
        }
        if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z)) {
          ctrlPts.length = 0
          break
        }
        ctrlPts.push(pt)
      }
      if (ctrlPts.length !== numCtrl || knots.some(v => !Number.isFinite(v))) continue

      const v0 = parseIgesNumber(toks[rangeStart])
      const v1 = parseIgesNumber(toks[rangeStart + 1])
      const uStart = Number.isFinite(v0) ? v0 : knots[m]
      const uEnd = Number.isFinite(v1) ? v1 : knots[k + 1]
      if (!Number.isFinite(uStart) || !Number.isFinite(uEnd) || uEnd <= uStart) continue

      const samples = Math.min(128, Math.max(32, numCtrl * 8))
      const pts: IgesPoint3D[] = []
      for (let s = 0; s <= samples; s++) {
        const u = uStart + ((uEnd - uStart) * s) / samples
        const pt = evaluateNurbsPoint(m, knots, weights, ctrlPts, u)
        pts.push(applyTransform(pt, xform))
      }
      polylines.push({ entityType: 126, label: entry.label, points: pts })
    } else if (entry.entityType === 110) {
      // Line: 110, X1, Y1, Z1, X2, Y2, Z2
      const nums = toks.slice(1, 7).map(parseIgesNumber)
      if (nums.length === 6 && nums.every(Number.isFinite)) {
        polylines.push({
          entityType: 110,
          label: entry.label,
          points: [
            applyTransform({ x: nums[0], y: nums[1], z: nums[2] }, xform),
            applyTransform({ x: nums[3], y: nums[4], z: nums[5] }, xform)
          ]
        })
      }
    } else if (entry.entityType === 100) {
      // Circular Arc: 100, ZT, X1, Y1, X2, Y2, X3, Y3
      const nums = toks.slice(1, 8).map(parseIgesNumber)
      if (nums.length === 7 && nums.every(Number.isFinite)) {
        const [zt, cx, cy, sx, sy, ex, ey] = nums
        const r = Math.hypot(sx - cx, sy - cy)
        if (r > 1e-9) {
          const a0 = Math.atan2(sy - cy, sx - cx)
          let a1 = Math.atan2(ey - cy, ex - cx)
          if (a1 <= a0 + 1e-6) a1 += Math.PI * 2
          const segs = 48
          const pts: IgesPoint3D[] = []
          for (let s = 0; s <= segs; s++) {
            const a = a0 + ((a1 - a0) * s) / segs
            pts.push(
              applyTransform({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a), z: zt }, xform)
            )
          }
          polylines.push({ entityType: 100, label: entry.label, points: pts })
        }
      }
    } else if (entry.entityType === 106) {
      // Copious Data: 106, IP (1=2D, 2=3D), N, ...
      const ip = parseInt(toks[1], 10)
      const count = parseInt(toks[2], 10)
      if (!Number.isFinite(count) || count < 2 || count > 8192) continue
      const pts: IgesPoint3D[] = []
      if (ip === 1) {
        const z = parseIgesNumber(toks[3]) || 0
        for (let i = 0; i < count; i++) {
          const x = parseIgesNumber(toks[4 + i * 2])
          const y = parseIgesNumber(toks[5 + i * 2])
          if (Number.isFinite(x) && Number.isFinite(y)) {
            pts.push(applyTransform({ x, y, z }, xform))
          }
        }
      } else if (ip === 2) {
        for (let i = 0; i < count; i++) {
          const x = parseIgesNumber(toks[3 + i * 3])
          const y = parseIgesNumber(toks[4 + i * 3])
          const z = parseIgesNumber(toks[5 + i * 3])
          if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
            pts.push(applyTransform({ x, y, z }, xform))
          }
        }
      }
      if (pts.length >= 2) {
        polylines.push({ entityType: 106, label: entry.label, points: pts })
      }
    }
  }

  let bounds: IgesCurveParseResult['bounds'] = null
  if (polylines.length > 0) {
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity
    for (const pl of polylines) {
      for (const p of pl.points) {
        if (p.x < minX) minX = p.x
        if (p.y < minY) minY = p.y
        if (p.z < minZ) minZ = p.z
        if (p.x > maxX) maxX = p.x
        if (p.y > maxY) maxY = p.y
        if (p.z > maxZ) maxZ = p.z
      }
    }
    if (Number.isFinite(minX)) {
      bounds = {
        min: { x: minX, y: minY, z: minZ },
        max: { x: maxX, y: maxY, z: maxZ }
      }
    }
  }

  return {
    polylines,
    entityCounts,
    sourceSystem,
    units,
    bounds
  }
}
