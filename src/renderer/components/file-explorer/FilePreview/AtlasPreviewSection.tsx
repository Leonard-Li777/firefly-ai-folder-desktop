/**
 * Spine Texture Atlas (.atlas) 原生可视化预览组件
 * 解析全部图集页与精灵区域边界，渲染交互式 SVG 精灵排布图与区域明细列表。
 */

import React, { useEffect, useRef, useState } from 'react'
import { logger, LogCategory } from '@firefly/shared'
import { t } from '@app/languages'
import { Button } from '../../ui/button'
import { MaterialIcon, cn } from '../../../lib/utils'
import { parseSpineAtlas, type AtlasParseResult } from '../../../lib/atlas-parser'
import { TTSActionGroup } from '../../common/TTSActionGroup'
import {
  captureSvgThumbnail,
  markThumbnailSnapshotStatus
} from '../../../lib/renderer-thumbnail-capture'

export interface AtlasPreviewSectionProps {
  filePath: string
  fileName: string
  isPrivate: boolean
  multimodalContent?: string | null
  handleOpenExternal: () => void
  handleShowInFolder: () => void
}

const REGION_COLORS = [
  '#38bdf8',
  '#34d399',
  '#a78bfa',
  '#fbbf24',
  '#f472b6',
  '#fb7185',
  '#22d3ee',
  '#818cf8'
]

