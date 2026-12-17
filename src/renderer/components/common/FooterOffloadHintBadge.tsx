import React, { useMemo } from 'react'
import { AlertTriangle } from 'lucide-react'
import { deriveOffloadMode } from '@firefly/shared'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import type { EngineBridgeSnapshotUI } from '@/renderer/stores/engine-store'

interface FooterOffloadHintBadgeProps {
  /** 是否处于本地生成式引擎模式 */
  isLocalMode: boolean
  /** 来自 engine-store 的引擎状态快照 */
  engineSnapshot: EngineBridgeSnapshotUI | null
}

/**
 * 本地模型半卸载 / 纯处理器低速运行零黑话提示徽章（Ticket 02 / TODO #269）。
 * 严禁在用户界面暴露 n_gpu_layers、Step B1、tok/s、AbortError 等底层术语。
 */
export const FooterOffloadHintBadge: React.FC<FooterOffloadHintBadgeProps> = ({
  isLocalMode,
  engineSnapshot
}) => {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)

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
        label: t('省显存慢速运行'),
        tooltip: t(
          '当前显存空间较紧张，模型正在省显存慢速运行，单个文件分析会比平时慢一些；系统已自动放宽等待时长，如需提速可在模型管理中切换更轻量的模型。'
        )
      }
    }
    if (mode === 'cpu') {
      return {
        mode,
        label: t('处理器慢速运行'),
        tooltip: t(
          '当前未启用显卡加速，模型正在使用处理器慢速运行，单个文件分析会比平时慢一些；系统已自动放宽等待时长，如需提速可在模型管理中切换更轻量的模型或检查显卡驱动。'
        )
      }
    }
    return null
  }, [isLocalMode, engineSnapshot, activeLanguage])

  if (!hint) {
    return null
  }

  return (
    <span
      data-testid="footer-offload-slow-badge"
      data-offload-mode={hint.mode}
      title={hint.tooltip}
      className="inline-flex items-center gap-1 shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
    >
      <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
      <span>{hint.label}</span>
    </span>
  )
}
