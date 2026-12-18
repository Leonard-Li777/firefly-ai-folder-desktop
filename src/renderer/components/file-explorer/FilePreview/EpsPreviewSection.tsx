/**
 * EPS (Encapsulated PostScript) 原生预览组件
 * 自动解码 Photoshop EPS 高清位图流或 XMP 内嵌缩略图并直接渲染图像；
 * 纯 PostScript 无内嵌图时展示结构化 DSC 元信息。
 */

import React, { useEffect, useRef, useState } from 'react'
import { logger, LogCategory } from '@firefly/shared'
import { t } from '@app/languages'
import { Button } from '../../ui/button'
import { MaterialIcon, cn } from '../../../lib/utils'
import { parseEpsBuffer, type EpsParseResult } from '../../../lib/eps-parser'
import { formatPreviewFileSize } from './layout-utils'
import { TTSActionGroup } from '../../common/TTSActionGroup'
import {
  captureCanvasThumbnail,
  markThumbnailSnapshotStatus
} from '../../../lib/renderer-thumbnail-capture'

export interface EpsPreviewSectionProps {
  filePath: string
  fileName: string
  isPrivate: boolean
  multimodalContent?: string | null
  handleOpenExternal: () => void
  handleShowInFolder: () => void
}

export const EpsPreviewSection: React.FC<EpsPreviewSectionProps> = ({
  filePath,
  fileName,
  isPrivate,
  multimodalContent,
  handleOpenExternal,
  handleShowInFolder
}) => {
  const [result, setResult] = useState<EpsParseResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setResult(null)

    const loadEps = async () => {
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
        const parsed = parseEpsBuffer(bytes)
        if (cancelled) return
        setResult(parsed)
      } catch (err) {
        if (cancelled) return
        logger.warn(LogCategory.RENDERER, '[EpsPreview] 解析 .eps 文件失败:', err)
        const msg = err instanceof Error ? err.message : t('无法解析 EPS 文件')
        setError(msg)
        markThumbnailSnapshotStatus('error', msg)
      } finally {
        if (!cancelled) {
          setLoading(false)
        }
      }
    }

    void loadEps()
    return () => {
      cancelled = true
    }
  }, [filePath])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!result || !canvas) return
    const raster = result.raster
    const vectorLayers = result.vectorLayers
    if (!raster && vectorLayers.length === 0) return

    const width =
      raster?.width ??
      (result.boundingBox
        ? Math.max(1, Math.round(result.boundingBox[2] - result.boundingBox[0]))
        : 500)
    const height =
      raster?.height ??
      (result.boundingBox
        ? Math.max(1, Math.round(result.boundingBox[3] - result.boundingBox[1]))
        : 500)

    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    if (raster) {
      const imageData = new ImageData(
        new Uint8ClampedArray(raster.rgba),
        raster.width,
        raster.height
      )
      ctx.putImageData(imageData, 0, 0)
    } else {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, width, height)
    }

    for (const layer of vectorLayers) {
      ctx.fillStyle = layer.fillCss
      ctx.fill(new Path2D(layer.pathData))
    }
    captureCanvasThumbnail(filePath, canvas)
  }, [result, filePath])

  if (loading) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-3 p-6 text-muted-foreground">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
        <p className="text-sm">{t('正在解析 EPS 图像...')}</p>
      </div>
    )
  }

  if (error || !result) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-4 p-6 text-center">
        <div className="w-14 h-14 rounded-2xl bg-muted/70 border border-border/60 flex items-center justify-center">
          <MaterialIcon icon="image" className="text-3xl text-muted-foreground" />
        </div>
        <div className="space-y-1 max-w-md">
          <p className="text-sm font-semibold text-foreground break-all">{fileName}</p>
          <p className="text-xs text-muted-foreground">
            {error || t('无法解析该 EPS 文件，建议使用外部默认应用打开查看。')}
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

  const hasCanvas = Boolean(result.raster || result.vectorLayers.length > 0)
  const hasVisual = Boolean(hasCanvas || result.xmpThumbnailDataUrl)
  const bbLabel = result.boundingBox
    ? `${Math.round(result.boundingBox[2] - result.boundingBox[0])} × ${Math.round(result.boundingBox[3] - result.boundingBox[1])} pt`
    : '-'

  return (
    <div
      className={cn(
        'w-full h-full overflow-y-auto p-5 flex flex-col items-center justify-center gap-4',
        isPrivate && 'ph-no-capture'
      )}
    >
      <div className="w-full max-w-4xl rounded-2xl border border-border/60 bg-muted/30 overflow-hidden">
        {hasCanvas ? (
          <div className="flex flex-col items-center justify-center p-5 bg-muted/40">
            <canvas
              ref={canvasRef}
              className="max-w-full max-h-[68vh] w-auto h-auto rounded-lg shadow-sm border border-border/40 bg-white"
            />
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2 text-[11px] text-muted-foreground">
              <span className="px-2 py-0.5 rounded-md bg-background/80 border border-border/60 font-mono font-medium">
                .EPS
              </span>
              {result.raster && (
                <span className="font-mono">
                  {result.raster.width} × {result.raster.height}
                </span>
              )}
              {result.colorMode && <span>· {result.colorMode}</span>}
              {result.vectorLayers.length > 0 && (
                <span>
                  · {result.vectorLayers.length} {t('个矢量图层')}
                </span>
              )}
              <span>· {formatPreviewFileSize(result.fileSize)}</span>
            </div>
          </div>
        ) : result.xmpThumbnailDataUrl ? (
          <div className="flex flex-col items-center justify-center p-5 bg-muted/40">
            <img
              src={result.xmpThumbnailDataUrl}
              alt={fileName}
              className="max-w-full max-h-[68vh] w-auto h-auto object-contain rounded-lg shadow-sm"
            />
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2 text-[11px] text-muted-foreground">
              <span className="px-2 py-0.5 rounded-md bg-background/80 border border-border/60 font-mono font-medium">
                .EPS
              </span>
              <span>{t('内嵌代表图预览')}</span>
              <span>· {formatPreviewFileSize(result.fileSize)}</span>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-9 px-6 text-center gap-2.5">
            <div className="w-14 h-14 rounded-2xl bg-muted/70 border border-border/60 flex items-center justify-center">
              <MaterialIcon icon="polyline" className="text-3xl text-muted-foreground" />
            </div>
            <p className="text-sm font-semibold text-foreground">{fileName}</p>
            <p className="text-xs text-muted-foreground max-w-md">
              {t('该纯 PostScript EPS 文件未内嵌位图预览，以下为文件元信息。')}
            </p>
            <div className="flex items-center gap-2.5 pt-2">
              <Button
                onClick={handleOpenExternal}
                variant="outline"
                size="sm"
                className="rounded-xl"
              >
                <MaterialIcon icon="open_in_new" className="mr-1.5 text-sm" />
                {t('用系统默认程序打开')}
              </Button>
              <Button
                onClick={handleShowInFolder}
                variant="outline"
                size="sm"
                className="rounded-xl"
              >
                <MaterialIcon icon="folder_open" className="mr-1.5 text-sm" />
                {t('在文件夹中定位')}
              </Button>
            </div>
          </div>
        )}

        {/* 元信息栏 */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-border/50 border-t border-border/50 text-xs">
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('创建软件')}</div>
            <div className="font-semibold text-foreground mt-0.5 truncate" title={result.creator}>
              {result.creator?.split('[')[0]?.trim() || 'PostScript'}
            </div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('画板尺寸')}</div>
            <div className="font-semibold text-foreground mt-0.5">{bbLabel}</div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('色彩模式')}</div>
            <div className="font-semibold text-foreground mt-0.5">
              {result.colorMode || 'Vector'}
            </div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('文件大小')}</div>
            <div className="font-semibold text-foreground mt-0.5">
              {formatPreviewFileSize(result.fileSize)}
            </div>
          </div>
        </div>
      </div>

      {hasVisual && multimodalContent && (
        <div
          className={cn(
            'w-full max-w-2xl px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0',
            isPrivate && 'ph-mask'
          )}
        >
          <div className="flex items-center justify-between flex-wrap gap-1.5 mb-1.5">
            <p className="text-[11px] text-muted-foreground font-medium">{t('多模态描述')}</p>
            <TTSActionGroup
              text={multimodalContent}
              textId={`eps-multimodal-${filePath}`}
              filePath={filePath}
              fieldName="multimodalContent"
              defaultFileName={`${fileName}-description.wav`}
              compact
            />
          </div>
          <p className="text-xs text-foreground/80 whitespace-pre-wrap break-words leading-relaxed">
            {multimodalContent}
          </p>
        </div>
      )}
    </div>
  )
}