export const AtlasPreviewSection: React.FC<AtlasPreviewSectionProps> = ({
  filePath,
  fileName,
  isPrivate,
  multimodalContent,
  handleOpenExternal,
  handleShowInFolder
}) => {
  const [parsed, setParsed] = useState<AtlasParseResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const svgRef = useRef<SVGSVGElement>(null)

  useEffect(() => {
    if (!parsed || !svgRef.current) return
    captureSvgThumbnail(filePath, svgRef.current)
  }, [parsed, filePath])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setParsed(null)
    setHoveredIdx(null)

    const loadAtlas = async () => {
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
        const text = new TextDecoder('utf-8').decode(bytes)
        const result = parseSpineAtlas(text)
        if (cancelled) return
        if (result.pages.length === 0) {
          throw new Error(t('未解析到有效的图集页信息'))
        }
        setParsed(result)
      } catch (err) {
        if (cancelled) return
        logger.warn(LogCategory.RENDERER, '[AtlasPreview] 解析 .atlas 失败:', err)
        const msg = err instanceof Error ? err.message : t('无法解析 Spine 图集文件')
        setError(msg)
        markThumbnailSnapshotStatus('error', msg)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void loadAtlas()
    return () => {
      cancelled = true
    }
  }, [filePath])

  if (loading) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-3 p-6 text-muted-foreground">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
        <p className="text-sm">{t('正在解析 Spine 图集...')}</p>
      </div>
    )
  }

  if (error || !parsed) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-4 p-6 text-center">
        <div className="w-14 h-14 rounded-2xl bg-muted/70 border border-border/60 flex items-center justify-center">
          <MaterialIcon icon="grid_view" className="text-3xl text-muted-foreground" />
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

  const page = parsed.pages[0]
  const hoveredRegion = hoveredIdx != null ? page.regions[hoveredIdx] : null

  return (
    <div
      className={cn(
        'w-full h-full overflow-y-auto p-5 flex flex-col items-center gap-4',
        isPrivate && 'ph-no-capture'
      )}
    >
      <div className="w-full max-w-5xl rounded-2xl border border-border/60 bg-muted/30 overflow-hidden">
        {/* 精灵排布 SVG 图 */}
        <div className="p-4 bg-muted/40 flex flex-col items-center gap-3">
          <div className="w-full flex items-center justify-between text-xs text-muted-foreground">
            <div className="flex items-center gap-2">
              <span className="px-2 py-0.5 rounded-md bg-background/85 border border-border/60 font-mono font-medium text-foreground">
                Spine Atlas
              </span>
              <span className="font-mono">{page.imageName}</span>
              <span>
                · {page.width} × {page.height}
              </span>
            </div>
            {hoveredRegion && (
              <span className="font-mono text-foreground bg-background/90 px-2 py-0.5 rounded border border-border/60">
                {hoveredRegion.name} ({hoveredRegion.x}, {hoveredRegion.y}, {hoveredRegion.width}×
                {hoveredRegion.height}
                {hoveredRegion.rotate ? ` · ${hoveredRegion.rotate}°` : ''})
              </span>
            )}
          </div>

          <div className="w-full rounded-xl overflow-hidden border border-border/60 bg-slate-950/90 shadow-inner">
            <svg
              ref={svgRef}
              viewBox={`0 0 ${page.width} ${page.height}`}
              className="w-full h-auto max-h-[48vh] block"
            >
              <defs>
                <pattern id="atlas-grid" width="32" height="32" patternUnits="userSpaceOnUse">
                  <path
                    d="M 32 0 L 0 0 0 32"
                    fill="none"
                    stroke="rgba(148,163,184,0.12)"
                    strokeWidth="1"
                  />
                </pattern>
              </defs>
              <rect width={page.width} height={page.height} fill="url(#atlas-grid)" />

              {page.regions.map((r, idx) => {
                const drawW = r.rotate === 90 || r.rotate === 270 ? r.height : r.width
                const drawH = r.rotate === 90 || r.rotate === 270 ? r.width : r.height
                const color = REGION_COLORS[idx % REGION_COLORS.length]
                const isHovered = hoveredIdx === idx
                return (
                  <g
                    key={`${r.name}-${idx}`}
                    onMouseEnter={() => setHoveredIdx(idx)}
                    onMouseLeave={() => setHoveredIdx(null)}
                    className="cursor-pointer"
                  >
                    <rect
                      x={r.x}
                      y={r.y}
                      width={Math.max(1, drawW)}
                      height={Math.max(1, drawH)}
                      fill={color}
                      fillOpacity={isHovered ? 0.52 : 0.22}
                      stroke={color}
                      strokeWidth={isHovered ? 2.5 : 1.2}
                    />
                    {drawW >= 42 && drawH >= 20 && (
                      <text
                        x={r.x + drawW / 2}
                        y={r.y + drawH / 2}
                        textAnchor="middle"
                        dominantBaseline="central"
                        fill="#f8fafc"
                        fontSize={Math.min(11, Math.max(7, Math.min(drawW / 7, drawH / 2.2)))}
                        fontFamily="ui-monospace, monospace"
                        pointerEvents="none"
                      >
                        {r.name.length > 14 ? `${r.name.slice(0, 12)}…` : r.name}
                      </text>
                    )}
                  </g>
                )
              })}
            </svg>
          </div>
        </div>

        {/* 元信息栏 */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-border/50 border-t border-border/50 text-xs">
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('图集尺寸')}</div>
            <div className="font-semibold text-foreground mt-0.5 font-mono">
              {page.width} × {page.height}
            </div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('精灵切片')}</div>
            <div className="font-semibold text-foreground mt-0.5">
              {parsed.totalRegions} {t('个区域')}
            </div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('采样过滤')}</div>
            <div className="font-semibold text-foreground mt-0.5 truncate">
              {page.filter || 'Linear'}
            </div>
          </div>
          <div className="bg-background/90 px-3.5 py-2.5">
            <div className="text-[11px] text-muted-foreground">{t('缩放比例')}</div>
            <div className="font-semibold text-foreground mt-0.5 font-mono">{page.scale ?? 1}×</div>
          </div>
        </div>

        {/* 区域列表 */}
        <div className="px-4 py-3 border-t border-border/50 bg-background/60">
          <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto">
            {page.regions.map((r, idx) => (
              <span
                key={`${r.name}-chip-${idx}`}
                onMouseEnter={() => setHoveredIdx(idx)}
                onMouseLeave={() => setHoveredIdx(null)}
                className={cn(
                  'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] font-mono cursor-pointer transition-colors',
                  hoveredIdx === idx
                    ? 'bg-primary/15 border-primary/50 text-foreground'
                    : 'bg-background/80 border-border/60 text-muted-foreground hover:text-foreground'
                )}
              >
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: REGION_COLORS[idx % REGION_COLORS.length] }}
                />
                {r.name}
                {r.rotate ? <span className="opacity-65">{r.rotate}°</span> : null}
              </span>
            ))}
          </div>
        </div>
      </div>

      {multimodalContent && (
        <div className="w-full max-w-5xl px-4 py-3 bg-muted/40 rounded-lg border border-border/50 flex items-start justify-between gap-3">
          <p className="text-xs text-muted-foreground leading-relaxed whitespace-pre-wrap">
            {multimodalContent}
          </p>
          <TTSActionGroup
            text={multimodalContent}
            textId={`atlas-preview-${filePath}`}
            className="shrink-0"
          />
        </div>
      )}
    </div>
  )
}
