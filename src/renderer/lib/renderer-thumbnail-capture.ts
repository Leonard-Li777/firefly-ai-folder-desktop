/**
 * 渲染进程缩略图自动回写辅助工具
 *
 * 当预览面板或后台低并发快照窗口成功渲染 3D / CAD / BIM / 动效 / 设计文件后，
 * 自动将首帧画布或位图通过 `preview:save-renderer-thumbnail` IPC 持久化到全局 CAS 缩略图池，
 * 使文件列表立即显示缩略图并跨工作区永久复用。
 */

const capturedPaths = new Set<string>()

function normalizeKey(filePath: string): string {
  return filePath.replace(/\\/g, '/').toLowerCase()
}

export type ThumbnailSnapshotStatus = 'loading' | 'ready' | 'error'

export function markThumbnailSnapshotStatus(
  status: ThumbnailSnapshotStatus,
  detail?: string
): void {
  if (typeof document === 'undefined' || !document.documentElement) return
  document.documentElement.dataset.snapshotStatus = status
  if (detail) {
    document.documentElement.dataset.snapshotDetail = detail.slice(0, 200)
  } else {
    delete document.documentElement.dataset.snapshotDetail
  }
}

export function isThumbnailSnapshotMode(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return new URLSearchParams(window.location.search).get('snapshotMode') === '1'
  } catch {
    return false
  }
}

export async function saveDataUrlThumbnail(
  filePath: string | undefined,
  dataUrl: string | undefined
): Promise<boolean> {
  if (!filePath || !dataUrl || !dataUrl.startsWith('data:image/')) return false
  const saveFn = (window as any)?.electronAPI?.preview?.saveRendererThumbnail
  if (typeof saveFn !== 'function') return false

  const key = normalizeKey(filePath)
  if (!isThumbnailSnapshotMode() && capturedPaths.has(key)) return false
  capturedPaths.add(key)

  try {
    const res = await saveFn(filePath, dataUrl)
    if (!res?.success) {
      capturedPaths.delete(key)
      return false
    }
    markThumbnailSnapshotStatus('ready')
    return true
  } catch {
    capturedPaths.delete(key)
    return false
  }
}

function shouldSkipCapture(filePath: string): boolean {
  const saveFn = (window as any)?.electronAPI?.preview?.saveRendererThumbnail
  if (typeof saveFn !== 'function') return true
  const key = normalizeKey(filePath)
  return !isThumbnailSnapshotMode() && capturedPaths.has(key)
}

export async function captureCanvasThumbnail(
  filePath: string | undefined,
  canvas: HTMLCanvasElement | null
): Promise<boolean> {
  if (!filePath || !canvas || canvas.width === 0 || canvas.height === 0) return false
  if (shouldSkipCapture(filePath)) return false
  try {
    const dataUrl = canvas.toDataURL('image/png')
    return await saveDataUrlThumbnail(filePath, dataUrl)
  } catch {
    return false
  }
}

export async function captureSvgThumbnail(
  filePath: string | undefined,
  svgEl: SVGSVGElement | null,
  bgColor = '#0f172a'
): Promise<boolean> {
  if (!filePath || !svgEl) return false
  if (shouldSkipCapture(filePath)) return false
  try {
    let serialized = new XMLSerializer().serializeToString(svgEl)
    if (!serialized.includes('xmlns="http://www.w3.org/2000/svg"')) {
      serialized = serialized.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"')
    }
    const blob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = reject
        el.src = url
      })
      const targetMax = 512
      const srcW = img.naturalWidth || 512
      const srcH = img.naturalHeight || 512
      const scale = Math.min(targetMax / srcW, targetMax / srcH, 1)
      const w = Math.max(64, Math.round(srcW * scale))
      const h = Math.max(64, Math.round(srcH * scale))
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      if (!ctx) return false
      ctx.fillStyle = bgColor
      ctx.fillRect(0, 0, w, h)
      ctx.drawImage(img, 0, 0, w, h)
      return await saveDataUrlThumbnail(filePath, canvas.toDataURL('image/png'))
    } finally {
      URL.revokeObjectURL(url)
    }
  } catch {
    return false
  }
}
