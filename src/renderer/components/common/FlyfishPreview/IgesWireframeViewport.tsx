/**
 * IGES 3D 线框/曲线交互视口（用于纯曲线/线框类 .igs / .iges 文件）
 * 当 occt-import-js 因缺少可三角化实体面返回空网格时自动接管，
 * 支持鼠标左键拖拽轨道旋转、滚轮缩放、双击重置视角与高 DPI 抗锯齿渲染。
 */

import React, { useEffect, useRef } from 'react'
import { t } from '@app/languages'
import type { IgesCurveParseResult, IgesPoint3D } from '../../../lib/iges-curve-parser'
import { captureCanvasThumbnail } from '../../../lib/renderer-thumbnail-capture'

interface IgesWireframeViewportProps {
  data: IgesCurveParseResult
  fileName: string
  filePath?: string
  theme: 'light' | 'dark' | 'system'
}

const CURVE_PALETTE_DARK = ['#38bdf8', '#34d399', '#a78bfa', '#fbbf24', '#f472b6', '#22d3ee']

const CURVE_PALETTE_LIGHT = ['#0284c7', '#059669', '#7c3aed', '#d97706', '#db2777', '#0891b2']

export const IgesWireframeViewport: React.FC<IgesWireframeViewportProps> = ({
  data,
  fileName,
  filePath,
  theme
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const camRef = useRef({
    yaw: -0.68,
    pitch: 0.48,
    zoom: 1.0,
    dragging: false,
    lastX: 0,
    lastY: 0
  })

  useEffect(() => {
    const canvas = canvasRef.current
    const container = containerRef.current
    if (!canvas || !container || !data.bounds) return

    const { min, max } = data.bounds
    const cx = (min.x + max.x) * 0.5
    const cy = (min.y + max.y) * 0.5
    const cz = (min.z + max.z) * 0.5
    const spanX = max.x - min.x
    const spanY = max.y - min.y
    const spanZ = max.z - min.z
    const radius = Math.max(1e-3, Math.hypot(spanX, spanY, spanZ) * 0.5)

    const isDark =
      theme === 'dark' ||
      (theme === 'system' &&
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-color-scheme: dark)').matches)

    const project = (
      p: IgesPoint3D,
      width: number,
      height: number,
      yaw: number,
      pitch: number,
      zoom: number
    ): { x: number; y: number; z: number } => {
      // 归一化并居中（CAD Z-up -> 屏幕 Y-up 旋转）
      const nx = (p.x - cx) / radius
      const ny = (p.y - cy) / radius
      const nz = (p.z - cz) / radius

      // 绕 Z 轴水平旋转 (yaw)
      const cosY = Math.cos(yaw)
      const sinY = Math.sin(yaw)
      const rx = nx * cosY - ny * sinY
      const ry = nx * sinY + ny * cosY
      const rz = nz

      // 绕 X 轴俯仰旋转 (pitch)，使 Z 朝上
      const cosP = Math.cos(pitch)
      const sinP = Math.sin(pitch)
      const px = rx
      const py = rz * cosP - ry * sinP
      const pz = rz * sinP + ry * cosP

      const camDist = 3.2 / zoom
      const persp = 1.85 / Math.max(0.25, camDist - pz * 0.55)
      const scale = Math.min(width, height) * 0.42
      return {
        x: width * 0.5 + px * scale * persp,
        y: height * 0.5 - py * scale * persp,
        z: pz
      }
    }

    const render = () => {
      const rect = container.getBoundingClientRect()
      const cssW = Math.max(200, Math.floor(rect.width))
      const cssH = Math.max(200, Math.floor(rect.height))
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
        canvas.width = cssW * dpr
        canvas.height = cssH * dpr
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) return

      ctx.save()
      ctx.scale(dpr, dpr)

      // 背景渐变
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

      const { yaw, pitch, zoom } = camRef.current

      // 绘制 XY 平面参考网格（z = min.z）
      const gridStep = radius * 0.25
      const gridHalf = 4
      ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(100, 116, 139, 0.18)'
      ctx.lineWidth = 1
      ctx.beginPath()
      for (let i = -gridHalf; i <= gridHalf; i++) {
        const offset = i * gridStep
        const a = project(
          { x: cx - gridHalf * gridStep, y: cy + offset, z: min.z },
          cssW,
          cssH,
          yaw,
          pitch,
          zoom
        )
        const b = project(
          { x: cx + gridHalf * gridStep, y: cy + offset, z: min.z },
          cssW,
          cssH,
          yaw,
          pitch,
          zoom
        )
        ctx.moveTo(a.x, a.y)
        ctx.lineTo(b.x, b.y)

        const c = project(
          { x: cx + offset, y: cy - gridHalf * gridStep, z: min.z },
          cssW,
          cssH,
          yaw,
          pitch,
          zoom
        )
        const d = project(
          { x: cx + offset, y: cy + gridHalf * gridStep, z: min.z },
          cssW,
          cssH,
          yaw,
          pitch,
          zoom
        )
        ctx.moveTo(c.x, c.y)
        ctx.lineTo(d.x, d.y)
      }
      ctx.stroke()

      // 绘制全部 IGES 曲线
      const palette = isDark ? CURVE_PALETTE_DARK : CURVE_PALETTE_LIGHT
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'

      data.polylines.forEach((pl, idx) => {
        if (pl.points.length < 2) return
        const color = palette[idx % palette.length]
        ctx.strokeStyle = color
        ctx.lineWidth = 2.4
        ctx.beginPath()
        pl.points.forEach((pt, pi) => {
          const proj = project(pt, cssW, cssH, yaw, pitch, zoom)
          if (pi === 0) ctx.moveTo(proj.x, proj.y)
          else ctx.lineTo(proj.x, proj.y)
        })
        ctx.stroke()

        // 端点圆点标记
        const pStart = project(pl.points[0], cssW, cssH, yaw, pitch, zoom)
        const pEnd = project(pl.points[pl.points.length - 1], cssW, cssH, yaw, pitch, zoom)
        ctx.fillStyle = color
        ctx.beginPath()
        ctx.arc(pStart.x, pStart.y, 2.5, 0, Math.PI * 2)
        ctx.arc(pEnd.x, pEnd.y, 2.5, 0, Math.PI * 2)
        ctx.fill()
      })

      // 右下角简易 XYZ 坐标轴指示器
      const gizmoOrigin = { x: cssW - 44, y: cssH - 44 }
      const axisLen = 22
      const axes: Array<{ vec: [number, number, number]; color: string; label: string }> = [
        { vec: [1, 0, 0], color: '#ef4444', label: 'X' },
        { vec: [0, 1, 0], color: '#22c55e', label: 'Y' },
        { vec: [0, 0, 1], color: '#3b82f6', label: 'Z' }
      ]
      const cosY = Math.cos(yaw)
      const sinY = Math.sin(yaw)
      const cosP = Math.cos(pitch)
      const sinP = Math.sin(pitch)
      ctx.font = '10px ui-monospace, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      for (const axis of axes) {
        const [vx, vy, vz] = axis.vec
        const rx = vx * cosY - vy * sinY
        const ry = vx * sinY + vy * cosY
        const px = rx
        const py = vz * cosP - ry * sinP
        const ex = gizmoOrigin.x + px * axisLen
        const ey = gizmoOrigin.y - py * axisLen
        ctx.strokeStyle = axis.color
        ctx.lineWidth = 1.6
        ctx.beginPath()
        ctx.moveTo(gizmoOrigin.x, gizmoOrigin.y)
        ctx.lineTo(ex, ey)
        ctx.stroke()
        ctx.fillStyle = axis.color
        ctx.fillText(
          axis.label,
          gizmoOrigin.x + px * (axisLen + 9),
          gizmoOrigin.y - py * (axisLen + 9)
        )
      }

      ctx.restore()
    }

    const onPointerDown = (e: PointerEvent) => {
      camRef.current.dragging = true
      camRef.current.lastX = e.clientX
      camRef.current.lastY = e.clientY
      canvas.setPointerCapture(e.pointerId)
    }
    const onPointerMove = (e: PointerEvent) => {
      if (!camRef.current.dragging) return
      const dx = e.clientX - camRef.current.lastX
      const dy = e.clientY - camRef.current.lastY
      camRef.current.lastX = e.clientX
      camRef.current.lastY = e.clientY
      camRef.current.yaw += dx * 0.01
      camRef.current.pitch = Math.max(-1.45, Math.min(1.45, camRef.current.pitch + dy * 0.01))
      render()
    }
    const onPointerUp = (e: PointerEvent) => {
      camRef.current.dragging = false
      if (canvas.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId)
      }
    }
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.12 : 0.89
      camRef.current.zoom = Math.max(0.25, Math.min(6, camRef.current.zoom * factor))
      render()
    }
    const onDoubleClick = () => {
      camRef.current.yaw = -0.68
      camRef.current.pitch = 0.48
      camRef.current.zoom = 1.0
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
    void captureCanvasThumbnail(filePath, canvas)

    return () => {
      ro.disconnect()
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerup', onPointerUp)
      canvas.removeEventListener('pointercancel', onPointerUp)
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('dblclick', onDoubleClick)
    }
  }, [data, theme])

  const totalPoints = data.polylines.reduce((acc, pl) => acc + pl.points.length, 0)
  const sizeLabel = data.bounds
    ? `${(data.bounds.max.x - data.bounds.min.x).toFixed(1)} × ${(data.bounds.max.y - data.bounds.min.y).toFixed(1)} × ${(data.bounds.max.z - data.bounds.min.z).toFixed(1)}${data.units ? ` ${data.units}` : ''}`
    : '-'

  return (
    <div className="w-full h-full flex flex-col bg-background select-none">
      <div
        ref={containerRef}
        className="relative flex-1 min-h-0 w-full cursor-grab active:cursor-grabbing"
      >
        <canvas ref={canvasRef} className="block w-full h-full" />
        <div className="pointer-events-none absolute top-3 left-3 flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="px-2 py-0.5 rounded-md bg-background/85 backdrop-blur border border-border/60 font-mono font-medium text-foreground">
            {t('IGES 3D 线框')}
          </span>
          <span className="px-2 py-0.5 rounded-md bg-background/80 backdrop-blur border border-border/50 text-muted-foreground">
            {t('拖拽旋转 · 滚轮缩放 · 双击重置')}
          </span>
        </div>
      </div>

      <div className="shrink-0 grid grid-cols-2 sm:grid-cols-4 gap-px bg-border/50 border-t border-border/60 text-xs">
        <div className="bg-background/95 px-3.5 py-2">
          <div className="text-[11px] text-muted-foreground">{t('几何实体')}</div>
          <div className="font-semibold text-foreground mt-0.5">
            {data.polylines.length} {t('条曲线')} ({totalPoints} pts)
          </div>
        </div>
        <div className="bg-background/95 px-3.5 py-2">
          <div className="text-[11px] text-muted-foreground">{t('包络尺寸')}</div>
          <div
            className="font-semibold text-foreground mt-0.5 font-mono truncate"
            title={sizeLabel}
          >
            {sizeLabel}
          </div>
        </div>
        <div className="bg-background/95 px-3.5 py-2">
          <div className="text-[11px] text-muted-foreground">{t('来源软件')}</div>
          <div className="font-semibold text-foreground mt-0.5 truncate" title={data.sourceSystem}>
            {data.sourceSystem || 'IGES CAD'}
          </div>
        </div>
        <div className="bg-background/95 px-3.5 py-2">
          <div className="text-[11px] text-muted-foreground">{t('文件')}</div>
          <div className="font-semibold text-foreground mt-0.5 truncate" title={fileName}>
            {fileName}
          </div>
        </div>
      </div>
    </div>
  )
}
