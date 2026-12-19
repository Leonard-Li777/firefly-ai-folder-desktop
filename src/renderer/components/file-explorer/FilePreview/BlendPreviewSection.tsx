/**
 * Blender (.blend / .blend1) 原生预览组件
 * 解析并展示内嵌 TEST 缩略图、Blender 版本、架构/压缩参数与场景 DNA 块摘要。
 */

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { logger, LogCategory } from '@firefly/shared'
import { t } from '@app/languages'
import { Button } from '../../ui/button'
import { MaterialIcon, cn } from '../../../lib/utils'
import {
  parseBlendBuffer,
  type BlendBlockCounts,
  type BlendParseResult
} from '../../../lib/blend-parser'
import { formatPreviewFileSize } from './layout-utils'
import { BlendViewport3D } from './BlendViewport3D'
import {
  captureCanvasThumbnail,
  markThumbnailSnapshotStatus
} from '../../../lib/renderer-thumbnail-capture'

export interface BlendPreviewSectionProps {
  filePath: string
  fileName: string
  isPrivate: boolean
  multimodalContent?: string | null
  handleOpenExternal: () => void
  handleShowInFolder: () => void
}

const BLOCK_ITEMS: Array<{
  key: keyof BlendBlockCounts
  getLabel: () => string
  icon: string
}> = [
  { key: 'SC', getLabel: () => t('场景'), icon: 'landscape' },
  { key: 'OB', getLabel: () => t('物体'), icon: 'category' },
  { key: 'ME', getLabel: () => t('网格'), icon: 'polyline' },
  { key: 'MA', getLabel: () => t('材质'), icon: 'palette' },
  { key: 'TE', getLabel: () => t('纹理'), icon: 'texture' },
  { key: 'CA', getLabel: () => t('相机'), icon: 'videocam' },
  { key: 'LA', getLabel: () => t('灯光'), icon: 'light_mode' },
  { key: 'WO', getLabel: () => t('世界'), icon: 'public' },
  { key: 'IM', getLabel: () => t('图像'), icon: 'image' },
  { key: 'AR', getLabel: () => t('骨骼'), icon: 'accessibility_new' },
  { key: 'GR', getLabel: () => t('集合'), icon: 'workspaces' },
  { key: 'TX', getLabel: () => t('脚本'), icon: 'description' }
]

