/**
 * 专业设计 / 相机 RAW / 游戏纹理与像素画内置代表图预览组件
 * 依托 Omni Tier 0（内嵌预览提取）与 Tier 1（纯 Rust 原生解码）经 preview:get-design-cover
 * 获取高清 WebP 代表图；无内嵌预览时提供友好降级与外部默认应用打开入口。
 */

import React, { useEffect, useRef, useState } from 'react'
import { logger, LogCategory } from '@firefly/shared'
import { t } from '@app/languages'
import { Button } from '../../ui/button'
import { MaterialIcon, cn } from '../../../lib/utils'
import { TTSActionGroup } from '../../common/TTSActionGroup'
import { extractCdrThumbnailFromBuffer } from '../../../lib/cdr-thumbnail-extractor'
import { extractInddXmpMetadata, type InddXmpMetadata } from '../../../lib/indd-xmp-parser'
import { extractRawEmbeddedJpegFromBuffer } from '../../../lib/raw-jpeg-extractor'
import { decodeKtx2Buffer, type Ktx2DecodeResult } from '../../../lib/ktx2-decoder'
import { saveDataUrlThumbnail } from '../../../lib/renderer-thumbnail-capture'
import { formatPreviewFileSize } from './layout-utils'

const CAMERA_RAW_EXTENSIONS = new Set(['RAF', 'CR2', 'CR3', 'DNG', 'ARW', 'NEF', 'RW2', 'ORF'])

export interface DesignCoverPreviewSectionProps {
  filePath: string
  fileName: string
  extension: string
  isPrivate: boolean
  multimodalContent?: string | null
  handleOpenExternal: () => void
  handleShowInFolder: () => void
}

