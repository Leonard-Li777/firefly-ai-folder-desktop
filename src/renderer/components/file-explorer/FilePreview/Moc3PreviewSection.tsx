/**
 * Live2D Cubism (.moc3) 原生预览组件
 * 解析 MOC3 二进制段表中的全部 ArtMesh 顶点、三角形与绘制顺序，
 * 在高 DPI Canvas 上以交互方式渲染角色轮廓与网格线框（支持缩放、平移、模式切换）。
 */

import React, { useEffect, useRef, useState } from 'react'
import { logger, LogCategory } from '@firefly/shared'
import { t } from '@app/languages'
import { Button } from '../../ui/button'
import { MaterialIcon, cn } from '../../../lib/utils'
import { parseMoc3Buffer, type Moc3ParseResult } from '../../../lib/moc3-parser'
import { formatPreviewFileSize } from './layout-utils'
import { TTSActionGroup } from '../../common/TTSActionGroup'
import {
  captureCanvasThumbnail,
  markThumbnailSnapshotStatus
} from '../../../lib/renderer-thumbnail-capture'

export interface Moc3PreviewSectionProps {
  filePath: string
  fileName: string
  isPrivate: boolean
  multimodalContent?: string | null
  handleOpenExternal: () => void
  handleShowInFolder: () => void
}

type RenderMode = 'both' | 'wireframe' | 'shaded'

