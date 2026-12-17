/**
 * 轻量级纯前端 dotLottie (.lottie) 解包与 Lottie JSON Canvas 动画渲染器
 *
 * - 支持 dotLottie ZIP 容器（manifest.json + animations/*.json）及原始 Lottie JSON
 * - 支持图层类型：Precomp (ty=0)、Shape (ty=4)、父子级联变换 (parent -> ind)
 * - 支持图形元素：Group (gr)、Bezier Path (sh)、Rect (rc)、Ellipse (el)、Fill (fl)、Stroke (st)、Transform (tr)
 * - 支持关键帧线性/三次贝塞尔缓动插值（位移/锚点/缩放/旋转/不透明度/颜色/贝塞尔路径形变）
 */

import JSZip from 'jszip'

export interface LottieAnimationData {
  v?: string
  nm?: string
  fr: number
  ip: number
  op: number
  w: number
  h: number
  layers: any[]
  assets?: any[]
}

export interface DotLottieParseResult {
  animation: LottieAnimationData
  author?: string
  generator?: string
  fileSize: number
}

export async function parseDotLottieBuffer(
  rawBytes: Uint8Array
): Promise<DotLottieParseResult | null> {
  if (rawBytes.byteLength < 16) return null

  // 检查是否为纯 JSON（以 '{' 开头）
  if (rawBytes[0] === 0x7b) {
    const json = JSON.parse(new TextDecoder('utf-8').decode(rawBytes)) as LottieAnimationData
    if (!json || !Array.isArray(json.layers)) return null
    return {
      animation: json,
      fileSize: rawBytes.byteLength
    }
  }

  // dotLottie ZIP 容器
  if (rawBytes[0] !== 0x50 || rawBytes[1] !== 0x4b) return null
  const zip = await JSZip.loadAsync(rawBytes)

  let author: string | undefined
  let generator: string | undefined
  let targetAnimId: string | undefined

  const manifestFile = zip.file('manifest.json')
  if (manifestFile) {
    try {
      const manifest = JSON.parse(await manifestFile.async('text'))
      author = manifest?.author || undefined
      generator = manifest?.generator || undefined
      targetAnimId = manifest?.animations?.[0]?.id
    } catch {
      // 忽略 manifest 解析失败，直接扫描 animations/
    }
  }

  let animEntry =
    (targetAnimId ? zip.file(`animations/${targetAnimId}.json`) : null) ??
    zip.file(/^animations\/.*\.json$/i)[0] ??
    zip.file(/\.json$/i).find(f => f.name !== 'manifest.json')

  if (!animEntry) return null
  const animJson = JSON.parse(await animEntry.async('text')) as LottieAnimationData
  if (!animJson || !Array.isArray(animJson.layers)) return null

  return {
    animation: animJson,
    author,
    generator,
    fileSize: rawBytes.byteLength
  }
}

function cubicBezierEase(x: number, x1: number, y1: number, x2: number, y2: number): number {
  if (x <= 0) return 0
  if (x >= 1) return 1
  if (x1 === y1 && x2 === y2) return x
  // 牛顿迭代求 t 使得 Bx(t) = x
  let t = x
  for (let i = 0; i < 5; i++) {
    const inv = 1 - t
    const bx = 3 * inv * inv * t * x1 + 3 * inv * t * t * x2 + t * t * t
    const dbx = 3 * inv * inv * x1 + 6 * inv * t * (x2 - x1) + 3 * t * t * (1 - x2)
    if (Math.abs(dbx) < 1e-6) break
    t = Math.max(0, Math.min(1, t - (bx - x) / dbx))
  }
  const inv = 1 - t
  return 3 * inv * inv * t * y1 + 3 * inv * t * t * y2 + t * t * t
}

