import React from 'react'
import { Cpu } from 'lucide-react'
import { t } from '@app/languages'
import { cn } from '../../../../lib/utils'
import { useAnalysisQueueStore } from '../../../../stores/analysis-queue-store'

/**
 * 智能聚类 / 文件自动归类加载期算力让路提示条：
 * - 自动让路态（snapshot.autoYieldedForOrganize === true）：告知用户已自动暂停后台文件分析、完成后将自动恢复；
 * - 兜底提示态（用户手动恢复了队列或尚未进入主进程让路态且队列仍在跑）：提示建议暂停文件分析并提供一键暂停按钮；
 * - 队列空闲时自动隐藏，不制造视觉噪音。
 */
export const OrganizeComputeYieldHint: React.FC<{ className?: string }> = ({ className }) => {
  const autoYielded = useAnalysisQueueStore(s => Boolean(s.snapshot?.autoYieldedForOrganize))
  const queueRunning = useAnalysisQueueStore(s =>
    Boolean(s.snapshot?.running || s.snapshot?.status === 'running')
  )
  const activeRunningWorkspaceId = useAnalysisQueueStore(s => s.snapshot?.activeRunningWorkspaceId)
  const [isPausing, setIsPausing] = React.useState(false)

  if (autoYielded) {
    return (
      <div
        data-testid="organize-compute-yield-hint"
        data-mode="auto-yielded"
        className={cn(
          'flex items-center justify-center gap-2 rounded-lg border border-sky-500/25 bg-sky-500/10 px-3 py-1.5 text-xs text-sky-700 dark:text-sky-300',
          className
        )}
      >
        <Cpu className="w-3.5 h-3.5 shrink-0" />
        <span>{t('已临时暂停后台文件分析，将算力优先用于当前归类，完成后自动恢复')}</span>
      </div>
    )
  }

  if (queueRunning) {
    return (
      <div
        data-testid="organize-compute-yield-hint"
        data-mode="suggest-pause"
        className={cn(
          'flex flex-wrap items-center justify-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-300',
          className
        )}
      >
        <Cpu className="w-3.5 h-3.5 animate-pulse shrink-0" />
        <span>
          {t('检测到后台文件分析正在运行，建议暂停文件分析，把算力让给文件归类以减少等待或失败')}
        </span>
        <button
          type="button"
          disabled={isPausing}
          className="shrink-0 whitespace-nowrap px-2 py-0.5 rounded border border-amber-600/40 hover:bg-amber-500/20 font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          onClick={() => {
            if (isPausing) return
            setIsPausing(true)
            void useAnalysisQueueStore
              .getState()
              .pause(activeRunningWorkspaceId)
              .catch(() => {})
              .finally(() => {
                setIsPausing(false)
              })
          }}
        >
          {t('暂停文件分析')}
        </button>
      </div>
    )
  }

  return null
}
