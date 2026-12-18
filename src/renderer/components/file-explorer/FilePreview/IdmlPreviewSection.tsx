/**
 * Adobe InDesign IDML (.idml) 原生矢量排版预览组件
 * 解析 IDML ZIP 容器内的页面尺寸、页边距、矢量图形与 Story 富文本，
 * 通过高清 SVG 画布直接还原排版布局，并展示文档元信息与字体列表。
 */

import React, { useEffect, useRef, useState } from 'react'
import { logger, LogCategory } from '@firefly/shared'
import { t } from '@app/languages'
import { Button } from '../../ui/button'
import { MaterialIcon, cn } from '../../../lib/utils'
import { parseIdmlBuffer, type IdmlDocument } from '../../../lib/idml-parser'
import { TTSActionGroup } from '../../common/TTSActionGroup'
import {
  captureSvgThumbnail,
  markThumbnailSnapshotStatus
} from '../../../lib/renderer-thumbnail-capture'

export interface IdmlPreviewSectionProps {
  filePath: string
  fileName: string
  isPrivate: boolean
  multimodalContent?: string | null
  handleOpenExternal: () => void
  handleShowInFolder: () => void
}

function ptToMm(pt: number): string {
  return (pt * 0.352778).toFixed(1)
}

function mapFontWeight(fontStyle?: string): number {
  if (!fontStyle) return 400
  const lower = fontStyle.toLowerCase()
  if (lower.includes('thin') || lower.includes('hairline')) return 200
  if (lower.includes('light')) return 300
  if (lower.includes('medium')) return 500
  if (lower.includes('semibold') || lower.includes('demi')) return 600
  if (lower.includes('bold') || lower.includes('heavy') || lower.includes('black')) return 700
  return 400
}

