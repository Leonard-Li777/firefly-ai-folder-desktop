/**
 * 字体文件（.ttf / .otf / .woff / .woff2）字样封面图生成器
 *
 * 利用 Chromium 原生 FontFace API 加载字体，在离屏 512x512 Canvas 上绘制清晰、高对比度的
 * 字体字样卡（自动探测是否包含中文字形以切换中/英样张），并通过 `captureCanvasThumbnail`
 * 持久化到全局 CAS 缩略图池，同时供下游 VLM 视觉分析识别字体风格（衬线/无衬线/手写/书法等）。
 */

import { captureCanvasThumbnail, markThumbnailSnapshotStatus } from './renderer-thumbnail-capture'

export const FONT_THUMBNAIL_EXTENSIONS = new Set(['ttf', 'otf', 'woff', 'woff2'])

export function isFontThumbnailExtension(ext: string | undefined): boolean {
  if (!ext) return false
  return FONT_THUMBNAIL_EXTENSIONS.has(ext.replace(/^\./, '').toLowerCase())
}

const SPECIMEN_SIZE = 512

function renderGlyphBytes(char: string, fontCss: string): Uint8ClampedArray | null {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = 48
  canvas.height = 48
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.clearRect(0, 0, 48, 48)
  ctx.fillStyle = '#000000'
  ctx.font = fontCss
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'center'
  ctx.fillText(char, 24, 24)
  return ctx.getImageData(0, 0, 48, 48).data
}

function buffersDiffer(a: Uint8ClampedArray | null, b: Uint8ClampedArray | null): boolean {
  if (!a || !b || a.length !== b.length) return false
  let diffPixels = 0
  for (let i = 3; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) > 16) {
      diffPixels++
      if (diffPixels >= 8) return true
    }
  }
  return false
}

/**
 * 探测加载的字体是否自带中文字形（通过对比 '永'、'汉' 在目标字体与系统 sans-serif / serif
 * 兜底字体下的渲染像素差异，避免纯西文字体误走系统回退中文字体）。
 */
export function detectCjkGlyphSupport(familyName: string): boolean {
  try {
    const probes = ['永', '汉'] // i18n-ignore
    let matched = 0
    for (const ch of probes) {
      const withSans = renderGlyphBytes(ch, `36px "${familyName}", sans-serif`)
      const pureSans = renderGlyphBytes(ch, '36px sans-serif')
      const withSerif = renderGlyphBytes(ch, `36px "${familyName}", serif`)
      const pureSerif = renderGlyphBytes(ch, '36px serif')
      if (buffersDiffer(withSans, pureSans) && buffersDiffer(withSerif, pureSerif)) {
        matched++
      }
    }
    return matched > 0
  } catch {
    return false
  }
}

function fitFontSize(
  ctx: CanvasRenderingContext2D,
  text: string,
  familyName: string,
  maxFontSize: number,
  minFontSize: number,
  maxWidth: number
): number {
  let size = maxFontSize
  while (size > minFontSize) {
    ctx.font = `${size}px "${familyName}", sans-serif`
    if (ctx.measureText(text).width <= maxWidth) {
      return size
    }
    size -= 4
  }
  return minFontSize
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text
  let trimmed = text
  while (trimmed.length > 1 && ctx.measureText(`${trimmed}…`).width > maxWidth) {
    trimmed = trimmed.slice(0, -1)
  }
  return `${trimmed}…`
}

/**
 * 在 512x512 离屏 Canvas 上绘制字体字样封面卡
 */
