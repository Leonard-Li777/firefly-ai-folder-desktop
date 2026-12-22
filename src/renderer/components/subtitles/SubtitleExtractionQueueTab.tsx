/**
 * 独立「视频字幕提取」队列页签与人工精校面板 (Ticket 06 / Spec §2.5 & AC-8 / AC-9 / AC-10)
 *
 * 严格约束：
 * - 与「文件分析」并列呈现，严格收口五态大白话：`等待 / 生成中 / 已暂停 / 已完成 / 失败`
 * - 全部使用构建期静态字面量 `t('...')`，严禁动态 `t(var)` 入参，零工程黑话
 * - 支持置顶插队、暂停/恢复、取消、重试
 * - 支持原文/译文人工精校；当 `userEdited && needsReview` 时展示复核提示
 */

import React from 'react'
import type {
  BilingualSubtitleCueView,
  SubtitleQueueControlAction,
  SubtitleTaskUiStatus,
  VideoSubtitleJobRecord
} from '@firefly/types'
import { t } from '@app/languages'
import { Button } from '../ui/button'
import { MaterialIcon, cn } from '../../lib/utils'

export function getSubtitleStatusLabel(status: SubtitleTaskUiStatus): string {
  switch (status) {
    case 'waiting':
      return t('等待')
    case 'running':
      return t('生成中')
    case 'paused':
      return t('已暂停')
    case 'completed':
      return t('已完成')
    case 'failed':
      return t('失败')
  }
}

export function getSubtitleErrorDescription(errorCode: string | null): string | null {
  if (!errorCode) return null
  switch (errorCode) {
    case 'FILE_NOT_FOUND':
      return t('找不到原视频文件，请确认文件未被移除')
    case 'NO_AUDIO_TRACK':
      return t('该视频不包含可用音轨，无法提取语音字幕')
    case 'MODEL_CORRUPTED':
      return t('本地翻译组件损坏，请先修复组件后再重试')
    case 'MODEL_AUX_FILE_MISSING':
      return t('本地翻译组件缺少配套文件，请补全后再重试')
    case 'UNSUPPORTED_LANGUAGE':
      return t('暂不支持该视频的语音或目标语言')
    case 'ENGINE_BUSY':
      return t('当前计算资源较忙，稍后将自动重试')
    case 'OOM':
      return t('可用内存不足，请关闭部分占用程序后重试')
    default:
      return t('提取超时或暂时中断，可稍后重试')
  }
}

export interface SubtitleExtractionQueueTabProps {
  jobs: readonly VideoSubtitleJobRecord[]
  onControlJob: (action: SubtitleQueueControlAction, jobId: string) => void
  onSelectJobForEdit?: (job: VideoSubtitleJobRecord) => void
  selectedJobId?: string | null
  editableCues?: readonly BilingualSubtitleCueView[]
  onSaveCueEdit?: (params: {
    sourceKey: string
    cueId: string
    tgtLang: string
    srcText: string
    tgtText: string
    clearNeedsReview?: boolean
  }) => void
  className?: string
}