export const DesignCoverPreviewSection: React.FC<DesignCoverPreviewSectionProps> = ({
  filePath,
  fileName,
  extension,
  isPrivate,
  multimodalContent,
  handleOpenExternal,
  handleShowInFolder
}) => {
  const [dataUrl, setDataUrl] = useState<string | null>(null)
  const [inddMeta, setInddMeta] = useState<InddXmpMetadata | null>(null)
  const [ktx2Data, setKtx2Data] = useState<Ktx2DecodeResult | null>(null)
  const [ktx2LayerIdx, setKtx2LayerIdx] = useState(0)
  const ktx2CanvasRef = useRef<HTMLCanvasElement>(null)
  const [loading, setLoading] = useState(true)
  const [failureReason, setFailureReason] = useState<string | null>(null)
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null)

  const extLabel = (extension || '').replace(/^\./, '').toUpperCase() || 'DESIGN'

  useEffect(() => {
    let cancelled = false
    let objectUrlToRevoke: string | null = null
    setLoading(true)
    setDataUrl(null)
    setInddMeta(null)
    setKtx2Data(null)
    setKtx2LayerIdx(0)
    setFailureReason(null)
    setNaturalSize(null)

    const tryLocalFallback = async (): Promise<boolean> => {
      const isCameraRaw = CAMERA_RAW_EXTENSIONS.has(extLabel)
      if (
        (extLabel !== 'CDR' && extLabel !== 'INDD' && extLabel !== 'KTX2' && !isCameraRaw) ||
        !window.electronAPI?.utils?.readFileBuffer
      ) {
        return false
      }
      try {
        const raw = await window.electronAPI.utils.readFileBuffer(filePath)
        if (cancelled) return false
        const bytes =
          raw instanceof Uint8Array
            ? new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength))
            : new Uint8Array(raw as ArrayBuffer)

        if (extLabel === 'CDR') {
          const extracted = await extractCdrThumbnailFromBuffer(bytes)
          if (cancelled || !extracted) return false
          const blob = new Blob([extracted.bytes as unknown as BlobPart], {
            type: extracted.mimeType
          })
          const url = URL.createObjectURL(blob)
          objectUrlToRevoke = url
          setDataUrl(url)
          return true
        }

        if (isCameraRaw) {
          const extracted = extractRawEmbeddedJpegFromBuffer(bytes, extLabel)
          if (cancelled || !extracted) return false
          const blob = new Blob([extracted.bytes as unknown as BlobPart], {
            type: extracted.mimeType
          })
          const url = URL.createObjectURL(blob)
          objectUrlToRevoke = url
          setDataUrl(url)
          return true
        }

        if (extLabel === 'KTX2') {
          const decoded = await decodeKtx2Buffer(bytes)
          if (cancelled || !decoded) return false
          setKtx2Data(decoded)
          setKtx2LayerIdx(0)
          if (decoded.layers[0]?.dataUrl) {
            void saveDataUrlThumbnail(filePath, decoded.layers[0].dataUrl)
          }
          return true
        }

        if (extLabel === 'INDD') {
          const meta = extractInddXmpMetadata(bytes)
          if (cancelled || !meta) return false
          if (meta.thumbnailDataUrl) {
            setDataUrl(meta.thumbnailDataUrl)
            return true
          }
          setInddMeta(meta)
          return true
        }
        return false
      } catch (fallbackErr) {
        logger.warn(
          LogCategory.RENDERER,
          `[DesignCoverPreview] 本地降级解码失败 (${extLabel}):`,
          fallbackErr
        )
        return false
      }
    }

    const loadCover = async () => {
      try {
        const getDesignCover = window.electronAPI?.preview?.getDesignCover
        if (typeof getDesignCover === 'function') {
          const res = await getDesignCover(filePath)
          if (cancelled) return

          if (res?.success && res.dataUrl) {
            setDataUrl(res.dataUrl)
            return
          }
          if (await tryLocalFallback()) return
          if (!cancelled) {
            setFailureReason(res?.reason || 'no_cover')
          }
          return
        }

        if (await tryLocalFallback()) return
        if (!cancelled) {
          setFailureReason('unavailable')
        }
      } catch (err) {
        if (cancelled) return
        if (await tryLocalFallback()) return
        logger.warn(LogCategory.RENDERER, '[DesignCoverPreview] 获取设计文件代表图失败:', err)
        setFailureReason('error')
      } finally {
        if (!cancelled) {
          setLoading(false)
        }
      }
    }

    void loadCover()
    return () => {
      cancelled = true
      if (objectUrlToRevoke) {
        URL.revokeObjectURL(objectUrlToRevoke)
      }
    }
  }, [filePath, extLabel])

  useEffect(() => {
    if (loading) return
    const canvas = ktx2CanvasRef.current
    if (!canvas || !ktx2Data) return
    const layer = ktx2Data.layers[ktx2LayerIdx] || ktx2Data.layers[0]
    if (!layer || layer.dataUrl) return
    canvas.width = layer.width
    canvas.height = layer.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const imageData = new ImageData(new Uint8ClampedArray(layer.rgba), layer.width, layer.height)
    ctx.putImageData(imageData, 0, 0)
  }, [ktx2Data, ktx2LayerIdx, loading])

  if (loading) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-3 p-6 text-muted-foreground">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
        <p className="text-sm">{t('正在生成设计文件预览...')}</p>
      </div>
    )
  }

  return (
    <div
      className={cn(
        'w-full h-full overflow-y-auto p-5 flex flex-col items-center justify-center gap-4',
        isPrivate && 'ph-no-capture'
      )}
    >
      {dataUrl ? (
        <div className="w-full max-w-4xl flex flex-col items-center gap-3">
          <div className="relative w-full flex flex-col items-center justify-center rounded-2xl border border-border/60 bg-muted/30 p-4 overflow-hidden">
            <img
              src={dataUrl}
              alt={fileName}
              className="max-w-full max-h-[70vh] w-auto h-auto object-contain rounded-lg shadow-sm"
              onLoad={e => {
                const { naturalWidth, naturalHeight } = e.currentTarget
                if (naturalWidth > 0 && naturalHeight > 0) {
                  setNaturalSize({ width: naturalWidth, height: naturalHeight })
                }
              }}
              onError={() => {
                setDataUrl(null)
                setFailureReason('decode_error')
              }}
            />
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2 text-[11px] text-muted-foreground">
              <span className="px-2 py-0.5 rounded-md bg-background/80 border border-border/60 font-mono font-medium">
                .{extLabel}
              </span>
              <span>{t('高清代表图预览')}</span>
              {naturalSize && (
                <span className="font-mono">
                  {naturalSize.width} × {naturalSize.height}
                </span>
              )}
            </div>
          </div>
        </div>
      ) : ktx2Data ? (
        <div className="w-full max-w-4xl flex flex-col items-center gap-3">
          <div className="relative w-full flex flex-col items-center justify-center rounded-2xl border border-border/60 bg-muted/30 p-4 overflow-hidden">
            {ktx2Data.layers[ktx2LayerIdx]?.dataUrl ? (
              <img
                src={ktx2Data.layers[ktx2LayerIdx].dataUrl}
                alt={`${fileName} (Layer ${ktx2LayerIdx + 1})`}
                className="max-w-full max-h-[66vh] w-auto h-auto object-contain rounded-lg shadow-sm border border-border/40 bg-slate-950/90"
              />
            ) : (
              <canvas
                ref={ktx2CanvasRef}
                className="max-w-full max-h-[66vh] w-auto h-auto rounded-lg shadow-sm border border-border/40 bg-slate-950/90"
              />
            )}
            {ktx2Data.layers.length > 1 && (
              <div className="mt-3 flex items-center gap-2 text-xs">
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 rounded-lg"
                  onClick={() =>
                    setKtx2LayerIdx(i => (i - 1 + ktx2Data.layers.length) % ktx2Data.layers.length)
                  }
                >
                  <MaterialIcon icon="chevron_left" className="text-sm" />
                </Button>
                <span className="font-mono text-muted-foreground px-1">
                  Layer {ktx2LayerIdx + 1} / {ktx2Data.layers.length}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 rounded-lg"
                  onClick={() => setKtx2LayerIdx(i => (i + 1) % ktx2Data.layers.length)}
                >
                  <MaterialIcon icon="chevron_right" className="text-sm" />
                </Button>
              </div>
            )}
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2 text-[11px] text-muted-foreground">
              <span className="px-2 py-0.5 rounded-md bg-background/80 border border-border/60 font-mono font-medium">
                .KTX2
              </span>
              <span className="font-mono">
                {ktx2Data.width} × {ktx2Data.height}
              </span>
              <span>· {ktx2Data.isUastc ? 'Basis UASTC' : 'Basis ETC1S'}</span>
              {ktx2Data.layerCount > 1 && <span>· {ktx2Data.layerCount} Layers</span>}
            </div>
          </div>
        </div>
      ) : inddMeta ? (
        <div className="w-full max-w-2xl rounded-2xl border border-border/60 bg-muted/30 overflow-hidden">
          <div className="flex flex-col items-center justify-center py-8 px-6 text-center gap-2.5">
            <div className="w-14 h-14 rounded-2xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center">
              <MaterialIcon icon="auto_stories" className="text-3xl text-rose-500" />
            </div>
            <div className="space-y-1">
              <div className="text-sm font-semibold text-foreground">
                {inddMeta.creatorTool || 'Adobe InDesign'} {t('排版文档')}
              </div>
              <p className="text-xs text-muted-foreground max-w-md">
                {t('该 .indd 文件保存时未勾选内嵌预览图，以下为解析出的文档元数据与色板信息。')}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-border/50 border-t border-border/50 text-xs">
            <div className="bg-background/90 px-3.5 py-2.5">
              <div className="text-[11px] text-muted-foreground">{t('创建软件')}</div>
              <div
                className="font-semibold text-foreground mt-0.5 truncate"
                title={inddMeta.creatorTool}
              >
                {inddMeta.creatorTool || 'Adobe InDesign'}
              </div>
            </div>
            <div className="bg-background/90 px-3.5 py-2.5">
              <div className="text-[11px] text-muted-foreground">{t('最后修改')}</div>
              <div className="font-semibold text-foreground mt-0.5">
                {inddMeta.modifyDate ? inddMeta.modifyDate.slice(0, 10) : '-'}
              </div>
            </div>
            <div className="bg-background/90 px-3.5 py-2.5">
              <div className="text-[11px] text-muted-foreground">{t('文档色板')}</div>
              <div className="font-semibold text-foreground mt-0.5">
                {inddMeta.swatches.length} {t('种色板')}
              </div>
            </div>
            <div className="bg-background/90 px-3.5 py-2.5">
              <div className="text-[11px] text-muted-foreground">{t('文件大小')}</div>
              <div className="font-semibold text-foreground mt-0.5">
                {formatPreviewFileSize(inddMeta.fileSize)}
              </div>
            </div>
          </div>

          {inddMeta.swatches.length > 0 && (
            <div className="p-4 border-t border-border/50 bg-background/60 space-y-2.5">
              <div className="text-xs font-medium text-foreground">{t('文档色板')}</div>
              <div className="flex flex-wrap gap-2">
                {inddMeta.swatches.map((sw, idx) => (
                  <div
                    key={`${sw.name}_${idx}`}
                    className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-border/60 bg-background text-xs"
                  >
                    <span
                      className="w-3.5 h-3.5 rounded-sm border border-black/15 shrink-0"
                      style={{ backgroundColor: sw.css }}
                    />
                    <span className="font-medium text-foreground">{sw.name}</span>
                    <span className="text-[10px] font-mono text-muted-foreground">{sw.detail}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {inddMeta.fonts.length > 0 && (
            <div className="px-4 py-3 border-t border-border/50 bg-background/40 text-xs text-muted-foreground">
              <span className="font-medium text-foreground mr-2">{t('使用字体')}:</span>
              <span>{inddMeta.fonts.join(', ')}</span>
            </div>
          )}
        </div>
      ) : (
        <div className="w-full max-w-md flex flex-col items-center justify-center gap-4 p-6 text-center rounded-2xl border border-border/60 bg-muted/20">
          <div className="w-14 h-14 rounded-2xl bg-muted/70 border border-border/60 flex items-center justify-center">
            <MaterialIcon icon="palette" className="text-3xl text-muted-foreground" />
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-semibold text-foreground break-all">{fileName}</p>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {failureReason === 'not_found'
                ? t('文件不存在或无法访问。')
                : t('该设计文件未内嵌预览图或暂不支持直接解码，建议使用外部默认应用打开查看。')}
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
      )}

      {multimodalContent && (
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
              textId={`design-multimodal-${filePath}`}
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