export function renderFontSpecimenToCanvas(
  familyName: string,
  fileName: string,
  ext: string,
  hasCjk: boolean
): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = SPECIMEN_SIZE
  canvas.height = SPECIMEN_SIZE
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  // 1. 纸感浅底 + 微妙边框
  const grad = ctx.createLinearGradient(0, 0, 0, SPECIMEN_SIZE)
  grad.addColorStop(0, '#fcfcfb')
  grad.addColorStop(1, '#f3f2ee')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, SPECIMEN_SIZE, SPECIMEN_SIZE)

  ctx.strokeStyle = '#e5e3dc'
  ctx.lineWidth = 2
  ctx.strokeRect(1, 1, SPECIMEN_SIZE - 2, SPECIMEN_SIZE - 2)

  // 2. 右上角格式角标
  const badgeText = ext.replace(/^\./, '').toUpperCase() || 'FONT'
  ctx.font = '600 16px system-ui, -apple-system, "Segoe UI", sans-serif'
  const badgePaddingX = 14
  const badgeW = Math.max(64, Math.ceil(ctx.measureText(badgeText).width + badgePaddingX * 2))
  const badgeH = 30
  const badgeX = SPECIMEN_SIZE - badgeW - 24
  const badgeY = 22
  drawRoundedRect(ctx, badgeX, badgeY, badgeW, badgeH, 8)
  ctx.fillStyle = '#e7e5e0'
  ctx.fill()
  ctx.fillStyle = '#57534e'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(badgeText, badgeX + badgeW / 2, badgeY + badgeH / 2 + 0.5)

  // 3. 主字样区
  const contentWidth = SPECIMEN_SIZE - 64
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'

  if (hasCjk) {
    const heroText = '永 Aa' // i18n-ignore
    const heroSize = fitFontSize(ctx, heroText, familyName, 146, 72, contentWidth)
    ctx.font = `${heroSize}px "${familyName}", sans-serif`
    ctx.fillStyle = '#18181b'
    ctx.fillText(heroText, SPECIMEN_SIZE / 2, 168)

    const cjkLine = '永字八法 · 春风得意' // i18n-ignore
    const cjkSize = fitFontSize(ctx, cjkLine, familyName, 40, 22, contentWidth)
    ctx.font = `${cjkSize}px "${familyName}", sans-serif`
    ctx.fillStyle = '#3f3f46'
    ctx.fillText(cjkLine, SPECIMEN_SIZE / 2, 294)

    const latinLine = 'ABCDEFG abcdefg 0123456789'
    const latinSize = fitFontSize(ctx, latinLine, familyName, 25, 16, contentWidth)
    ctx.font = `${latinSize}px "${familyName}", sans-serif`
    ctx.fillStyle = '#52525b'
    ctx.fillText(latinLine, SPECIMEN_SIZE / 2, 360)
  } else {
    const heroText = 'Aa Bb'
    const heroSize = fitFontSize(ctx, heroText, familyName, 152, 72, contentWidth)
    ctx.font = `${heroSize}px "${familyName}", sans-serif`
    ctx.fillStyle = '#18181b'
    ctx.fillText(heroText, SPECIMEN_SIZE / 2, 166)

    const upperLine = 'ABCDEFGHIJKLM'
    const upperSize = fitFontSize(ctx, upperLine, familyName, 34, 18, contentWidth)
    ctx.font = `${upperSize}px "${familyName}", sans-serif`
    ctx.fillStyle = '#3f3f46'
    ctx.fillText(upperLine, SPECIMEN_SIZE / 2, 278)

    const lowerLine = 'abcdefghijklm'
    const lowerSize = fitFontSize(ctx, lowerLine, familyName, 34, 18, contentWidth)
    ctx.font = `${lowerSize}px "${familyName}", sans-serif`
    ctx.fillStyle = '#52525b'
    ctx.fillText(lowerLine, SPECIMEN_SIZE / 2, 326)

    const digitLine = '0123456789 &%$?@'
    const digitSize = fitFontSize(ctx, digitLine, familyName, 26, 16, contentWidth)
    ctx.font = `${digitSize}px "${familyName}", sans-serif`
    ctx.fillStyle = '#71717a'
    ctx.fillText(digitLine, SPECIMEN_SIZE / 2, 376)
  }

  // 4. 底部分隔线与字体文件名
  ctx.strokeStyle = '#e5e3dc'
  ctx.lineWidth = 1.5
  ctx.beginPath()
  ctx.moveTo(32, 434)
  ctx.lineTo(SPECIMEN_SIZE - 32, 434)
  ctx.stroke()

  const baseName = fileName.replace(/\.[^.]+$/, '') || fileName
  ctx.font = '500 20px system-ui, -apple-system, "Segoe UI", sans-serif'
  ctx.fillStyle = '#78716c'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(truncateText(ctx, baseName, contentWidth), SPECIMEN_SIZE / 2, 472)

  return canvas
}

/**
 * 读取本地字体文件并通过 FontFace 渲染字样封面图，回写全局 CAS 缩略图池。
 */
export async function captureFontThumbnail(
  filePath: string,
  fileName: string,
  ext?: string
): Promise<boolean> {
  if (!filePath || typeof FontFace === 'undefined' || typeof document === 'undefined') {
    markThumbnailSnapshotStatus('error', 'FontFace unavailable')
    return false
  }
  const readFn = (window as any)?.electronAPI?.utils?.readFileBuffer
  if (typeof readFn !== 'function') {
    markThumbnailSnapshotStatus('error', 'readFileBuffer IPC unavailable')
    return false
  }

  const normalizedExt = (ext || fileName.split('.').pop() || filePath.split('.').pop() || '')
    .replace(/^\./, '')
    .toLowerCase()
  if (!isFontThumbnailExtension(normalizedExt)) {
    return false
  }

  const familyName = `ff_specimen_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  let loadedFace: FontFace | null = null
  try {
    const raw = await readFn(filePath)
    if (!raw) {
      markThumbnailSnapshotStatus('error', 'Empty font buffer')
      return false
    }
    const copy =
      raw instanceof Uint8Array
        ? new Uint8Array(raw.byteLength)
        : new Uint8Array(raw as ArrayBuffer)
    if (raw instanceof Uint8Array) {
      copy.set(raw)
    }

    const face = new FontFace(familyName, copy.buffer)
    loadedFace = await face.load()
    document.fonts.add(loadedFace)

    const hasCjk = detectCjkGlyphSupport(familyName)
    const canvas = renderFontSpecimenToCanvas(familyName, fileName, normalizedExt, hasCjk)
    if (!canvas) {
      markThumbnailSnapshotStatus('error', 'Canvas 2D unavailable')
      return false
    }

    const ok = await captureCanvasThumbnail(filePath, canvas)
    if (!ok) {
      markThumbnailSnapshotStatus('error', 'saveRendererThumbnail failed')
    }
    return ok
  } catch (err) {
    markThumbnailSnapshotStatus(
      'error',
      err instanceof Error ? err.message : 'Font specimen render failed'
    )
    return false
  } finally {
    if (loadedFace) {
      try {
        document.fonts.delete(loadedFace)
      } catch {
        // ignore cleanup error
      }
    }
  }
}
