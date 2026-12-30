import React from 'react'
import {
  CheckCircle2,
  ExternalLink,
  Heart,
  Mail,
  MessageCircle,
  RefreshCw,
  ShieldCheck,
  Sparkles
} from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import { Button } from '../ui/button'
import { MaterialIcon } from '../../lib/utils'
import { openExternalLink } from '../../lib/external-link'
import {
  ALIGHT_GITHUB_REPO_URL,
  ALIGHT_SITE_ORIGIN,
  buildOfficialUpdatesUrl,
  getOfficialSiteDomain,
  getSupportEmail,
  getTelegramChannelUrl,
  GITHUB_REPO_URL,
  TELEGRAM_OFFICIAL_HANDLE,
  TELEGRAM_OFFICIAL_URL,
  ZHIHU_COMMUNITY_URL
} from '../../lib/marketing-link'
import { useAppRegion } from '../../lib/app-region'
import { shouldUseCnCommunity } from '../../lib/community-audience'
import { useConfigStore } from '../../stores/config-store'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { compareVersions } from '@firefly/shared'
import { EditionFeatureGate, EditionUpgradeLink, useEditionCapability } from '../edition'
import {
  canUseStandaloneUpdater,
  isStoreManagedState,
  MS_STORE_PDP_URI,
  MS_STORE_WEB_URL,
  normalizeStrictSemver,
  resolveChannelChangelog,
  selectNextVersionInfo,
  type UpdateStatePayload
} from '../../../shared/types/update-state'
import { UpdateChangelogDialog } from '../update/UpdateChangelogDialog'
const appLogo = new URL('../../assets/logo_128.png', import.meta.url).href
const alightLogo = new URL('../../assets/logo_alight.png', import.meta.url).href

interface AboutDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

// 开源第三方致谢（平铺名单，覆盖系统用到的框架/库/模型/基础设施）。name 为原文不翻译。
const getOpenSourceNotices = () => [
  { name: 'Electron', url: 'https://github.com/electron/electron' },
  { name: 'React', url: 'https://github.com/facebook/react' },
  { name: 'TypeScript', url: 'https://github.com/microsoft/TypeScript' },
  { name: 'Vite', url: 'https://github.com/vitejs/vite' },
  { name: 'pnpm', url: 'https://github.com/pnpm/pnpm' },
  { name: 'Tailwind CSS', url: 'https://github.com/tailwindlabs/tailwindcss' },
  { name: 'Radix UI', url: 'https://github.com/radix-ui/primitives' },
  { name: 'zustand', url: 'https://github.com/pmndrs/zustand' },
  { name: 'lucide', url: 'https://github.com/lucide-icons/lucide' },
  { name: 'Electron Forge', url: 'https://github.com/electron/forge' },
  { name: 'llama.cpp', url: 'https://github.com/ggml-org/llama.cpp' },
  { name: 'Flyfish Viewer (@file-viewer)', url: 'https://github.com/flyfish-dev/file-viewer' },
  { name: 'pdf.js', url: 'https://github.com/mozilla/pdf.js' },
  { name: 'epub.js', url: 'https://github.com/futurepress/epub.js' },
  { name: 'sharp', url: 'https://github.com/lovell/sharp' },
  { name: 'FFmpeg', url: 'https://ffmpeg.org' },
  { name: 'SQLite', url: 'https://www.sqlite.org' },
  { name: 'better-sqlite3', url: 'https://github.com/WiseLibs/better-sqlite3' },
  { name: 'Supabase', url: 'https://github.com/supabase/supabase' },
  { name: 'PostHog', url: 'https://github.com/PostHog/posthog' },
  { name: 'pinyin-pro', url: 'https://github.com/zh-lx/pinyin-pro' },
  { name: 'jszip', url: 'https://github.com/Stuk/jszip' },
  { name: 'fastfetch', url: 'https://github.com/fastfetch-cli/fastfetch' },
  { name: 'markitdown', url: 'https://github.com/microsoft/markitdown' },
  { name: 'Hugging Face', url: 'https://huggingface.co' },
  { name: 'ModelScope', url: 'https://modelscope.cn' },
  { name: 'Gemma', url: 'https://github.com/google-deepmind/gemma' },
  { name: 'Qwen', url: 'https://github.com/QwenLM' },
  { name: 'MiniCPM', url: 'https://github.com/OpenBMB/MiniCPM' },
  { name: 'LFM (Liquid AI)', url: 'https://github.com/Liquid4All' }
]

