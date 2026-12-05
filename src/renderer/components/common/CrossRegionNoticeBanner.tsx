import React, { useState, useEffect } from 'react'
import { Info, X } from 'lucide-react'
import { t } from '@app/languages'
import { useAppRegion } from '../../lib/app-region'

const STORAGE_KEY = 'firefly_dismissed_cross_region_notice_v4'

/**
 * 跨区域覆盖安装历史数据感知提示条 (Spec v2.0 / Ticket 04)
 * 订阅主进程异步三态 `useAppRegion().peerDataStatus`：
 * 仅在 `'present'` 且用户未关闭时提供非阻断轻量说明；`'absent'` 与 `'unknown'` 均静默隐藏。
 */
export const CrossRegionNoticeBanner: React.FC = () => {
  const regionState = useAppRegion()
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    try {
      if (localStorage.getItem(STORAGE_KEY) === 'true') {
        setDismissed(true)
      }
    } catch {
      // safe fallback
    }
  }, [])

  const handleDismiss = () => {
    setDismissed(true)
    try {
      localStorage.setItem(STORAGE_KEY, 'true')
    } catch {}
  }

  if (dismissed || regionState.peerDataStatus !== 'present') {
    return null
  }

  const peerRegion = regionState.activeRegion === 'cn' ? 'intl' : 'cn'
  const noticeText =
    peerRegion === 'intl'
      ? t('提示：检测到您曾安装过国际版，历史数据保存在原目录中，两个区域的数据相互独立。')
      : t('提示：检测到您曾安装过国内版，历史数据保存在原目录中，两个区域的数据相互独立。')

  return (
    <div
      data-testid="cross-region-notice-banner"
      className="w-full bg-sky-500/10 dark:bg-sky-950/40 border-b border-sky-500/20 px-4 py-2 flex items-center justify-between text-xs text-sky-800 dark:text-sky-200 transition-all z-[999]"
    >
      <div className="flex items-center gap-2 overflow-hidden text-ellipsis whitespace-nowrap">
        <Info className="w-3.5 h-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
        <span>{noticeText}</span>
      </div>
      <button
        type="button"
        onClick={handleDismiss}
        className="p-1 rounded-md text-sky-600 dark:text-sky-400 hover:bg-sky-500/15 transition-colors shrink-0 ml-2"
        aria-label={t('关闭提示')}
        title={t('关闭提示')}
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}