export const SubtitleExtractionQueueTab: React.FC<SubtitleExtractionQueueTabProps> = ({
  jobs,
  onControlJob,
  onSelectJobForEdit,
  selectedJobId,
  editableCues,
  onSaveCueEdit,
  className
}) => {
  const [editingCueId, setEditingCueId] = React.useState<string | null>(null)
  const [draftSrc, setDraftSrc] = React.useState('')
  const [draftTgt, setDraftTgt] = React.useState('')

  const selectedJob = React.useMemo(
    () => jobs.find(j => j.jobId === selectedJobId) ?? null,
    [jobs, selectedJobId]
  )

  const startEditCue = (cue: BilingualSubtitleCueView) => {
    setEditingCueId(cue.cueId)
    setDraftSrc(cue.srcText)
    setDraftTgt(cue.tgtText)
  }

  return (
    <div
      data-testid="subtitle-extraction-queue-tab"
      className={cn('flex flex-col gap-3 w-full', className)}
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <MaterialIcon icon="subtitles" className="text-primary text-base" />
          <h3 className="text-sm font-semibold text-foreground">{t('视频字幕提取')}</h3>
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">
          {t('共 {count} 项', { count: jobs.length })}
        </span>
      </div>

      {jobs.length === 0 ? (
        <div
          data-testid="subtitle-queue-empty"
          className="rounded-lg border border-dashed border-border/70 py-8 text-center text-xs text-muted-foreground"
        >
          {t('暂无视频字幕提取任务')}
        </div>
      ) : (
        <div className="space-y-2">
          {jobs.map(job => {
            const pct = Math.max(0, Math.min(100, Math.round(job.progressRatio * 100)))
            const statusLabel = getSubtitleStatusLabel(job.uiStatus)
            const errDesc = getSubtitleErrorDescription(job.errorCode)
            const displayName = job.fileName || job.filePath || job.fileFingerprint.slice(0, 12)

            return (
              <div
                key={job.jobId}
                data-testid={`subtitle-job-row-${job.jobId}`}
                data-status={job.uiStatus}
                className={cn(
                  'rounded-lg border border-border/70 bg-card/80 p-3 text-xs space-y-2 transition-colors',
                  selectedJobId === job.jobId && 'border-primary/60 bg-primary/5'
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-foreground truncate" title={displayName}>
                      {displayName}
                    </div>
                    <div className="text-[11px] text-muted-foreground mt-0.5 flex items-center gap-2">
                      <span>{statusLabel}</span>
                      <span>·</span>
                      <span className="font-mono tabular-nums">{`${pct}%`}</span>
                      {job.priority === 'P1_USER_IMMEDIATE' && job.uiStatus !== 'completed' && (
                        <span className="px-1.5 py-0.2 rounded bg-primary/15 text-primary text-[10px]">
                          {t('优先处理')}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {job.uiStatus === 'waiting' && job.priority !== 'P1_USER_IMMEDIATE' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`subtitle-job-promote-${job.jobId}`}
                        onClick={() => onControlJob('promote', job.jobId)}
                        className="h-6 px-2 text-[11px]"
                      >
                        {t('置顶插队')}
                      </Button>
                    )}
                    {(job.uiStatus === 'waiting' || job.uiStatus === 'running') && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`subtitle-job-pause-${job.jobId}`}
                        onClick={() => onControlJob('pause', job.jobId)}
                        className="h-6 px-2 text-[11px]"
                      >
                        {t('暂停')}
                      </Button>
                    )}
                    {job.uiStatus === 'paused' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`subtitle-job-resume-${job.jobId}`}
                        onClick={() => onControlJob('resume', job.jobId)}
                        className="h-6 px-2 text-[11px]"
                      >
                        {t('恢复')}
                      </Button>
                    )}
                    {job.uiStatus === 'failed' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`subtitle-job-retry-${job.jobId}`}
                        onClick={() => onControlJob('retry', job.jobId)}
                        className="h-6 px-2 text-[11px]"
                      >
                        {t('重试')}
                      </Button>
                    )}
                    {job.uiStatus !== 'completed' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid={`subtitle-job-cancel-${job.jobId}`}
                        onClick={() => onControlJob('cancel', job.jobId)}
                        className="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                      >
                        {t('取消')}
                      </Button>
                    )}
                    {onSelectJobForEdit && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid={`subtitle-job-edit-${job.jobId}`}
                        onClick={() => onSelectJobForEdit(job)}
                        className="h-6 px-2 text-[11px]"
                      >
                        {t('人工精校')}
                      </Button>
                    )}
                  </div>
                </div>

                {job.uiStatus !== 'completed' && (
                  <div className="w-full h-1.5 bg-muted rounded-full overflow-hidden">
                    <div
                      className={cn(
                        'h-full transition-all',
                        job.uiStatus === 'failed' ? 'bg-destructive' : 'bg-primary'
                      )}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                )}

                {errDesc && (
                  <div className="text-[11px] text-destructive flex items-center gap-1">
                    <MaterialIcon icon="error_outline" className="text-xs" />
                    <span>{errDesc}</span>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {selectedJob && editableCues && editableCues.length > 0 && onSaveCueEdit && (
        <div
          data-testid="subtitle-cue-editor-panel"
          className="rounded-lg border border-border bg-muted/20 p-3 space-y-2 text-xs"
        >
          <div className="font-medium text-foreground">{t('字幕原文与译文精校')}</div>
          <div className="max-h-64 overflow-y-auto space-y-2">
            {editableCues.map(cue => {
              const isEditing = editingCueId === cue.cueId
              const showReviewBadge = cue.userEdited && cue.needsReview
              return (
                <div
                  key={cue.cueId}
                  data-testid={`subtitle-cue-item-${cue.cueId}`}
                  className="rounded border border-border/60 bg-background p-2 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                      {`${(cue.startMs / 1000).toFixed(1)}s - ${(cue.endMs / 1000).toFixed(1)}s`}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {showReviewBadge && (
                        <span
                          data-testid={`subtitle-cue-needs-review-${cue.cueId}`}
                          className="px-1.5 py-0.2 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px]"
                        >
                          {t('原文已更新，建议复核译文')}
                        </span>
                      )}
                      {!isEditing && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => startEditCue(cue)}
                          className="h-5 px-1.5 text-[11px]"
                        >
                          {t('编辑')}
                        </Button>
                      )}
                    </div>
                  </div>

                  {isEditing ? (
                    <div className="space-y-1.5">
                      <input
                        type="text"
                        value={draftSrc}
                        onChange={e => setDraftSrc(e.target.value)}
                        aria-label={t('原文字幕')}
                        className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
                      />
                      <input
                        type="text"
                        value={draftTgt}
                        onChange={e => setDraftTgt(e.target.value)}
                        aria-label={t('译文字幕')}
                        className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
                      />
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => {
                            onSaveCueEdit({
                              sourceKey: selectedJob.sourceKey,
                              cueId: cue.cueId,
                              tgtLang: selectedJob.tgtLang,
                              srcText: draftSrc,
                              tgtText: draftTgt,
                              clearNeedsReview: true
                            })
                            setEditingCueId(null)
                          }}
                          className="h-6 px-2 text-[11px]"
                        >
                          {t('保存')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => setEditingCueId(null)}
                          className="h-6 px-2 text-[11px]"
                        >
                          {t('取消')}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-0.5">
                      <div className="text-foreground">{cue.tgtText || cue.srcText}</div>
                      {cue.tgtText && cue.tgtText !== cue.srcText && (
                        <div className="text-muted-foreground text-[11px]">{cue.srcText}</div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
