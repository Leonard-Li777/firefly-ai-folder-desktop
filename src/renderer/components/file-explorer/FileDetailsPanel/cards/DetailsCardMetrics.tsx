import React from 'react'
import type { DirectoryProfileTopTag } from '@firefly/types'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { MaterialIcon } from '../../../../lib/utils'
import { AnalysisTabs } from '../tabs/AnalysisTabs'
import { DirectoryProfileSection } from '../components/DirectoryProfileSection'

interface DetailsCardMetricsProps {
  item?: any
  analysisResult?: any
  isDirectory: boolean
  showDirectory: boolean
  availableTabs: any[]
  activeTab: string
  setActiveTab: (tab: string) => void
  maskClass?: string
  formatDate: (d: any) => string
  getTagColor: (index: number) => string
  refreshAnalysis: (options?: { bypassCache?: boolean }) => void
  workspaceDirectoryPath?: string
  currentDirectoryPath?: string
  isDirAnalysis: (res: any) => boolean
  onSelectTag?: (tag: DirectoryProfileTopTag) => void
}

export const DetailsCardMetrics: React.FC<DetailsCardMetricsProps> = ({
  item,
  analysisResult,
  isDirectory,
  showDirectory,
  availableTabs,
  activeTab,
  setActiveTab,
  maskClass,
  formatDate,
  getTagColor,
  refreshAnalysis,
  workspaceDirectoryPath,
  currentDirectoryPath,
  isDirAnalysis,
  onSelectTag
}) => {
  const { t } = useVoerkaI18n(i18nScope)
  const isDirMode = isDirectory || showDirectory
  const effectiveDirPath =
    (isDirectory && item?.path) || analysisResult?.path || currentDirectoryPath || ''

  // 瀑布流自适应高度：不设最小高度，卡片紧贴内容，避免底部留白
  return (
    <div data-testid="details-card-metrics" className="w-full flex flex-col">
      <div className="w-full flex items-center justify-between mb-2">
        <span className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
          <MaterialIcon icon="analytics" className="text-sm text-primary" />
          {t('分析指标')}
        </span>
      </div>

      <div className="flex-1 flex flex-col justify-start">
        {/* ADR-0086：解除 analysisResult 渲染门禁，isDirMode && effectiveDirPath 直接挂载 DirectoryProfileSection（移除重复静态兜底卡） */}
        {isDirMode && effectiveDirPath && (
          <div className="mb-4">
            <DirectoryProfileSection
              dirPath={effectiveDirPath}
              analysisResult={
                analysisResult && isDirAnalysis(analysisResult) ? analysisResult : undefined
              }
              isDirAnalysis={isDirAnalysis}
              getTagColor={getTagColor}
              formatDate={formatDate}
              onRefresh={() => refreshAnalysis({ bypassCache: true })}
              isUnit={!!item?.isUnit}
              workspaceDirectoryPath={workspaceDirectoryPath || item?.workspaceDirectoryPath}
              onSelectTag={onSelectTag}
            />
          </div>
        )}

        {/* 分析 Tabs (质量评分、OCR、音频文本、耗时等) */}
        {availableTabs && availableTabs.length > 0 ? (
          <AnalysisTabs
            availableTabs={availableTabs}
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            analysisResult={analysisResult}
            maskClass={maskClass}
            formatDate={formatDate}
          />
        ) : !isDirMode ? (
          <div className="flex-1 flex flex-col items-center justify-center p-4 text-center text-muted-foreground/60 text-xs">
            <MaterialIcon icon="hourglass_empty" className="text-2xl mb-1 opacity-50" />
            <span>{t('暂无分析指标')}</span>
          </div>
        ) : null}
      </div>
    </div>
  )
}
