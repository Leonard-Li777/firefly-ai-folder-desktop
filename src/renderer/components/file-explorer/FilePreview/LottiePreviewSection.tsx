/**
 * dotLottie (.lottie) 原生矢量动画预览组件
 * 解包 ZIP 中的 Lottie JSON 并在高 DPI Canvas 上实时播放，支持暂停/播放与帧进度条拖动。
 */

import React, { useEffect, useRef, useState } from 'react'
import { logger, LogCategory } from '@firefly/shared'
import { t } from '@app/languages'
import { Button } from '../../ui/button'
import { MaterialIcon, cn } from '../../../lib/utils'
import {
  parseDotLottieBuffer,
  renderLottieFrame,
  type DotLottieParseResult
} from '../../../lib/lottie-player'
import { formatPreviewFileSize } from './layout-utils'
import { TTSActionGroup } from '../../common/TTSActionGroup'
import {
  captureCanvasThumbnail,
  markThumbnailSnapshotStatus
} from '../../../lib/renderer-thumbnail-capture'

export interface LottiePreviewSectionProps {
  filePath: string
  fileName: string
  isPrivate: boolean
  multimodalContent?: string | null
  handleOpenExternal: () => void
  handleShowInFolder: () => void
}

export const LottiePreviewSection: React.FC<LottiePreviewSectionProps> = ({
  filePath,
  fileName,
  isPrivate,
  multimodalContent,
  handleOpenExternal,
  handleShowInFolder
}) => {
  const [parsed, setParsed] = useState<DotLottieParseResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState(true)
  const [currentFrame, setCurrentFrame] = useState(0)

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const frameRef = useRef(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setParsed(null)
    setPlaying(true)
    setCurrentFrame(0)
    frameRef.current = 0

    const loadLottie = async () => {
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
        const result = await parseDotLottieBuffer(bytes)
        if (cancelled) return
        if (!result) {
          throw new Error(t('无效或无法解码的 Lottie 动画文件'))
        }
        frameRef.current = result.animation.ip || 0
        setCurrentFrame(result.animation.ip || 0)
        setParsed(result)
      } catch (err) {
        if (cancelled) return
        logger.warn(LogCategory.RENDERER, '[LottiePreview] 解析 .lottie 失败:', err)
        const msg = err instanceof Error ? err.message : t('无法解析 Lottie 动画文件')
        setError(msg)
        markThumbnailSnapshotStatus('error', msg)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void loadLottie()
    return () => {
      cancelled = true
    }
  }, [filePath])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !parsed) return
    const anim = parsed.animation
    const ip = anim.ip || 0
    const op = Math.max(ip + 1, anim.op || 60)
    const fr = anim.fr > 0 ? anim.fr : 30

    canvas.width = Math.max(1, Math.round(anim.w || 512))
    canvas.height = Math.max(1, Math.round(anim.h || 512))
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    renderLottieFrame(ctx, anim, frameRef.current)
    captureCanvasThumbnail(filePath, canvas)
    if (!playing) return

    let rafId = 0
    let lastTs = performance.now()
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - lastTs) / 1000)
      lastTs = now
      let next = frameRef.current + dt * fr
      if (next >= op) next = ip + ((next - ip) % (op - ip))
      frameRef.current = next
      renderLottieFrame(ctx, anim, next)
      setCurrentFrame(Math.floor(next))
      rafId = requestAnimationFrame(tick)
    }

    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [parsed, playing])

  const handleScrub = (val: number) => {
    setPlaying(false)
    frameRef.current = val
    setCurrentFrame(Math.floor(val))
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (ctx && parsed) {
      renderLottieFrame(ctx, parsed.animation, val)
    }
  }

  if (loading) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-3 p-6 text-muted-foreground">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
        <p className="text-sm">{t('正在加载 Lottie 动画...')}</p>
      </div>
    )
  }

  if (error || !parsed) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-4 p-6 text-center">
        <div className="w-14 h-14 rounded-2xl bg-muted/70 border border-border/60 flex items-center justify-center">
          <MaterialIcon icon="animation" className="text-3xl text-muted-foreground" />
        </div>
        <div className="space-y-1 max-w-md">
          <p className="text-sm font-semibold text-foreground break-all">{fileName}</p>
          <p className="text-xs text-muted-foreground">{error}</p>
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

  const anim = parsed.animation
  const totalFrames = Math.max(1, Math.round((anim.op || 60) - (anim.ip || 0)))
  const durationSec = (totalFrames / (anim.fr || 30)).toFixed(1)

  return (
    <div
      className={cn(
        'w-full h-full overflow-y-auto p-5 flex flex-col items-center justify-center gap-4',
        isPrivate && 'ph-no-capture'
      )}
    >
      <div className="w-full max-w-4xl rounded-2xl border border-border/60 bg-muted/30 overflow-hidden">
        <div className="p-5 bg-muted/40 flex flex-col items-center gap-4">
          <canvas
            ref={canvasRef}
            className="max-w-full max-h-[58vh] w-auto h-auto rounded-xl border border-border/40 bg-white/95 dark:bg-slate-900/80 shadow-sm"
          />

          {/* 播放控制条 */}
          <div className="w-full max-w-md flex items-center gap-3 px-3 py-1.5 rounded-xl bg-background/85 border border-border/60">
            <button
              type="button"
              onClick={() => setPlaying(p => !p)}
              className="w-7 h-7 rounded-lg flex items-center justify-center bg-primary/10 hover:bg-primary/20 text-primary transition-colors"
              aria-label={playing ? t('暂停') : t('播放')}
            >
              <MaterialIcon icon={playing ? 'pause' : 'play_arrow'} className="text-base" />
            </button>
            <input
              type="range"
              min={anim.ip || 0}
              max={Math.max((anim.ip || 0) + 1, (anim.op || 60) - 1)}
              step={1}
              value={currentFrame}
              onChange={e => handleScrub(Number(e.target.value))}
              className="flex-1 accent-primary h-1.5 cursor-pointer"
            />
            <span className="text-[11px] font-mono text-muted-foreground min-w-[64px] text-right">
              {currentFrame} / {Math.round(anim.op || 60)}
            </span>
          </div>
        </div>

        {/* 元信息栏 */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-border/50 border-t border-border/50 text-xs">
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('画布尺寸')}</div>
            <div className="font-semibold text-foreground mt-0.5 font-mono">
              {anim.w} × {anim.h}
            </div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('帧率 / 时长')}</div>
            <div className="font-semibold text-foreground mt-0.5 font-mono">
              {anim.fr} fps · {durationSec}s
            </div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('动画图层')}</div>
            <div className="font-semibold text-foreground mt-0.5">
              {anim.layers?.length ?? 0} {t('层')}
            </div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('文件大小')}</div>
            <div className="font-semibold text-foreground mt-0.5">
              {formatPreviewFileSize(parsed.fileSize)}
            </div>
          </div>
        </div>
      </div>

      {multimodalContent && (
        <div className="w-full max-w-4xl px-4 py-3 bg-muted/40 rounded-lg border border-border/50 flex items-start justify-between gap-3">
          <p className="text-xs text-muted-foreground leading-relaxed whitespace-pre-wrap">
            {multimodalContent}
          </p>
          <TTSActionGroup
            text={multimodalContent}
            textId={`lottie-preview-${filePath}`}
            className="shrink-0"
          />
        </div>
      )}
    </div>
  )
}