export const IdmlPreviewSection: React.FC<IdmlPreviewSectionProps> = ({
  filePath,
  fileName,
  isPrivate,
  multimodalContent,
  handleOpenExternal,
  handleShowInFolder
}) => {
  const [doc, setDoc] = useState<IdmlDocument | null>(null)
  const [pageIndex, setPageIndex] = useState(0)
  const [showGuides, setShowGuides] = useState(true)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const svgRef = useRef<SVGSVGElement>(null)

  useEffect(() => {
    if (!doc || pageIndex !== 0 || !svgRef.current) return
    captureSvgThumbnail(filePath, svgRef.current, '#ffffff')
  }, [doc, pageIndex, filePath])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setDoc(null)
    setPageIndex(0)

    const loadIdml = async () => {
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
        const parsed = await parseIdmlBuffer(bytes)
        if (cancelled) return
        setDoc(parsed)
      } catch (err) {
        if (cancelled) return
        logger.warn(LogCategory.RENDERER, '[IdmlPreview] 解析 .idml 文件失败:', err)
        const msg = err instanceof Error ? err.message : t('无法解析 InDesign IDML 文件')
        setError(msg)
        markThumbnailSnapshotStatus('error', msg)
      } finally {
        if (!cancelled) {
          setLoading(false)
        }
      }
    }

    void loadIdml()
    return () => {
      cancelled = true
    }
  }, [filePath])

  if (loading) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-3 p-6 text-muted-foreground">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
        <p className="text-sm">{t('正在解析 InDesign 排版文档...')}</p>
      </div>
    )
  }

  if (error || !doc || doc.pages.length === 0) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-4 p-6 text-center">
        <div className="w-14 h-14 rounded-2xl bg-muted/70 border border-border/60 flex items-center justify-center">
          <MaterialIcon icon="description" className="text-3xl text-muted-foreground" />
        </div>
        <div className="space-y-1 max-w-md">
          <p className="text-sm font-semibold text-foreground break-all">{fileName}</p>
          <p className="text-xs text-muted-foreground">
            {error || t('未能从该 IDML 文档中解析出页面内容，建议使用外部默认应用打开查看。')}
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

  const activePage = doc.pages[Math.min(pageIndex, doc.pages.length - 1)]

  return (
    <div
      className={cn(
        'w-full h-full overflow-y-auto p-5 flex flex-col items-center gap-5',
        isPrivate && 'ph-no-capture'
      )}
    >
      {/* 矢量画布卡片 */}
      <div className="w-full max-w-3xl rounded-2xl border border-border/60 bg-muted/30 overflow-hidden">
        {/* 顶部工具条 */}
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-border/50 bg-background/70 text-xs">
          <div className="flex items-center gap-2 text-muted-foreground">
            <span className="px-2 py-0.5 rounded bg-primary/10 text-primary font-mono font-semibold text-[11px]">
              IDML
            </span>
            <span>
              {t('第 {current} / {total} 页', {
                current: pageIndex + 1,
                total: doc.pages.length
              })}
            </span>
            <span className="text-muted-foreground/60">·</span>
            <span className="font-mono">
              {Math.round(activePage.widthPt)} × {Math.round(activePage.heightPt)} pt (
              {ptToMm(activePage.widthPt)} × {ptToMm(activePage.heightPt)} mm)
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {doc.pages.length > 1 && (
              <>
                <button
                  type="button"
                  disabled={pageIndex <= 0}
                  onClick={() => setPageIndex(i => Math.max(0, i - 1))}
                  className="px-2 py-1 rounded border border-border/60 hover:bg-muted disabled:opacity-40 cursor-pointer"
                >
                  {t('上一页')}
                </button>
                <button
                  type="button"
                  disabled={pageIndex >= doc.pages.length - 1}
                  onClick={() => setPageIndex(i => Math.min(doc.pages.length - 1, i + 1))}
                  className="px-2 py-1 rounded border border-border/60 hover:bg-muted disabled:opacity-40 cursor-pointer"
                >
                  {t('下一页')}
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setShowGuides(v => !v)}
              className={cn(
                'px-2 py-1 rounded border text-[11px] transition-colors cursor-pointer',
                showGuides
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border/60 text-muted-foreground hover:bg-muted'
              )}
            >
              {t('参考线')}
            </button>
          </div>
        </div>

        {/* 矢量画板渲染区 */}
        <div className="w-full p-6 sm:p-8 flex items-center justify-center bg-muted/45">
          <div
            className="w-full flex items-center justify-center"
            style={{
              maxWidth: activePage.widthPt >= activePage.heightPt ? '580px' : '460px'
            }}
          >
            <svg
              ref={svgRef}
              viewBox={`0 0 ${activePage.widthPt} ${activePage.heightPt}`}
              className="w-full h-auto bg-white rounded-sm shadow-lg border border-black/10 block"
              role="img"
              aria-label={fileName}
            >
              {/* 页面白底 */}
              <rect
                x={0}
                y={0}
                width={activePage.widthPt}
                height={activePage.heightPt}
                fill="#ffffff"
              />

              {/* 页边距参考线 */}
              {showGuides &&
                (activePage.margins.top > 0 ||
                  activePage.margins.left > 0 ||
                  activePage.margins.right > 0 ||
                  activePage.margins.bottom > 0) && (
                  <rect
                    x={activePage.margins.left}
                    y={activePage.margins.top}
                    width={Math.max(
                      0,
                      activePage.widthPt - activePage.margins.left - activePage.margins.right
                    )}
                    height={Math.max(
                      0,
                      activePage.heightPt - activePage.margins.top - activePage.margins.bottom
                    )}
                    fill="none"
                    stroke="#ec4899"
                    strokeOpacity={0.35}
                    strokeWidth={0.6}
                    strokeDasharray="2.5 2"
                  />
                )}

              {/* 矢量图形 */}
              {activePage.shapes.map((shape, idx) => (
                <path
                  key={`shape_${idx}`}
                  d={shape.pathData}
                  fill={shape.fillColor}
                  stroke={shape.strokeColor}
                  strokeWidth={shape.strokeWeight}
                />
              ))}

              {/* 文本框 */}
              {activePage.textFrames.map(tf => (
                <g key={tf.id}>
                  {(tf.fillColor !== 'none' || tf.strokeColor !== 'none') && (
                    <rect
                      x={tf.x}
                      y={tf.y}
                      width={tf.width}
                      height={tf.height}
                      fill={tf.fillColor}
                      stroke={tf.strokeColor}
                      strokeWidth={tf.strokeWeight}
                    />
                  )}
                  {showGuides && (
                    <rect
                      x={tf.x}
                      y={tf.y}
                      width={tf.width}
                      height={tf.height}
                      fill="none"
                      stroke="#3b82f6"
                      strokeOpacity={0.28}
                      strokeWidth={0.5}
                      strokeDasharray="2 2"
                    />
                  )}
                  {tf.story && (
                    <foreignObject x={tf.x} y={tf.y} width={tf.width} height={tf.height}>
                      <div
                        style={{
                          width: '100%',
                          height: '100%',
                          overflow: 'hidden',
                          boxSizing: 'border-box',
                          color: '#111827',
                          lineHeight: 1.25
                        }}
                      >
                        {tf.story.paragraphs.map((para, pIdx) => (
                          <div
                            key={pIdx}
                            style={{
                              textAlign: para.justification ?? 'left',
                              minHeight: para.runs.length === 0 ? '10px' : undefined,
                              wordBreak: 'break-word'
                            }}
                          >
                            {para.runs.map((run, rIdx) => (
                              <span
                                key={rIdx}
                                style={{
                                  fontFamily: run.fontFamily
                                    ? `"${run.fontFamily}", -apple-system, BlinkMacSystemFont, sans-serif`
                                    : '-apple-system, BlinkMacSystemFont, sans-serif',
                                  fontSize: `${run.pointSize ?? 11}px`,
                                  fontWeight: mapFontWeight(run.fontStyle),
                                  fontStyle: run.fontStyle?.toLowerCase().includes('italic')
                                    ? 'italic'
                                    : 'normal',
                                  color: run.fillColor ?? '#111827'
                                }}
                              >
                                {run.text}
                              </span>
                            ))}
                          </div>
                        ))}
                      </div>
                    </foreignObject>
                  )}
                </g>
              ))}
            </svg>
          </div>
        </div>

        {/* 文档元数据栏 */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-border/50 border-t border-border/50 text-xs">
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('创建软件')}</div>
            <div className="font-semibold text-foreground mt-0.5 truncate" title={doc.creatorTool}>
              {doc.creatorTool || 'Adobe InDesign'}
            </div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('画板尺寸')}</div>
            <div className="font-semibold text-foreground mt-0.5">
              {ptToMm(activePage.widthPt)} × {ptToMm(activePage.heightPt)} mm
            </div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('版面元素')}</div>
            <div className="font-semibold text-foreground mt-0.5">
              {doc.totalTextFrames} {t('文本框')} · {doc.totalShapes} {t('图形')}
            </div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('使用字体')}</div>
            <div
              className="font-semibold text-foreground mt-0.5 truncate"
              title={doc.fonts.join(', ')}
            >
              {doc.fonts.length > 0 ? doc.fonts.join(', ') : '-'}
            </div>
          </div>
        </div>
      </div>

      {/* 多模态描述（若有） */}
      {multimodalContent && (
        <div
          className={cn(
            'w-full max-w-3xl px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0',
            isPrivate && 'ph-mask'
          )}
        >
          <div className="flex items-center justify-between flex-wrap gap-1.5 mb-1.5">
            <p className="text-[11px] text-muted-foreground font-medium">{t('多模态描述')}</p>
            <TTSActionGroup
              text={multimodalContent}
              textId={`idml-multimodal-${filePath}`}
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