function evalNumProp(prop: any, frame: number, fallback: number): number {
  if (prop == null) return fallback
  if (typeof prop === 'number') return prop
  const k = prop.k
  if (typeof k === 'number') return k
  if (Array.isArray(k) && typeof k[0] === 'number' && !prop.a) return k[0]
  if (!Array.isArray(k) || k.length === 0) return fallback
  if (typeof k[0] === 'number') return k[0]

  // 关键帧数组
  if (frame <= (k[0].t ?? 0)) {
    return Array.isArray(k[0].s) ? k[0].s[0] : (k[0].s ?? fallback)
  }
  for (let i = 0; i < k.length - 1; i++) {
    const kf = k[i]
    const next = k[i + 1]
    const t0 = kf.t ?? 0
    const t1 = next.t ?? t0
    if (frame <= t1) {
      const s0 = Array.isArray(kf.s) ? kf.s[0] : (kf.s ?? fallback)
      if (kf.h) return s0
      const e0 = Array.isArray(kf.e) ? kf.e[0] : Array.isArray(next.s) ? next.s[0] : (next.s ?? s0)
      const u = t1 > t0 ? (frame - t0) / (t1 - t0) : 0
      const ox = Array.isArray(kf.o?.x) ? kf.o.x[0] : (kf.o?.x ?? 0)
      const oy = Array.isArray(kf.o?.y) ? kf.o.y[0] : (kf.o?.y ?? 0)
      const ix = Array.isArray(kf.i?.x) ? kf.i.x[0] : (kf.i?.x ?? 1)
      const iy = Array.isArray(kf.i?.y) ? kf.i.y[0] : (kf.i?.y ?? 1)
      const eased = cubicBezierEase(u, ox, oy, ix, iy)
      return s0 + (e0 - s0) * eased
    }
  }
  const last = k[k.length - 1]
  return Array.isArray(last.s) ? last.s[0] : (last.s ?? fallback)
}

function evalVecProp(prop: any, frame: number, fallback: number[]): number[] {
  if (prop == null) return fallback
  if (prop.s === true && (prop.x != null || prop.y != null)) {
    return [
      evalNumProp(prop.x, frame, fallback[0] ?? 0),
      evalNumProp(prop.y, frame, fallback[1] ?? 0)
    ]
  }
  const k = prop.k
  if (!Array.isArray(k) || k.length === 0) return fallback
  if (typeof k[0] === 'number' && !prop.a) return k

  if (typeof k[0] === 'number') return k

  if (frame <= (k[0].t ?? 0)) {
    return Array.isArray(k[0].s) ? k[0].s : fallback
  }
  for (let i = 0; i < k.length - 1; i++) {
    const kf = k[i]
    const next = k[i + 1]
    const t0 = kf.t ?? 0
    const t1 = next.t ?? t0
    if (frame <= t1) {
      const sArr: number[] = Array.isArray(kf.s) ? kf.s : fallback
      if (kf.h) return sArr
      const eArr: number[] = Array.isArray(kf.e) ? kf.e : Array.isArray(next.s) ? next.s : sArr
      const u = t1 > t0 ? (frame - t0) / (t1 - t0) : 0
      const ox = Array.isArray(kf.o?.x) ? kf.o.x[0] : (kf.o?.x ?? 0)
      const oy = Array.isArray(kf.o?.y) ? kf.o.y[0] : (kf.o?.y ?? 0)
      const ix = Array.isArray(kf.i?.x) ? kf.i.x[0] : (kf.i?.x ?? 1)
      const iy = Array.isArray(kf.i?.y) ? kf.i.y[0] : (kf.i?.y ?? 1)
      const eased = cubicBezierEase(u, ox, oy, ix, iy)
      return sArr.map((v, idx) => v + ((eArr[idx] ?? v) - v) * eased)
    }
  }
  const last = k[k.length - 1]
  if (Array.isArray(last.s)) return last.s
  const prev = k[k.length - 2]
  if (Array.isArray(prev?.e)) return prev.e
  return fallback
}

interface BezierShape {
  c?: boolean
  v: [number, number][]
  i: [number, number][]
  o: [number, number][]
}