export const BlendPreviewSection: React.FC<BlendPreviewSectionProps> = ({
  filePath,
  fileName,
  isPrivate,
  multimodalContent,
  handleOpenExternal,
  handleShowInFolder
}) => {
  const [result, setResult] = useState<BlendParseResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setResult(null)

    const loadBlend = async () => {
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
        const parsed = await parseBlendBuffer(bytes)
        if (cancelled) return
        setResult(parsed)
      } catch (err) {
        if (cancelled) return
        logger.warn(LogCategory.RENDERER, '[BlendPreview] 解析 .blend 文件失败:', err)
        const msg = err instanceof Error ? err.message : t('无法解析 Blender 文件')
        setError(msg)
        markThumbnailSnapshotStatus('error', msg)
      } finally {
        if (!cancelled) {
          setLoading(false)
        }
      }
    }

    void loadBlend()
    return () => {
      cancelled = true
    }
  }, [filePath])

  useEffect(() => {
    const thumb = result?.thumbnail
    const canvas = canvasRef.current
    if (!thumb || !canvas) return
    canvas.width = thumb.width
    canvas.height = thumb.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const imageData = new ImageData(new Uint8ClampedArray(thumb.rgba), thumb.width, thumb.height)
    ctx.putImageData(imageData, 0, 0)
    void captureCanvasThumbnail(filePath, canvas)
  }, [result, filePath])

  const nonZeroBlocks = useMemo(() => {
    if (!result) return []
    return BLOCK_ITEMS.filter(item => result.blockCounts[item.key] > 0)
  }, [result])

  if (loading) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-3 p-6 text-muted-foreground">
        <MaterialIcon icon="view_in_ar" className="text-4xl animate-pulse text-primary/70" />
        <p className="text-sm">{t('正在解析 Blender 场景文件...')}</p>
      </div>
    )
  }

  if (error || !result) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-4 p-6 text-center">
        <div className="w-14 h-14 rounded-2xl bg-muted/70 border border-border/60 flex items-center justify-center">
          <MaterialIcon icon="view_in_ar" className="text-3xl text-muted-foreground" />
        </div>
        <div className="space-y-1 max-w-md">
          <p className="text-sm font-semibold text-foreground">{fileName}</p>
          <p className="text-xs text-muted-foreground">
            {error || t('无法解析该 Blender 文件内容，建议使用外部默认应用打开查看。')}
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

  const compressionLabel =
    result.compression === 'gzip' ? 'Gzip' : result.compression === 'zstd' ? 'Zstd' : t('未压缩')

  const endianLabel = result.endianness === 'little' ? 'Little-Endian' : 'Big-Endian'

  return (
    <div
      className={cn(
        'w-full h-full overflow-y-auto p-5 flex flex-col items-center gap-5',
        isPrivate && 'ph-no-capture'
      )}
    >
      {/* 3D 交互视口 / 缩略图 / 无缩略图卡片 */}
      <div className="w-full max-w-2xl rounded-2xl border border-border/60 bg-muted/30 overflow-hidden">
        {result.scene3d ? (
          <BlendViewport3D scene={result.scene3d} filePath={filePath} />
        ) : result.thumbnail ? (
          <div className="relative flex flex-col items-center justify-center p-6 bg-muted/40">
            <canvas
              ref={canvasRef}
              className="max-w-full max-h-[360px] w-auto h-auto rounded-lg shadow-sm border border-border/40 bg-background/60"
              style={{ imageRendering: result.thumbnail.width <= 128 ? 'auto' : 'auto' }}
            />
            <span className="mt-3 text-[11px] font-mono text-muted-foreground">
              {t('内嵌预览缩略图')} · {result.thumbnail.width} × {result.thumbnail.height}
            </span>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-9 px-6 text-center gap-2.5">
            <div className="w-14 h-14 rounded-2xl bg-primary/10 border border-primary/20 flex items-center justify-center">
              <MaterialIcon icon="view_in_ar" className="text-3xl text-primary" />
            </div>
            <div className="space-y-1">
              <div className="text-sm font-semibold text-foreground">
                Blender {result.version} {t('场景文件')}
              </div>
              <p className="text-xs text-muted-foreground max-w-md">
                {result.notice
                  ? result.notice
                  : t('该 .blend 文件未内嵌预览缩略图，以下为解析出的工程结构与场景摘要。')}
              </p>
            </div>
          </div>
        )}

        {/* 基础技术参数条 */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-border/50 border-t border-border/50 text-xs">
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('Blender 版本')}</div>
            <div className="font-semibold text-foreground mt-0.5">v{result.version}</div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('架构 / 字节序')}</div>
            <div className="font-semibold text-foreground mt-0.5">
              {result.pointerSize}-bit · {endianLabel}
            </div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('压缩方式')}</div>
            <div className="font-semibold text-foreground mt-0.5">{compressionLabel}</div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('文件大小')}</div>
            <div className="font-semibold text-foreground mt-0.5">
              {formatPreviewFileSize(result.compressedSize)}
              {result.compression !== 'none' && result.decompressedSize > result.compressedSize
                ? ` → ${formatPreviewFileSize(result.decompressedSize)}`
                : ''}
            </div>
          </div>
        </div>
      </div>

      {/* DNA 场景结构统计 */}
      {nonZeroBlocks.length > 0 && (
        <div className="w-full max-w-2xl space-y-2.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground px-0.5">
            <span className="font-medium text-foreground">{t('场景结构摘要')}</span>
            <span>
              {t('共 {count} 个数据块', { count: result.totalBlocks })}
              {result.truncated ? ` (${t('已按内存上限截断')})` : ''}
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            {nonZeroBlocks.map(item => (
              <div
                key={item.key}
                className="flex items-center justify-between px-3 py-2.5 rounded-xl border border-border/60 bg-muted/25"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <MaterialIcon
                    icon={item.icon}
                    className="text-base text-muted-foreground shrink-0"
                  />
                  <span className="text-xs text-foreground truncate">{item.getLabel()}</span>
                </div>
                <span className="text-xs font-mono font-semibold text-primary ml-2">
                  {result.blockCounts[item.key]}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 多模态 AI 描述（若有） */}
      {multimodalContent && (
        <div className="w-full max-w-2xl px-4 py-3 rounded-xl border border-border/50 bg-muted/35 text-xs text-foreground/90 whitespace-pre-wrap leading-relaxed">
          {multimodalContent}
        </div>
      )}
    </div>
  )
}
