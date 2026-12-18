import React, { useEffect, useMemo, useRef, useState } from 'react'
import { MaterialIcon } from '@/renderer/lib/utils'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { usePluginCenterStore } from '@/renderer/stores/plugin-center-store'

const DONE_BANNER_DURATION_MS = 5000

/**
 * Footer 后台选配插件安装状态轻量指示器
 *
 * 解决欢迎向导结束后选配插件转为后台非阻塞安装时主界面缺乏进度可观测性的问题：
 * - 挂载即订阅插件中心下载进度，即使未打开插件中心浮层也能实时追踪后台进度；
 * - 有插件下载/安装中时展示紧凑进度胶囊，点击一键打开插件中心查看详情；
 * - 后台安装全部完成时短暂提示「插件已安装就绪」（5 秒自动收起）；
 * - 若有插件安装失败则展示可点击重试与可收起的轻量警示胶囊。
 */
export function FooterPluginInstallStatus() {
  const { t } = useVoerkaI18n(i18nScope)
  const modules = usePluginCenterStore(s => s.modules)
  const openOverlay = usePluginCenterStore(s => s.openOverlay)
  const subscribeProgress = usePluginCenterStore(s => s.subscribeProgress)

  const [showCompletedHint, setShowCompletedHint] = useState(false)
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(null)
  const prevDownloadingIdsRef = useRef<string[]>([])

  // 常驻订阅主进程插件安装进度事件（store 内部引用计数去重，不会与 PluginCenterOverlay 重复监听）
  useEffect(() => {
    const unsubscribe = subscribeProgress()
    return () => {
      unsubscribe()
    }
  }, [subscribeProgress])

  const downloadingModules = useMemo(
    () => (modules || []).filter(m => m.install_state === 'downloading'),
    [modules]
  )

  const errorModules = useMemo(
    () => (modules || []).filter(m => m.install_state === 'error'),
    [modules]
  )

  const errorKey = useMemo(
    () =>
      errorModules
        .map(m => m.id)
        .sort()
        .join(','),
    [errorModules]
  )

  // 从「有插件安装中」过渡到「全部结束、无失败且至少有一项实际进入已安装/激活态」时短暂展示就绪提示
  useEffect(() => {
    const prevIds = prevDownloadingIdsRef.current
    const currIds = downloadingModules.map(m => m.id)
    prevDownloadingIdsRef.current = currIds

    if (currIds.length > 0 || errorModules.length > 0) {
      setShowCompletedHint(false)
      return
    }

    if (prevIds.length > 0) {
      const moduleById = new Map((modules || []).map(m => [m.id, m]))
      const hasInstalledTransition = prevIds.some(id => {
        const state = moduleById.get(id)?.install_state
        return state === 'active' || state === 'installed_inactive'
      })
      if (hasInstalledTransition) {
        setShowCompletedHint(true)
      }
    }
  }, [downloadingModules, errorModules.length, modules])

  // 就绪提示独立 5 秒自动收起（避免期间 modules 引用刷新取消计时器导致提示常驻）
  useEffect(() => {
    if (!showCompletedHint) return undefined
    const timer = setTimeout(() => {
      setShowCompletedHint(false)
    }, DONE_BANNER_DURATION_MS)
    return () => clearTimeout(timer)
  }, [showCompletedHint])

  // 若错误列表发生变化，重置收起态以提示新的失败项
  useEffect(() => {
    if (!errorKey) {
      setDismissedErrorKey(null)
    }
  }, [errorKey])

  if (downloadingModules.length > 0) {
    const totalPercent = downloadingModules.reduce((acc, m) => {
      const pct = m.download_progress?.percentage ?? 0
      return acc + Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0))
    }, 0)
    const avgPercent = Math.round(totalPercent / downloadingModules.length)
    const names = downloadingModules.map(m => m.name || m.id).join('、')
    const label =
      downloadingModules.length === 1
        ? t('正在安装插件 {percent}%', { percent: avgPercent })
        : t('正在安装 {count} 个插件 {percent}%', {
            count: downloadingModules.length,
            percent: avgPercent
          })

    return (
      <>
        <span className="text-xs text-muted-foreground/30 mx-1.5">|</span>
        <button
          type="button"
          data-testid="footer-plugin-install-status"
          onClick={() => void openOverlay()}
          className="flex items-center gap-1.5 px-2.5 py-0.5 bg-blue-500/10 hover:bg-blue-500/20 text-blue-600 dark:text-blue-400 rounded-full border border-blue-500/20 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap"
          title={`${names} (${avgPercent}%) — ${t('后台正在安装选配插件，点击打开插件中心查看进度')}`}
        >
          <MaterialIcon icon="downloading" className="text-sm animate-pulse" />
          <span>{label}</span>
        </button>
      </>
    )
  }

  if (errorModules.length > 0 && dismissedErrorKey !== errorKey) {
    const names = errorModules.map(m => m.name || m.id).join('、')
    return (
      <>
        <span className="text-xs text-muted-foreground/30 mx-1.5">|</span>
        <span
          data-testid="footer-plugin-install-error"
          className="flex items-center gap-1 px-2 py-0.5 bg-amber-500/10 text-amber-700 dark:text-amber-400 rounded-full border border-amber-500/25 text-xs font-medium whitespace-nowrap"
        >
          <button
            type="button"
            data-testid="footer-plugin-install-error-btn"
            onClick={() => void openOverlay()}
            className="flex items-center gap-1 hover:underline cursor-pointer"
            title={`${names} — ${t('有选配插件安装未完成，点击打开插件中心重试')}`}
          >
            <MaterialIcon icon="error_outline" className="text-sm" />
            <span>{t('插件安装未完成')}</span>
          </button>
          <button
            type="button"
            data-testid="footer-plugin-install-error-dismiss"
            onClick={() => setDismissedErrorKey(errorKey)}
            className="ml-0.5 opacity-60 hover:opacity-100 cursor-pointer leading-none"
            title={t('收起提示')}
            aria-label={t('收起提示')}
          >
            ×
          </button>
        </span>
      </>
    )
  }

  if (showCompletedHint) {
    return (
      <>
        <span className="text-xs text-muted-foreground/30 mx-1.5">|</span>
        <button
          type="button"
          data-testid="footer-plugin-install-done"
          onClick={() => void openOverlay()}
          className="flex items-center gap-1 px-2.5 py-0.5 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-400 rounded-full border border-emerald-500/20 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap"
          title={t('选配插件已安装完成，点击查看插件中心')}
        >
          <MaterialIcon icon="check_circle" className="text-sm" />
          <span>{t('插件已安装就绪')}</span>
        </button>
      </>
    )
  }

  return null
}