function evalShapeProp(prop: any, frame: number): BezierShape | null {
  if (!prop?.k) return null
  const k = prop.k
  if (!Array.isArray(k)) return k.v ? k : null
  if (k.length === 0) return null

  const getShape = (x: any): BezierShape | null => {
    if (!x) return null
    if (Array.isArray(x)) return x[0]?.v ? x[0] : null
    return x.v ? x : null
  }

  if (frame <= (k[0].t ?? 0)) return getShape(k[0].s)
  for (let i = 0; i < k.length - 1; i++) {
    const kf = k[i]
    const next = k[i + 1]
    const t0 = kf.t ?? 0
    const t1 = next.t ?? t0
    if (frame <= t1) {
      const s0 = getShape(kf.s)
      if (!s0) return null
      if (kf.h) return s0
      const e0 = getShape(kf.e) ?? getShape(next.s)
      if (!e0 || e0.v.length !== s0.v.length) return s0
      const u = t1 > t0 ? (frame - t0) / (t1 - t0) : 0
      const ox = Array.isArray(kf.o?.x) ? kf.o.x[0] : (kf.o?.x ?? 0)
      const oy = Array.isArray(kf.o?.y) ? kf.o.y[0] : (kf.o?.y ?? 0)
      const ix = Array.isArray(kf.i?.x) ? kf.i.x[0] : (kf.i?.x ?? 1)
      const iy = Array.isArray(kf.i?.y) ? kf.i.y[0] : (kf.i?.y ?? 1)
      const e = cubicBezierEase(u, ox, oy, ix, iy)
      const lerp2 = (a: [number, number], b: [number, number]): [number, number] => [
        a[0] + (b[0] - a[0]) * e,
        a[1] + (b[1] - a[1]) * e
      ]
      return {
        c: s0.c,
        v: s0.v.map((pt, idx) => lerp2(pt, e0.v[idx])),
        i: s0.i.map((pt, idx) => lerp2(pt, e0.i[idx])),
        o: s0.o.map((pt, idx) => lerp2(pt, e0.o[idx]))
      }
    }
  }
  const last = k[k.length - 1]
  return getShape(last.s) ?? getShape(k[k.length - 2]?.e)
}

function applyTransform(ctx: CanvasRenderingContext2D, ks: any, frame: number): number {
  if (!ks) return 1
  const p = evalVecProp(ks.p, frame, [0, 0])
  const a = evalVecProp(ks.a, frame, [0, 0])
  const s = evalVecProp(ks.s, frame, [100, 100])
  const r = evalNumProp(ks.r, frame, 0)
  const o = evalNumProp(ks.o, frame, 100) / 100

  ctx.translate(p[0] || 0, p[1] || 0)
  if (r) ctx.rotate((r * Math.PI) / 180)
  ctx.scale((s[0] ?? 100) / 100, (s[1] ?? 100) / 100)
  ctx.translate(-(a[0] || 0), -(a[1] || 0))
  return Math.max(0, Math.min(1, o))
}

function traceBezierShape(ctx: CanvasRenderingContext2D, shape: BezierShape) {
  const { v, i, o, c } = shape
  if (!v || v.length === 0) return
  ctx.moveTo(v[0][0], v[0][1])
  for (let idx = 1; idx < v.length; idx++) {
    const p0 = v[idx - 1]
    const p1 = v[idx]
    const cp1x = p0[0] + (o[idx - 1]?.[0] ?? 0)
    const cp1y = p0[1] + (o[idx - 1]?.[1] ?? 0)
    const cp2x = p1[0] + (i[idx]?.[0] ?? 0)
    const cp2y = p1[1] + (i[idx]?.[1] ?? 0)
    ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p1[0], p1[1])
  }
  if (c && v.length > 1) {
    const p0 = v[v.length - 1]
    const p1 = v[0]
    const cp1x = p0[0] + (o[v.length - 1]?.[0] ?? 0)
    const cp1y = p0[1] + (o[v.length - 1]?.[1] ?? 0)
    const cp2x = p1[0] + (i[0]?.[0] ?? 0)
    const cp2y = p1[1] + (i[0]?.[1] ?? 0)
    ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p1[0], p1[1])
    ctx.closePath()
  }
}

