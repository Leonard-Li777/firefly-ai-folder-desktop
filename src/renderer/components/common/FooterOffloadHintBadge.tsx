import React, { useEffect, useMemo, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { deriveOffloadMode } from '@firefly/shared'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import type { EngineBridgeSnapshotUI } from '@/renderer/stores/engine-store'

const TICKER_INTERVAL_MS = 4000

interface FooterOffloadHintBadgeProps {
  /** 是否处于本地生成式引擎模式 */
  isLocalMode: boolean
  /** 来自 engine-store 的引擎状态快照 */
  engineSnapshot: EngineBridgeSnapshotUI | null
}

/**
 * 本地模型半卸载 / 纯处理器低速运行零黑话提示徽章（Ticket 02 / TODO #269）。
 * 严禁在用户界面暴露 n_gpu_layers、Step B1、tok/s、AbortError 等底层术语。
 * 轮播展示当前慢速状态与释放显存操作建议，悬停或聚焦时暂停轮播。
 */
export const FooterOffloadHintBadge: React.FC<FooterOffloadHintBadgeProps> = ({
  isLocalMode,
  engineSnapshot
}) => {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const [activeIndex, setActiveIndex] = useState(0)
  const [isPaused, setIsPaused] = useState(false)

  const hint = useMemo(() => {
    if (!isLocalMode || !engineSnapshot) {
      return null
    }
    const rawStatus = engineSnapshot.raw?.status
    if (rawStatus !== 'ready' && rawStatus !== 'processing') {
      return null
    }
    const mode = deriveOffloadMode(
      engineSnapshot.raw?.runtime_params,
      engineSnapshot.backend ?? engineSnapshot.raw?.active_backend ?? engineSnapshot.raw?.backend
    )
    if (mode === 'partial') {
      return {
        mode,
        slides: [
          { id: 'status' as const, label: t('省显存慢速运行') },
          { id: 'action' as const, label: t('请关闭占用显存的软件') }
        ],
        tooltip: t(
          '当前显存空间较紧张，模型正在省显存慢速运行，单个文件分析会比平时慢一些；系统已自动放宽等待时长，如需提速可在模型管理中切换更轻量的模型。'
        )
      }
    }
    if (mode === 'cpu') {
      return {
        mode,
        slides: [
          { id: 'status' as const, label: t('处理器慢速运行') },
          { id: 'action' as const, label: t('请关闭占用显存的软件') }
        ],
        tooltip: t(
          '当前未启用显卡加速，模型正在使用处理器慢速运行，单个文件分析会比平时慢一些；系统已自动放宽等待时长，如需提速可在模型管理中切换更轻量的模型或检查显卡驱动。'
        )
      }
    }
    return null
  }, [isLocalMode, engineSnapshot, activeLanguage])

  const hintMode = hint?.mode ?? null
  const slideCount = hint?.slides.length ?? 0

  useEffect(() => {
    setActiveIndex(0)
  }, [hintMode])

  useEffect(() => {
    if (slideCount <= 1 || isPaused) {
      return
    }
    const timer = window.setInterval(() => {
      setActiveIndex(prev => (prev + 1) % slideCount)
    }, TICKER_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [slideCount, isPaused])

  if (!hint) {
    return null
  }

  const currentSlide = hint.slides[activeIndex % hint.slides.length]

  return (
    <span
      data-testid="footer-offload-slow-badge"
      data-offload-mode={hint.mode}
      data-active-slide={currentSlide.id}
      title={hint.tooltip}
      onMouseEnter={() => setIsPaused(true)}
      onMouseLeave={() => setIsPaused(false)}
      onFocus={() => setIsPaused(true)}
      onBlur={() => setIsPaused(false)}
      className="inline-flex items-center gap-1 shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300 overflow-hidden"
    >
      <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
      <span
        key={`${hint.mode}-${currentSlide.id}`}
        className="inline-block whitespace-nowrap transition-all duration-300 animate-in fade-in slide-in-from-bottom-1"
      >
        {currentSlide.label}
      </span>
    </span>
  )
}
