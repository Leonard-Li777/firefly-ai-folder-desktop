import React from 'react'
import { cn } from '../../../lib/utils'

export type UnifiedProgressTone = 'active' | 'paused' | 'done' | 'failed' | 'idle'

export interface QueueUnifiedProgressBarProps {
  pct: number
  label?: string
  tone: UnifiedProgressTone
  title?: string
  className?: string
}

/**
 * 四队列统一 22px 圆角胶囊进度条（对齐 Demo HTML `renderUnifiedProgressBar`）：
 * 左侧阶段短标签 + 右侧 tabular-nums 百分比，支持五态着色与 active 微光动画。
 */
export const QueueUnifiedProgressBar: React.FC<QueueUnifiedProgressBarProps> = ({
  pct,
  label,
  tone,
  title,
  className
}) => {
  const safePct = Math.max(0, Math.min(100, Math.round(Number.isFinite(pct) ? pct : 0)))

  let trackCls = 'border-border bg-muted/60 text-muted-foreground'
  let fillCls = 'bg-muted-foreground/20'
  let shimmerCls = ''

  if (tone === 'active') {
    trackCls = 'border-primary/40 bg-primary/[0.07] text-primary'
    fillCls = 'bg-primary/25'
    shimmerCls = 'bar-shimmer'
  } else if (tone === 'done') {
    trackCls = 'border-emerald-500/35 bg-emerald-500/[0.07] text-emerald-700 dark:text-emerald-400'
    fillCls = 'bg-emerald-500/25'
  } else if (tone === 'failed') {
    trackCls = 'border-rose-500/35 bg-rose-500/[0.07] text-rose-600 dark:text-rose-400'
    fillCls = 'bg-rose-500/25'
  } else if (tone === 'paused') {
    trackCls = 'border-cyan-500/30 bg-cyan-500/[0.06] text-cyan-700 dark:text-cyan-400'
    fillCls = 'bg-cyan-500/22'
  }

  return (
    <div
      data-tone={tone}
      title={title}
      className={cn(
        'relative w-full h-[22px] rounded-md border overflow-hidden select-none',
        trackCls,
        shimmerCls,
        className
      )}
    >
      <div
        className={cn('absolute inset-y-0 left-0 transition-all duration-300', fillCls)}
        style={{ width: `${safePct}%` }}
      />
      <div className="relative z-10 h-full px-2 flex items-center justify-between gap-1.5 text-xs">
        <span className="truncate font-medium">{label || ''}</span>
        <span className="font-mono font-semibold tabular-nums shrink-0">{safePct}%</span>
      </div>
    </div>
  )
}