function renderShapeItems(
  ctx: CanvasRenderingContext2D,
  items: any[],
  frame: number,
  parentAlpha: number
) {
  if (!Array.isArray(items) || items.length === 0) return

  // 先应用本组内的 tr 变换
  const tr = items.find(it => it.ty === 'tr')
  ctx.save()
  const groupAlpha = tr ? parentAlpha * applyTransform(ctx, tr, frame) : parentAlpha
  if (groupAlpha <= 0.001) {
    ctx.restore()
    return
  }

  // 收集本层的路径节点与绘制样式（Lottie 同组内从后往前渲染）
  const paths: any[] = []
  const paints: any[] = []
  const subGroups: any[] = []

  for (const item of items) {
    if (item.hd) continue
    if (item.ty === 'gr') subGroups.push(item)
    else if (item.ty === 'sh' || item.ty === 'rc' || item.ty === 'el') paths.push(item)
    else if (item.ty === 'fl' || item.ty === 'st') paints.push(item)
  }

  // 先绘制子组（倒序匹配 Lottie 绘制顺序）
  for (let i = subGroups.length - 1; i >= 0; i--) {
    renderShapeItems(ctx, subGroups[i].it, frame, groupAlpha)
  }

  if (paths.length > 0 && paints.length > 0) {
    ctx.beginPath()
    for (const p of paths) {
      if (p.ty === 'sh') {
        const shape = evalShapeProp(p.ks, frame)
        if (shape) traceBezierShape(ctx, shape)
      } else if (p.ty === 'rc') {
        const pos = evalVecProp(p.p, frame, [0, 0])
        const sz = evalVecProp(p.s, frame, [0, 0])
        ctx.rect(pos[0] - sz[0] / 2, pos[1] - sz[1] / 2, sz[0], sz[1])
      } else if (p.ty === 'el') {
        const pos = evalVecProp(p.p, frame, [0, 0])
        const sz = evalVecProp(p.s, frame, [0, 0])
        ctx.ellipse(pos[0], pos[1], Math.abs(sz[0]) / 2, Math.abs(sz[1]) / 2, 0, 0, Math.PI * 2)
      }
    }

    for (let i = paints.length - 1; i >= 0; i--) {
      const paint = paints[i]
      const col = evalVecProp(paint.c, frame, [0, 0, 0])
      const opacity = (evalNumProp(paint.o, frame, 100) / 100) * groupAlpha
      const r = Math.round((col[0] <= 1 ? col[0] * 255 : col[0]) || 0)
      const g = Math.round((col[1] <= 1 ? col[1] * 255 : col[1]) || 0)
      const b = Math.round((col[2] <= 1 ? col[2] * 255 : col[2]) || 0)

      ctx.save()
      ctx.globalAlpha = Math.max(0, Math.min(1, opacity))
      if (paint.ty === 'fl') {
        ctx.fillStyle = `rgb(${r}, ${g}, ${b})`
        ctx.fill(paint.r === 2 ? 'evenodd' : 'nonzero')
      } else if (paint.ty === 'st') {
        ctx.strokeStyle = `rgb(${r}, ${g}, ${b})`
        ctx.lineWidth = evalNumProp(paint.w, frame, 1)
        ctx.lineCap = paint.lc === 2 ? 'round' : paint.lc === 3 ? 'square' : 'butt'
        ctx.lineJoin = paint.lj === 2 ? 'round' : paint.lj === 3 ? 'bevel' : 'miter'
        ctx.stroke()
      }
      ctx.restore()
    }
  }

  ctx.restore()
}

function renderLayers(
  ctx: CanvasRenderingContext2D,
  layers: any[],
  assetsMap: Map<string, any>,
  frame: number,
  parentAlpha: number
) {
  const byInd = new Map<number, any>()
  for (const l of layers) {
    if (typeof l.ind === 'number') byInd.set(l.ind, l)
  }

  const applyParentChain = (layer: any) => {
    const chain: any[] = []
    let cur = layer.parent
    let guard = 0
    while (cur != null && guard < 16) {
      const pLayer = byInd.get(cur)
      if (!pLayer) break
      chain.push(pLayer)
      cur = pLayer.parent
      guard++
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      applyTransform(ctx, chain[i].ks, frame)
    }
  }

  // Lottie 图层数组中索引越靠前层级越靠上，因此倒序绘制
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i]
    if (layer.hd) continue
    const ip = layer.ip ?? 0
    const op = layer.op ?? 999999
    if (frame < ip || frame >= op) continue

    ctx.save()
    applyParentChain(layer)
    const alpha = parentAlpha * applyTransform(ctx, layer.ks, frame)
    if (alpha > 0.001) {
      if (layer.ty === 4 && Array.isArray(layer.shapes)) {
        renderShapeItems(ctx, layer.shapes, frame, alpha)
      } else if (layer.ty === 0 && layer.refId) {
        const asset = assetsMap.get(layer.refId)
        if (asset && Array.isArray(asset.layers)) {
          const st = layer.st ?? 0
          const sr = layer.sr ?? 1
          const subFrame = (frame - st) / (sr || 1)
          renderLayers(ctx, asset.layers, assetsMap, subFrame, alpha)
        }
      }
    }
    ctx.restore()
  }
}

export function renderLottieFrame(
  ctx: CanvasRenderingContext2D,
  anim: LottieAnimationData,
  frame: number
) {
  ctx.clearRect(0, 0, anim.w, anim.h)
  const assetsMap = new Map<string, any>()
  for (const a of anim.assets || []) {
    if (a?.id) assetsMap.set(a.id, a)
  }
  renderLayers(ctx, anim.layers || [], assetsMap, frame, 1)
}
