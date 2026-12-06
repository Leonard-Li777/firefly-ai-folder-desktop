import React, { useMemo } from 'react'
import type {
  DirectoryProfileErrorCode,
  DirectoryProfileSummarySpec,
  DirectoryProfileTopTag,
  DirectoryProfileView
} from '@firefly/types'
import { buildDirectoryProfileSummarySpec } from '@firefly/shared'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { MaterialIcon, cn } from '../../../../lib/utils'
import { Badge } from '../../../ui/badge'
import { Button } from '../../../ui/button'
import { useSettingsStore } from '../../../../stores/settings-store'

export interface DirectoryProfileOverviewCardProps {
  dirPath: string
  loading: boolean
  view?: DirectoryProfileView
  errorCode?: DirectoryProfileErrorCode
  isUnit?: boolean
  isRegisteredInDb?: boolean
  getTagColor?: (index: number) => string
  onRetry?: () => void
  onSelectTag?: (tag: DirectoryProfileTopTag) => void
}

export const DirectoryProfileOverviewCard: React.FC<DirectoryProfileOverviewCardProps> = ({
  loading,
  view,
  errorCode,
  isUnit,
  isRegisteredInDb,
  getTagColor,
  onRetry,
  onSelectTag
}) => {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const openSettings = useSettingsStore(s => s.openSettings)

  const resolveCategoryLabel = (key: string): string => {
    switch (key) {
      case 'document':
        return t('文档')
      case 'image':
        return t('图片')
      case 'video':
        return t('视频')
      case 'audio':
        return t('音频')
      case 'code':
        return t('代码')
      case 'archive':
        return t('压缩包')
      case 'executable':
        return t('安装包')
      case 'shortcut':
        return t('快捷方式')
      default:
        return t('其他文件')
    }
  }

  const renderSummarySpec = (spec: DirectoryProfileSummarySpec | null): string | null => {
    if (!spec) return null
    const p = spec.params
    switch (spec.key) {
      case 'summary.probeIncomplete':
        return t('目录较大，暂未完成抽样，可稍后重试或直接开始分析。')
      case 'summary.probeSingle':
        return t('已发现 1 个文件，目录画像正在建立。')
      case 'summary.probe':
        return t('抽样概览：主要包含 {types}', { types: p.types || t('多种文件') })
      case 'summary.main':
        return t('已分析 {analyzed} / {total} 个文件，主要涉及 {tagList}，时间跨度 {span}', {
          analyzed: p.analyzed ?? 0,
          total: p.total ?? 0,
          tagList: p.tagList || '',
          span: p.span || ''
        })
      case 'summary.mainNoSpan':
        return t('已分析 {analyzed} / {total} 个文件，主要涉及 {tagList}', {
          analyzed: p.analyzed ?? 0,
          total: p.total ?? 0,
          tagList: p.tagList || ''
        })
      case 'summary.single':
        return t('已分析 {analyzed} / {total} 个文件，几乎都与 {tag} 相关（约 {pct}）', {
          analyzed: p.analyzed ?? 0,
          total: p.total ?? 0,
          tag: p.tag || '',
          pct: p.pct || ''
        })
      case 'summary.typesFallback':
        return p.types
          ? t('已分析 {analyzed} / {total} 个文件，主要包含 {types}', {
              analyzed: p.analyzed ?? 0,
              total: p.total ?? 0,
              types: p.types
            })
          : t('已分析 {analyzed} / {total} 个文件', {
              analyzed: p.analyzed ?? 0,
              total: p.total ?? 0
            })
    }
  }

  const summaryText = useMemo(() => {
    if (!view) return null
    const spec = buildDirectoryProfileSummarySpec(
      view,
      activeLanguage || 'zh-CN',
      resolveCategoryLabel
    )
    return renderSummarySpec(spec)
  }, [view, activeLanguage])

  const distEntries = useMemo(() => {
    if (!view?.fileTypeDistribution) return []
    return Object.entries(view.fileTypeDistribution)
      .filter(([, count]) => typeof count === 'number' && count > 0)
      .sort((a, b) => b[1] - a[1])
  }, [view?.fileTypeDistribution])

  if (loading && !view && !errorCode) {
    return (
      <div
        data-testid="directory-profile-loading"
        className="bg-muted/20 rounded-xl p-3 border border-border/50 text-xs text-muted-foreground flex items-center gap-2"
      >
        <MaterialIcon icon="hourglass_empty" className="text-sm animate-spin text-primary/70" />
        <span>{t('正在加载目录画像…')}</span>
      </div>
    )
  }

  if (errorCode) {
    const errorMsg =
      errorCode === 'ACCESS_DENIED'
        ? t('无权访问此目录，请检查系统文件夹权限')
        : errorCode === 'PATH_NOT_FOUND'
          ? t('该目录已不存在或已被移动')
          : t('读取目录概览失败，请稍后重试')

    return (
      <div
        data-testid="directory-profile-error"
        className="bg-destructive/5 rounded-xl p-3 border border-destructive/25 text-xs space-y-2"
      >
        <div className="flex items-center gap-1.5 text-destructive font-medium">
          <MaterialIcon icon="error_outline" className="text-sm" />
          <span>{errorMsg}</span>
        </div>
        {onRetry && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onRetry}
            className="h-6 px-2 text-[11px] text-primary gap-1"
          >
            <MaterialIcon icon="refresh" className="text-xs" />
            {t('重新检测')}
          </Button>
        )}
      </div>
    )
  }

  if (!view) return null

  const effectivePhase = isUnit ? 'unit_readonly' : view.phase

  if (effectivePhase === 'empty') {
    return (
      <div
        data-testid="directory-profile-empty"
        className="bg-muted/20 rounded-xl p-3 border border-border/50 text-xs space-y-2"
      >
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <MaterialIcon icon="folder_open" className="text-sm" />
          <span>{t('此目录下暂无可整理文件')}</span>
        </div>
        {isRegisteredInDb && (
          <button
            type="button"
            onClick={() => openSettings?.('workspace' as any)}
            className="text-[11px] text-primary hover:underline"
          >
            {t('检查工作区过滤规则')}
          </button>
        )}
      </div>
    )
  }

  const showTopTags =
    effectivePhase === 'evolved' && view.analyzedFileCount >= 3 && view.topTags.length > 0

  return (
    <div
      data-testid={`directory-profile-${effectivePhase}`}
      className="bg-muted/20 rounded-xl p-3 border border-border/50 space-y-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-foreground flex items-center gap-1.5">
          <MaterialIcon icon="folder_special" className="text-sm text-primary" />
          {t('目录画像')}
        </span>
        {effectivePhase === 'unit_readonly' ? (
          <Badge variant="secondary" className="text-[10px] font-normal px-1.5 py-0">
            {t('独立单元（只读概览）')}
          </Badge>
        ) : view.isSampled ? (
          <Badge
            variant="outline"
            className="text-[10px] font-normal px-1.5 py-0 border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
          >
            {t('快速抽样')}
          </Badge>
        ) : (
          <Badge variant="secondary" className="text-[10px] font-normal px-1.5 py-0">
            {t('{analyzed} / {total} 已分析', {
              analyzed: view.analyzedFileCount,
              total: view.totalFileCount
            })}
          </Badge>
        )}
      </div>

      {effectivePhase !== 'unit_readonly' && summaryText && (
        <p
          data-testid="directory-profile-summary"
          className="text-[11px] leading-relaxed text-muted-foreground"
        >
          {summaryText}
        </p>
      )}

      {view.probeIncomplete && onRetry && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onRetry}
          className="h-6 px-2 text-[11px] text-primary gap-1"
        >
          <MaterialIcon icon="refresh" className="text-xs" />
          {t('重试抽样')}
        </Button>
      )}

      {distEntries.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {distEntries.map(([key, count]) => (
            <span
              key={key}
              className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-background/80 border border-border/50 text-[11px] text-foreground/90"
            >
              <span>{resolveCategoryLabel(key)}</span>
              <span className="text-muted-foreground font-mono text-[10px]">{count}</span>
            </span>
          ))}
        </div>
      )}

      {showTopTags && (
        <div className="space-y-1.5 pt-2 border-t border-border/40">
          <div className="text-[11px] text-muted-foreground font-medium">{t('高频主题标签')}</div>
          <div className="flex flex-wrap gap-1.5">
            {view.topTags.map((tag, idx) => (
              <button
                key={`${tag.tagCode}::${tag.viaParentCode}::${tag.codePath}`}
                type="button"
                data-testid={`profile-top-tag-${tag.tagCode}`}
                onClick={() => onSelectTag?.(tag)}
                className={cn(
                  'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] border border-primary/25 bg-primary/5 hover:bg-primary/15 text-primary transition-colors cursor-pointer',
                  getTagColor ? getTagColor(idx) : ''
                )}
              >
                <span>{tag.displayName}</span>
                <span className="opacity-70 font-mono text-[10px]">{tag.fileCount}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