export const AboutDialog: React.FC<AboutDialogProps> = ({ open, onOpenChange }) => {
  const { activeRegion } = useAppRegion()
  const { activeLanguage } = useVoerkaI18n(i18nScope)
  const isCnCommunity = shouldUseCnCommunity({
    region: activeRegion,
    language: activeLanguage
  })
  const supportEmail = getSupportEmail(activeRegion)
  const telegramChannelUrl = getTelegramChannelUrl(isCnCommunity ? 'cn' : 'intl')
  const [omniVersion, setOmniVersion] = React.useState<string>('')
  const [isCheckingUpdate, setIsCheckingUpdate] = React.useState(false)
  const [isStartingDownload, setIsStartingDownload] = React.useState(false)
  const [isTogglingAutoUpdate, setIsTogglingAutoUpdate] = React.useState(false)
  const [showChangelogModal, setShowChangelogModal] = React.useState(false)
  const [updateFeedback, setUpdateFeedback] = React.useState<{
    type: 'latest' | 'available' | 'error'
    text: string
  } | null>(null)
  const [updateState, setUpdateState] = React.useState<UpdateStatePayload | null>(null)
  const config = useConfigStore(s => s.config)
  const nextVersion = selectNextVersionInfo(config as Record<string, unknown> | null | undefined)
  const isStoreManaged = isStoreManagedState(updateState)
  const canStandaloneUpdate = canUseStandaloneUpdater(updateState)
  const isMsixStore = updateState?.distributionChannel === 'msix'
  const changelog = updateState
    ? resolveChannelChangelog(nextVersion, updateState.distributionChannel)
    : null
  const canViewChangelog = Boolean(
    updateState !== null &&
    changelog !== null &&
    (changelog.releaseNotes !== null ||
      compareVersions(
        changelog.targetVersion,
        normalizeStrictSemver(updateState.currentVersion) ?? '0.0.0'
      ) === 1)
  )

  React.useEffect(() => {
    if (!open) {
      setShowChangelogModal(false)
      return
    }
    if (window.electronAPI?.getOmniVersion) {
      window.electronAPI
        .getOmniVersion()
        .then(v => {
          if (v) setOmniVersion(v)
        })
        .catch(() => {})
    }
    if (!window.electronAPI?.update) return
    let active = true
    window.electronAPI.update
      .getState()
      .then(state => {
        if (active && state) setUpdateState(state)
      })
      .catch(err => {
        console.warn('[AboutDialog] 获取自动更新状态失败:', err)
      })
    const unsubscribe = window.electronAPI.update.onStatusChanged(state => {
      if (!active) return
      setUpdateState(state)
      if (
        state.status === 'downloading' ||
        state.status === 'downloaded' ||
        state.status === 'installing'
      ) {
        setUpdateFeedback(prev =>
          prev && (prev.type === 'latest' || prev.type === 'error') ? null : prev
        )
      }
    })
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [open])

  const handleCheckUpdate = async () => {
    if (isCheckingUpdate || !canStandaloneUpdate || !window.electronAPI?.update) {
      return
    }
    setIsCheckingUpdate(true)
    setUpdateFeedback(null)
    try {
      const state = await window.electronAPI.update.check(true)
      setUpdateState(state)
      if (state.status === 'not-available') {
        setUpdateFeedback({ type: 'latest', text: t('当前已是最新版本') })
      } else if (
        state.status === 'available' ||
        state.status === 'downloading' ||
        state.status === 'downloaded'
      ) {
        setUpdateFeedback({
          type: 'available',
          text: t('发现新版本 v{version}', { version: state.latestVersion || '' })
        })
      } else if (state.status === 'error') {
        setUpdateFeedback({ type: 'error', text: t('检查更新失败，请稍后重试') })
      }
    } catch {
      setUpdateFeedback({ type: 'error', text: t('检查更新失败，请稍后重试') })
    } finally {
      setIsCheckingUpdate(false)
    }
  }

  const handleStartDownload = async () => {
    if (isStartingDownload || !window.electronAPI?.update) return
    setIsStartingDownload(true)
    try {
      await window.electronAPI.update.download()
    } catch (err) {
      console.warn('[AboutDialog] 启动更新下载失败:', err)
      setUpdateFeedback({ type: 'error', text: t('下载更新失败，请稍后重试') })
    } finally {
      setIsStartingDownload(false)
    }
  }

  const handleToggleAutoUpdate = async (nextChecked: boolean) => {
    if (isTogglingAutoUpdate || !canStandaloneUpdate || !window.electronAPI?.update) {
      return
    }
    setIsTogglingAutoUpdate(true)
    try {
      const next = await window.electronAPI.update.setAutoUpdateEnabled(nextChecked, {
        triggerCheck: false
      })
      setUpdateState(next)
      setUpdateFeedback(null)
    } catch (err) {
      console.warn('[AboutDialog] 切换自动更新开关失败:', err)
      setUpdateFeedback({ type: 'error', text: t('更新设置保存失败，请稍后重试') })
    } finally {
      setIsTogglingAutoUpdate(false)
    }
  }

  const handleOpenMsStore = async () => {
    try {
      // ms-windows-store:// 协议不走仅限 http/https 的 openExternalLink，直调受主进程白名单保护的 openExternal
      const result = await window.electronAPI?.utils?.openExternal?.(MS_STORE_PDP_URI)
      if (!result?.success) {
        await openExternalLink(MS_STORE_WEB_URL)
      }
    } catch {
      await openExternalLink(MS_STORE_WEB_URL)
    }
  }

  const openSourceNotices = getOpenSourceNotices()

  const isAlightBrand = !useEditionCapability('organize')

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-xl max-h-[85vh] p-0 gap-0 overflow-hidden flex flex-col rounded-2xl border border-border/80 shadow-2xl">
          <DialogHeader className="sr-only">
            <DialogTitle>{isAlightBrand ? t('关于萤核千寻') : t('关于萤核智能文件夹')}</DialogTitle>
            <DialogDescription>
              {isAlightBrand
                ? t('查看萤核千寻版本、引擎状态、隐私承诺与更新信息')
                : t('查看萤核智能文件夹版本、引擎状态、隐私承诺、开源致谢与更新信息')}
            </DialogDescription>
          </DialogHeader>

          {/* 顶部品牌 Hero 区块 */}
          <div className="relative px-6 pt-7 pb-5 border-b border-border/60 bg-gradient-to-b from-primary/[0.08] via-primary/[0.03] to-transparent shrink-0">
            <div className="flex flex-col items-center text-center">
              <div className="w-16 h-16 rounded-2xl bg-card border border-border/70 shadow-md p-2 flex items-center justify-center mb-3">
                <img
                  src={isAlightBrand ? alightLogo : appLogo}
                  alt={isAlightBrand ? t('萤核千寻') : t('萤核智能文件夹')}
                  className="w-full h-full object-contain rounded-xl"
                />
              </div>

              <h2 className="text-xl font-bold tracking-tight text-foreground">
                {isAlightBrand ? t('萤核千寻') : t('萤核智能文件夹')}
              </h2>
              <p className="text-xs sm:text-sm text-muted-foreground mt-1 max-w-md leading-relaxed">
                {isAlightBrand
                  ? t('免费、本地离线的桌面智能搜文件工具，兼容所有硬件（含低配轻薄本）')
                  : t('本地优先的 AI 智能文件整理与检索助手，让杂乱资料自动井井有条')}
              </p>

              {/* 版本与引擎信息胶囊 */}
              <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-primary/10 text-primary border border-primary/20">
                  {t('版本 {version}', { version: __APP_VERSION__ || '1.0.0' })}
                </span>
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-muted/70 text-muted-foreground border border-border/60">
                  <Sparkles className="w-3 h-3 text-primary/70" />
                  <span>
                    {omniVersion ? `Firefly Omni v${omniVersion}` : `Firefly Omni ${t('引擎')}`}
                  </span>
                </span>
              </div>

              {/* 快捷操作栏：检查更新（Fail-Closed：首帧未就绪时禁用，商店托管时隐藏） + 官网 + GitHub */}
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {!isStoreManaged && (
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    className="h-8 text-xs px-3.5 shadow-xs"
                    disabled={!canStandaloneUpdate || isCheckingUpdate}
                    onClick={handleCheckUpdate}
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 mr-1.5 ${isCheckingUpdate ? 'animate-spin' : ''}`}
                    />
                    {isCheckingUpdate ? t('正在检查更新...') : t('检查更新')}
                  </Button>
                )}
                {isStoreManaged && isMsixStore && (
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    className="h-8 text-xs px-3.5 shadow-xs"
                    onClick={() => {
                      void handleOpenMsStore()
                    }}
                  >
                    <ExternalLink className="w-3.5 h-3.5 mr-1.5" />
                    {t('前往 Microsoft Store 检查更新')}
                  </Button>
                )}
                {isAlightBrand ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 text-xs px-3 bg-card/80 hover:bg-card"
                    onClick={() => {
                      void openExternalLink(buildOfficialUpdatesUrl(__APP_VERSION__))
                    }}
                  >
                    <MaterialIcon icon="update" className="mr-1.5 text-sm" />
                    {t('查看更新日志')}
                    <ExternalLink className="w-3 h-3 ml-1 opacity-60" />
                  </Button>
                ) : (
                  canViewChangelog && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 text-xs px-3 bg-card/80 hover:bg-card"
                      onClick={() => setShowChangelogModal(true)}
                    >
                      <MaterialIcon icon="update" className="mr-1.5 text-sm" />
                      {t('查看更新日志')}
                    </Button>
                  )
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 text-xs px-3 bg-card/80 hover:bg-card"
                  onClick={() =>
                    openExternalLink(isAlightBrand ? ALIGHT_SITE_ORIGIN : getOfficialSiteDomain())
                  }
                >
                  <MaterialIcon icon="language" className="mr-1.5 text-sm" />
                  {t('访问官网')}
                  <ExternalLink className="w-3 h-3 ml-1 opacity-60" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 text-xs px-3 bg-card/80 hover:bg-card"
                  onClick={() =>
                    openExternalLink(isAlightBrand ? ALIGHT_GITHUB_REPO_URL : GITHUB_REPO_URL)
                  }
                >
                  <MaterialIcon icon="code" className="mr-1.5 text-sm" />
                  GitHub
                  <ExternalLink className="w-3 h-3 ml-1 opacity-60" />
                </Button>
              </div>

              {canStandaloneUpdate && (
                <label
                  className="mt-2.5 inline-flex items-center gap-2 text-xs text-muted-foreground select-none cursor-pointer"
                  title={t(
                    '开启后将在后台自动检查并准备新版本；关闭后仅在发现新版本时提醒查看更新日志'
                  )}
                >
                  <input
                    type="checkbox"
                    checked={Boolean(updateState.autoUpdateEnabled)}
                    disabled={isTogglingAutoUpdate}
                    onChange={e => {
                      void handleToggleAutoUpdate(e.target.checked)
                    }}
                    className="h-3.5 w-3.5 rounded border-border accent-primary cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
                  />
                  <span>{t('启用自动更新')}</span>
                </label>
              )}

              {isStoreManaged && (
                <p className="mt-2.5 text-xs text-muted-foreground">
                  {t('当前版本由应用商店管理更新')}
                </p>
              )}

              {canStandaloneUpdate &&
                (updateFeedback ||
                  updateState?.status === 'available' ||
                  updateState?.status === 'downloading' ||
                  updateState?.status === 'downloaded' ||
                  updateState?.status === 'installing') && (
                  <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2 animate-in fade-in duration-200">
                    {updateFeedback && (
                      <p
                        className={`text-xs font-medium ${
                          updateFeedback.type === 'latest'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : updateFeedback.type === 'available'
                              ? 'text-primary'
                              : 'text-destructive'
                        }`}
                      >
                        {updateFeedback.text}
                      </p>
                    )}
                    {updateState?.status === 'available' && (
                      <Button
                        type="button"
                        variant="default"
                        size="sm"
                        className="h-7 text-xs px-2.5"
                        disabled={isStartingDownload}
                        onClick={handleStartDownload}
                      >
                        <MaterialIcon icon="download" className="mr-1 text-sm" />
                        {t('立即下载更新')}
                      </Button>
                    )}
                    {updateState?.status === 'downloading' && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="h-7 text-xs px-2.5"
                        disabled
                      >
                        <MaterialIcon icon="downloading" className="mr-1 text-sm animate-pulse" />
                        {t('下载更新中{percent}%', {
                          percent: Math.round(updateState.progress?.percent ?? 0)
                        })}
                      </Button>
                    )}
                    {(updateState?.status === 'downloaded' ||
                      updateState?.status === 'installing') &&
                      (() => {
                        let isOverwriteGuidePlatform = false
                        try {
                          const p = window.electronAPI?.utils?.getPlatform?.()
                          isOverwriteGuidePlatform = p === 'darwin' || p === 'linux'
                        } catch {
                          isOverwriteGuidePlatform = false
                        }
                        return (
                          <Button
                            type="button"
                            variant="default"
                            size="sm"
                            className="h-7 text-xs px-2.5"
                            disabled={updateState.status === 'installing'}
                            onClick={() => {
                              if (updateState.status === 'downloaded') {
                                void window.electronAPI?.update?.quitAndInstall().catch(err => {
                                  console.warn('[AboutDialog] 触发重启安装失败:', err)
                                  setUpdateFeedback({
                                    type: 'error',
                                    text: t('重启安装失败，请稍后重试')
                                  })
                                })
                              }
                            }}
                          >
                            <MaterialIcon
                              icon={
                                updateState.status === 'installing'
                                  ? 'sync'
                                  : isOverwriteGuidePlatform
                                    ? 'open_in_new'
                                    : 'restart_alt'
                              }
                              className={`mr-1 text-sm ${updateState.status === 'installing' ? 'animate-spin' : ''}`}
                            />
                            {updateState.status === 'installing'
                              ? t('正在准备安装...')
                              : isOverwriteGuidePlatform
                                ? t('打开安装包完成更新')
                                : t('立即重启更新')}
                          </Button>
                        )
                      })()}
                  </div>
                )}
            </div>
          </div>

          {/* 主体内容滚动区 */}
          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 space-y-3.5">
            {/* 关于作品与开源许可 */}
            {isAlightBrand ? (
              <>
                <div className="rounded-xl border border-border/60 bg-card p-4 shadow-2xs space-y-2.5">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                      <Sparkles className="w-3.5 h-3.5" />
                    </span>
                    <h3 className="text-xs sm:text-sm font-semibold text-foreground">
                      {t('关于作者')}
                    </h3>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t('萤核千寻由独立开发者（seaeye）开发，仍在持续进化中，欢迎随时交流与反馈。')}
                  </p>
                  <div className="pt-2 border-t border-border/40 flex flex-wrap items-center justify-end gap-2 text-[11px] text-muted-foreground">
                    <span className="font-mono opacity-80">
                      {t('© 2026 萤核千寻. All rights reserved.')}
                    </span>
                  </div>
                </div>

                {/* 同作者旗舰产品推荐：萤核智能文件夹 */}
                <div className="rounded-xl border border-primary/25 bg-primary/[0.04] dark:bg-primary/[0.07] p-4 shadow-2xs space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="w-6 h-6 rounded-lg bg-primary/15 text-primary flex items-center justify-center shrink-0">
                        <Sparkles className="w-3.5 h-3.5" />
                      </span>
                      <h3 className="text-xs sm:text-sm font-semibold text-foreground">
                        {t('同作者旗舰神器 · 萤核智能文件夹')}
                      </h3>
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 shrink-0">
                        {t('开源免费')}
                      </span>
                    </div>
                    <EditionUpgradeLink
                      slot="about_dialog_full_edition"
                      variant="muted-inline"
                      className="inline-flex items-center justify-center rounded-md border border-input h-7 text-xs px-2.5 bg-card/80 hover:bg-card text-foreground no-underline hover:no-underline shrink-0"
                    >
                      {t('了解详情')}
                      <ExternalLink className="w-3 h-3 ml-1 opacity-60" />
                    </EditionUpgradeLink>
                  </div>
                  <p className="text-xs leading-relaxed text-foreground/90">
                    {t(
                      '此外，作者还历时两年全职独立打磨了高端文件整理神器「萤核智能文件夹」。除完整包含萤核千寻的所有功能外，还进一步提供：'
                    )}
                  </p>
                  <ul className="space-y-1.5 text-xs text-muted-foreground">
                    {[
                      {
                        title: t('3 小时超长视频完整搜索与双语字幕'),
                        desc: t('支持长达 3 小时的视频内容完整检索，并配备双语字幕')
                      },
                      {
                        title: t('更自然的完整智能文件名与文件描述'),
                        desc: t('自动生成通顺易懂的完整智能命名与详细内容摘要')
                      },
                      {
                        title: t('强大多维虚拟目录与本地 AI 自动整理分类'),
                        desc: t('按多维度自动归类并一键智能整理，告别手动建文件夹')
                      },
                      {
                        title: t('零磁盘占用无损导出，任意软件直接打开'),
                        desc: t(
                          '支持导出整理后的目录并用任意软件直接打开，不占任何磁盘空间，也无需挪动你的原目录与文件'
                        )
                      },
                      {
                        title: t('支持导出为真实目录'),
                        desc: t('一键落地整理方案为真实目录，还你一个清爽的桌面和下载目录')
                      }
                    ].map((item, idx) => (
                      <li key={idx} className="flex items-start gap-2 leading-relaxed">
                        <CheckCircle2 className="w-3.5 h-3.5 text-primary shrink-0 mt-0.5" />
                        <span>
                          <strong className="font-medium text-foreground/90">{item.title}</strong>
                          {t('：')}
                          {item.desc}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              </>
            ) : (
              <div className="rounded-xl border border-border/60 bg-card p-4 shadow-2xs space-y-2.5">
                <p className="text-xs sm:text-[13px] leading-relaxed text-foreground/90">
                  {t(
                    '萤核智能文件夹由（seaeye）历时两年全职独立打磨，仍在持续进化中，欢迎随时交流与反馈。'
                  )}
                </p>
                <div className="pt-2 border-t border-border/40 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span>{t('桌面端核心业务逻辑基于 CC BY-NC-SA 4.0 协议开源发布')}</span>
                  <span className="font-mono opacity-80">
                    {t('© 2026 萤核智能文件夹. All rights reserved.')}
                  </span>
                </div>
              </div>
            )}

            {/* 官方社区与支持 */}
            <div className="rounded-xl border border-border/60 bg-card p-4 shadow-2xs space-y-2.5">
              <div className="flex items-center gap-2">
                <span className="w-6 h-6 rounded-lg bg-sky-500/10 text-sky-600 dark:text-sky-400 flex items-center justify-center shrink-0">
                  <MessageCircle className="w-3.5 h-3.5" />
                </span>
                <h3 className="text-xs sm:text-sm font-semibold text-foreground">
                  {t('官方社区与支持')}
                </h3>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {isCnCommunity && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs px-2.5"
                    onClick={() => openExternalLink(ZHIHU_COMMUNITY_URL)}
                  >
                    {t('知乎官方圈子')}
                    <ExternalLink className="w-3 h-3 ml-1 opacity-60" />
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs px-2.5"
                  onClick={() => openExternalLink(telegramChannelUrl)}
                >
                  {isCnCommunity ? t('Telegram 中文频道') : t('Telegram 国际频道')}
                  <ExternalLink className="w-3 h-3 ml-1 opacity-60" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs px-2.5"
                  onClick={() => openExternalLink(TELEGRAM_OFFICIAL_URL)}
                >
                  Telegram: {TELEGRAM_OFFICIAL_HANDLE}
                  <ExternalLink className="w-3 h-3 ml-1 opacity-60" />
                </Button>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs text-muted-foreground bg-muted/50 border border-border/50">
                  <Mail className="w-3 h-3 shrink-0" />
                  <span className="font-mono select-all">{supportEmail}</span>
                </span>
              </div>
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                {isCnCommunity
                  ? t('在 Telegram 中文频道底部点击「讨论」即可进入「萤核智能文件夹 Chat」交流群')
                  : t(
                      '在 Telegram 国际频道底部点击「Discuss」即可进入「Firefly_AI_Folder Chat」交流群'
                    )}
              </p>
            </div>

            {/* 隐私与安全承诺（萤核千寻不展示） */}
            <EditionFeatureGate capability="organize">
              <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/[0.04] dark:bg-emerald-500/[0.06] p-4 space-y-2.5">
                <div className="flex items-center gap-2">
                  <span className="w-6 h-6 rounded-lg bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                    <ShieldCheck className="w-3.5 h-3.5" />
                  </span>
                  <h3 className="text-xs sm:text-sm font-semibold text-foreground">
                    {t('隐私与安全承诺')}
                  </h3>
                </div>
                <ul className="space-y-1.5 text-xs text-muted-foreground">
                  {[
                    t('本地优先分析：私有目录所有分析均在本地完成，不上传任何文件内容与分析记录'),
                    t('原始文件零破坏：通过虚拟目录树智能归档，绝不擅自移动或篡改磁盘原文件'),
                    t('最小化诊断日志：仅收集必要的脱敏异常信息，用于排查故障与持续优化体验'),
                    t('数据绝不外泄：绝不向任何第三方共享用户数据，核心业务逻辑开源可审查'),
                    t('支持离线运行：企业版支持纯内网完全离线部署，满足高安全合规场景')
                  ].map((item, idx) => (
                    <li key={idx} className="flex items-start gap-2 leading-relaxed">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </EditionFeatureGate>

            {/* 开源第三方致谢 */}
            <div className="rounded-xl border border-border/60 bg-card p-4 shadow-2xs space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="w-6 h-6 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                    <Heart className="w-3.5 h-3.5" />
                  </span>
                  <h3 className="text-xs sm:text-sm font-semibold text-foreground">
                    {t('开源致谢')}
                  </h3>
                </div>
                <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                  Open Source Notices
                </span>
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {t('感谢以下优秀开源项目与社区的持续贡献（节选部分核心依赖）：')}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {openSourceNotices.map(n => (
                  <a
                    key={n.name}
                    href={n.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={e => {
                      e.preventDefault()
                      openExternalLink(n.url)
                    }}
                    className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium border border-border/60 bg-muted/40 text-foreground/80 hover:bg-primary/10 hover:border-primary/30 hover:text-primary transition-colors"
                  >
                    {n.name}
                  </a>
                ))}
              </div>
              <div className="pt-2 border-t border-border/40 space-y-1 text-[11px] text-muted-foreground leading-relaxed">
                <p>
                  <strong className="font-medium text-foreground/85">FFmpeg / FFprobe</strong>{' '}
                  <span className="font-mono opacity-80">(N-126303-g9f35e220ff-20260827)</span>
                  {' — '}
                  <a
                    href="https://www.gnu.org/licenses/gpl-3.0.html"
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={e => {
                      e.preventDefault()
                      openExternalLink('https://www.gnu.org/licenses/gpl-3.0.html')
                    }}
                    className="underline underline-offset-2 hover:text-primary transition-colors"
                  >
                    {t('GPLv3 许可证')}
                  </a>
                  {' · '}
                  <a
                    href="https://github.com/FFmpeg/FFmpeg/tree/9f35e220ff"
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={e => {
                      e.preventDefault()
                      openExternalLink('https://github.com/FFmpeg/FFmpeg/tree/9f35e220ff')
                    }}
                    className="underline underline-offset-2 hover:text-primary transition-colors"
                  >
                    {t('对应源码获取')}
                  </a>
                  {' · '}
                  <a
                    href="https://github.com/BtbN/FFmpeg-Builds"
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={e => {
                      e.preventDefault()
                      openExternalLink('https://github.com/BtbN/FFmpeg-Builds')
                    }}
                    className="underline underline-offset-2 hover:text-primary transition-colors"
                  >
                    BtbN/FFmpeg-Builds
                  </a>
                </p>
                <p className="text-muted-foreground/70 font-mono text-[10px]">
                  licenses/FFmpeg-GPLv3.txt · FFmpeg-COPYING.txt · FFmpeg-SOURCE-OFFER.txt
                </p>
              </div>
              <p className="text-[11px] text-muted-foreground/70 pt-0.5">
                {t('完整依赖清单与许可声明以源码仓库 package.json 及各项目许可证为准。')}
              </p>
            </div>
          </div>

          <DialogFooter className="px-6 py-3 border-t border-border/60 bg-muted/20 shrink-0">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 px-4 text-xs"
              onClick={() => onOpenChange(false)}
            >
              {t('关闭')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {updateState && changelog && (
        <UpdateChangelogDialog
          open={showChangelogModal}
          onOpenChange={setShowChangelogModal}
          modalSource="about-review"
          channel={updateState.distributionChannel}
          targetVersion={changelog.targetVersion}
          releaseNotes={changelog.releaseNotes}
          appUpdateState={updateState}
          activeRegion={activeRegion}
          onAutoUpdateEnabled={next => {
            setUpdateState(next)
            setUpdateFeedback(null)
          }}
        />
      )}
    </>
  )
}