export const Moc3PreviewSection: React.FC<Moc3PreviewSectionProps> = ({
  filePath,
  fileName,
  isPrivate,
  multimodalContent,
  handleOpenExternal,
  handleShowInFolder
}) => {
  const [parsed, setParsed] = useState<Moc3ParseResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [renderMode, setRenderMode] = useState<RenderMode>('both')

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef({
    zoom: 1.0,
    panX: 0,
    panY: 0,
    dragging: false,
    lastX: 0,
    lastY: 0
  })

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setParsed(null)
    viewRef.current = { zoom: 1.0, panX: 0, panY: 0, dragging: false, lastX: 0, lastY: 0 }

    const loadMoc3 = async () => {
      try {
        if (!window.electronAPI?.utils?.readFileBuffer) {
          throw new Error('readFileBuffer IPC unavailable')
        }
        const raw = await window.electronAPI.utils.readFileBuffer(filePath)
        if (cancelled) return
        const bytes =
          raw instanceof Uint8Array
            ? new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength))
            : new Uint8Array(raw as ArrayBuffer)
        const result = parseMoc3Buffer(bytes)
        if (cancelled) return
        if (!result) {
          throw new Error(t('无效或损坏的 Live2D MOC3 文件'))
        }
        setParsed(result)
      } catch (err) {
        if (cancelled) return
        logger.warn(LogCategory.RENDERER, '[Moc3Preview] 解析 .moc3 文件失败:', err)
        const msg = err instanceof Error ? err.message : t('无法解析 Live2D 模型文件')
        setError(msg)
        markThumbnailSnapshotStatus('error', msg)
      } finally {
        if (!cancelled) {
          setLoading(false)
        }
      }
    }

    void loadMoc3()
    return () => {
      cancelled = true
    }
  }, [filePath])

  useEffect(() => {
    const canvas = canvasRef.current
    const container = containerRef.current
    if (!canvas || !container || !parsed || !parsed.bounds) return

    const bounds = parsed.bounds
    const modelW = bounds.maxX - bounds.minX
    const modelH = bounds.maxY - bounds.minY
    const cx = (bounds.minX + bounds.maxX) * 0.5
    const cy = (bounds.minY + bounds.maxY) * 0.5

    const render = () => {
      const rect = container.getBoundingClientRect()
      const cssW = Math.max(240, Math.floor(rect.width))
      const cssH = Math.max(240, Math.floor(rect.height))
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
        canvas.width = cssW * dpr
        canvas.height = cssH * dpr
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) return

      const isDark =
        typeof document !== 'undefined' && document.documentElement.classList.contains('dark')

      ctx.save()
      ctx.scale(dpr, dpr)

      // 柔和棋盘/渐变背景
      const grad = ctx.createLinearGradient(0, 0, 0, cssH)
      if (isDark) {
        grad.addColorStop(0, '#0f172a')
        grad.addColorStop(1, '#1e293b')
      } else {
        grad.addColorStop(0, '#f8fafc')
        grad.addColorStop(1, '#e2e8f0')
      }
      ctx.fillStyle = grad
      ctx.fillRect(0, 0, cssW, cssH)

      const pad = 28
      const baseScale = Math.min((cssW - pad * 2) / modelW, (cssH - pad * 2) / modelH)
      const scale = baseScale * viewRef.current.zoom
      const ox = cssW * 0.5 + viewRef.current.panX
      const oy = cssH * 0.5 + viewRef.current.panY

      const toX = (x: number) => ox + (x - cx) * scale
      const toY = (y: number) => oy - (y - cy) * scale

      const meshCount = parsed.meshes.length
      parsed.meshes.forEach((mesh, idx) => {
        if (mesh.opacity <= 0.01) return
        const verts = mesh.vertices
        const indices = mesh.indices
        const depthT = meshCount > 1 ? idx / (meshCount - 1) : 0.5

        ctx.beginPath()
        for (let tIdx = 0; tIdx + 2 < indices.length; tIdx += 3) {
          const i0 = indices[tIdx] * 2
          const i1 = indices[tIdx + 1] * 2
          const i2 = indices[tIdx + 2] * 2
          ctx.moveTo(toX(verts[i0]), toY(verts[i0 + 1]))
          ctx.lineTo(toX(verts[i1]), toY(verts[i1 + 1]))
          ctx.lineTo(toX(verts[i2]), toY(verts[i2 + 1]))
          ctx.closePath()
        }

        if (renderMode === 'both' || renderMode === 'shaded') {
          const hue = Math.round(200 + depthT * 42)
          const light = isDark ? Math.round(24 + depthT * 30) : Math.round(82 - depthT * 28)
          ctx.fillStyle = `hsla(${hue}, 48%, ${light}%, 0.42)`
          ctx.fill()
        }

        if (renderMode === 'both' || renderMode === 'wireframe') {
          ctx.strokeStyle = isDark
            ? `rgba(56, 189, 248, ${renderMode === 'wireframe' ? 0.55 : 0.34})`
            : `rgba(2, 132, 199, ${renderMode === 'wireframe' ? 0.55 : 0.32})`
          ctx.lineWidth = renderMode === 'wireframe' ? 0.85 : 0.65
          ctx.stroke()
        }
      })

      ctx.restore()
      captureCanvasThumbnail(filePath, canvas)
    }

    const onPointerDown = (e: PointerEvent) => {
      viewRef.current.dragging = true
      viewRef.current.lastX = e.clientX
      viewRef.current.lastY = e.clientY
      canvas.setPointerCapture(e.pointerId)
    }
    const onPointerMove = (e: PointerEvent) => {
      if (!viewRef.current.dragging) return
      viewRef.current.panX += e.clientX - viewRef.current.lastX
      viewRef.current.panY += e.clientY - viewRef.current.lastY
      viewRef.current.lastX = e.clientX
      viewRef.current.lastY = e.clientY
      render()
    }
    const onPointerUp = (e: PointerEvent) => {
      viewRef.current.dragging = false
      if (canvas.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId)
      }
    }
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.12 : 0.89
      viewRef.current.zoom = Math.max(0.25, Math.min(8, viewRef.current.zoom * factor))
      render()
    }
    const onDoubleClick = () => {
      viewRef.current.zoom = 1.0
      viewRef.current.panX = 0
      viewRef.current.panY = 0
      render()
    }

    canvas.addEventListener('pointerdown', onPointerDown)
    canvas.addEventListener('pointermove', onPointerMove)
    canvas.addEventListener('pointerup', onPointerUp)
    canvas.addEventListener('pointercancel', onPointerUp)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    canvas.addEventListener('dblclick', onDoubleClick)

    const ro = new ResizeObserver(() => render())
    ro.observe(container)
    render()

    return () => {
      ro.disconnect()
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerup', onPointerUp)
      canvas.removeEventListener('pointercancel', onPointerUp)
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('dblclick', onDoubleClick)
    }
  }, [parsed, renderMode])

  if (loading) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-3 p-6 text-muted-foreground">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
        <p className="text-sm">{t('正在解析 Live2D MOC3 网格...')}</p>
      </div>
    )
  }

  if (error || !parsed) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-4 p-6 text-center">
        <div className="w-14 h-14 rounded-2xl bg-muted/70 border border-border/60 flex items-center justify-center">
          <MaterialIcon icon="view_in_ar" className="text-3xl text-muted-foreground" />
        </div>
        <div className="space-y-1 max-w-md">
          <p className="text-sm font-semibold text-foreground break-all">{fileName}</p>
          <p className="text-xs text-muted-foreground">
            {error || t('无法解析该 Live2D 模型文件，建议使用外部默认应用打开查看。')}
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          <Button onClick={handleOpenExternal} variant="outline" size="sm" className="rounded-xl">
            <MaterialIcon icon="open_in_new" className="mr-1.5 text-sm" />
            {t('用系统默认程序打开')}
          </Button>
          <Button onClick={handleShowInFolder} variant="outline" size="sm" className="rounded-xl">
            <MaterialIcon icon="folder_open" className="mr-1.5 text-sm" />
            {t('在文件夹中定位')}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div
      className={cn(
        'w-full h-full flex flex-col bg-background select-none overflow-hidden',
        isPrivate && 'ph-no-capture'
      )}
    >
      <div
        ref={containerRef}
        className="relative flex-1 min-h-0 w-full cursor-grab active:cursor-grabbing"
      >
        <canvas ref={canvasRef} className="block w-full h-full" />

        <div className="pointer-events-none absolute top-3 left-3 flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="px-2 py-0.5 rounded-md bg-background/85 backdrop-blur border border-border/60 font-mono font-medium text-foreground">
            Live2D {parsed.versionLabel}
          </span>
          <span className="px-2 py-0.5 rounded-md bg-background/80 backdrop-blur border border-border/50 text-muted-foreground">
            {t('拖拽平移 · 滚轮缩放 · 双击重置')}
          </span>
        </div>

        <div className="absolute top-3 right-3 flex items-center gap-1 bg-background/85 backdrop-blur border border-border/60 rounded-lg p-0.5 text-[11px]">
          {(
            [
              { id: 'both', label: t('轮廓+线框') },
              { id: 'wireframe', label: t('纯线框') },
              { id: 'shaded', label: t('轮廓分层') }
            ] as const
          ).map(item => (
            <button
              key={item.id}
              type="button"
              onClick={() => setRenderMode(item.id)}
              className={cn(
                'px-2 py-1 rounded-md transition-colors',
                renderMode === item.id
                  ? 'bg-primary text-primary-foreground font-medium'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="shrink-0 grid grid-cols-2 sm:grid-cols-4 gap-px bg-border/50 border-t border-border/60 text-xs">
        <div className="bg-background/95 px-3.5 py-2">
          <div className="text-[11px] text-muted-foreground">{t('画布尺寸')}</div>
          <div className="font-semibold text-foreground mt-0.5 font-mono">
            {Math.round(parsed.canvas.width)} × {Math.round(parsed.canvas.height)}
          </div>
        </div>
        <div className="bg-background/95 px-3.5 py-2">
          <div className="text-[11px] text-muted-foreground">{t('网格统计')}</div>
          <div className="font-semibold text-foreground mt-0.5">
            {parsed.meshes.length} ArtMesh · {parsed.totalTriangles.toLocaleString()} {t('三角面')}
          </div>
        </div>
        <div className="bg-background/95 px-3.5 py-2">
          <div className="text-[11px] text-muted-foreground">{t('骨架与参数')}</div>
          <div className="font-semibold text-foreground mt-0.5">
            {parsed.counts.parts} Parts · {parsed.counts.deformers} Deformers ·{' '}
            {parsed.counts.parameters} Params
          </div>
        </div>
        <div className="bg-background/95 px-3.5 py-2">
          <div className="text-[11px] text-muted-foreground">{t('文件大小')}</div>
          <div className="font-semibold text-foreground mt-0.5">
            {formatPreviewFileSize(parsed.fileSize)}
          </div>
        </div>
      </div>

      {multimodalContent && (
        <div className="shrink-0 px-4 py-2.5 bg-muted/40 border-t border-border/50 flex items-start justify-between gap-3">
          <p className="text-xs text-muted-foreground leading-relaxed whitespace-pre-wrap line-clamp-3">
            {multimodalContent}
          </p>
          <TTSActionGroup
            text={multimodalContent}
            textId={`moc3-${filePath}`}
            className="shrink-0"
          />
        </div>
      )}
    </div>
  )
}
