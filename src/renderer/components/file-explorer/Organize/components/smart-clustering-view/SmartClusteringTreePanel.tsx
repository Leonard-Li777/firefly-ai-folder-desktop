import React from 'react'
import { VirtualDirectoryNode } from '@firefly/types'
import { MaterialIcon } from '../../../../../lib/utils'
import { Button } from '../../../../ui/button'
import { Badge } from '../../../../ui/badge'
import { VDirTree } from '../VDirTree'
import { t } from '@app/languages'

export interface SmartClusteringTreePanelProps {
  tree: VirtualDirectoryNode[]
  summary: string
  durationMs: number
  isGenerating: boolean
  isPolishing: boolean
  isLlmReady: boolean
  hasPinnedFiles: boolean
  canUndoPolish: boolean
  errorMsg: string
  qualityGuidanceHint: string
  onReclusterWithPreferences: () => void
  onUndoPolish: () => void
  onPolishDirectoryNames: () => void
  onRetryClustering: () => void
  onRenameNode: (nodeKey: string, newName: string) => void
  onDeleteNode: (nodeKey: string) => void
  onAddSubdir: (parentKey: string, subdirName: string) => void
  onMoveNodeOrFile: (source: any, targetNodeKey: string) => void
  onUnpinFile: (file: any) => void
}

/**
 * 智能聚类右栏结果面板：顶部工具栏（偏好重排 / AI 润色 / 撤销）与即时聚类目录树展示
 */
export const SmartClusteringTreePanel: React.FC<SmartClusteringTreePanelProps> = ({
  tree,
  summary,
  durationMs,
  isGenerating,
  isPolishing,
  isLlmReady,
  hasPinnedFiles,
  canUndoPolish,
  errorMsg,
  qualityGuidanceHint,
  onReclusterWithPreferences,
  onUndoPolish,
  onPolishDirectoryNames,
  onRetryClustering,
  onRenameNode,
  onDeleteNode,
  onAddSubdir,
  onMoveNodeOrFile,
  onUnpinFile
}) => {
  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-card/40">
      {/* 顶部工具栏与统计 */}
      <div className="h-14 px-6 border-b border-border/60 flex items-center justify-between shrink-0 bg-background/80 backdrop-blur-xs">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="text-sm font-bold text-foreground truncate">
            {t('生成结果目录树')}
          </span>
          {summary && (
            <Badge variant="secondary" className="text-[11px] font-normal truncate max-w-md">
              {summary}
            </Badge>
          )}
          {durationMs > 0 && (
            <span className="text-[11px] text-muted-foreground shrink-0">({durationMs}ms)</span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {hasPinnedFiles && (
            <Button
              variant="secondary"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={onReclusterWithPreferences}
              disabled={isGenerating || isPolishing}
            >
              <MaterialIcon icon="tune" className="text-sm mr-1" />
              {t('按偏好重排')}
            </Button>
          )}
          {canUndoPolish && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={onUndoPolish}
              disabled={isGenerating || isPolishing}
            >
              <MaterialIcon icon="undo" className="text-sm mr-1" />
              {t('撤销优化')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            onClick={onPolishDirectoryNames}
            disabled={isGenerating || isPolishing || tree.length === 0 || !isLlmReady}
            title={
              !isLlmReady
                ? t('请先在设置中启用 AI 文本模型后再优化目录名')
                : t('使用 AI 优化目录名称，不改变文件归属')
            }
          >
            <MaterialIcon
              icon={isPolishing ? 'sync' : 'auto_fix_high'}
              className={`text-sm mr-1 ${isPolishing ? 'animate-spin' : ''}`}
            />
            {isPolishing ? t('正在优化...') : t('优化目录名')}
          </Button>
        </div>
      </div>

      {/* 目录树展示与内联微调区 */}
      <div className="flex-1 overflow-y-auto p-4 md:p-6 relative">
        {isGenerating ? (
          <div className="h-full flex flex-col items-center justify-center space-y-3 py-20 text-muted-foreground">
            <MaterialIcon icon="sync" className="text-3xl animate-spin text-primary" />
            <p className="text-sm font-medium">{t('正在智能整理目录...')}</p>
          </div>
        ) : errorMsg ? (
          <div className="h-full flex flex-col items-center justify-center space-y-3 py-20 text-center max-w-sm mx-auto">
            <div className="w-12 h-12 rounded-full bg-destructive/10 text-destructive flex items-center justify-center">
              <MaterialIcon icon="error_outline" className="text-2xl" />
            </div>
            <p className="text-sm font-semibold text-foreground">{t('未生成有效聚类')}</p>
            <p className="text-xs text-muted-foreground leading-relaxed">{errorMsg}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={onRetryClustering}
              className="mt-2 text-xs"
            >
              {t('重试聚类')}
            </Button>
          </div>
        ) : tree.length > 0 ? (
          <div className="space-y-4 max-w-4xl mx-auto">
            {qualityGuidanceHint && (
              <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                <MaterialIcon icon="lightbulb" className="text-sm text-primary shrink-0" />
                <span>{qualityGuidanceHint}</span>
              </div>
            )}
            <VDirTree
              nodes={tree}
              allowEdit={true}
              onRenameNode={onRenameNode}
              onDeleteNode={onDeleteNode}
              onAddSubdir={onAddSubdir}
              onMoveNodeOrFile={onMoveNodeOrFile}
              onUnpinFile={onUnpinFile}
            />
          </div>
        ) : (
          <div className="h-full flex flex-col items-center justify-center space-y-3 py-20 text-muted-foreground text-center">
            <MaterialIcon icon="folder_open" className="text-4xl opacity-50" />
            <p className="text-sm">{t('暂无目录数据，请点击左侧重新生成聚类')}</p>
          </div>
        )}
      </div>
    </div>
  )
}
