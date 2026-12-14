import React, { useEffect, useRef, useState } from 'react'
import { useVoerkaI18n } from '@voerkai18n/react'
import i18nScope from '@src/languages'
import { WelcomeStepLayout } from './WelcomeStepLayout'
import { Card, CardContent } from '@components/ui/card'
import { Button } from '@components/ui/button'
import { ProgressBar } from '@components/ui/ProgressBar'
import {
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  ArrowLeft,
  Sparkles,
  HardDrive,
  PackageOpen,
  FolderOpen,
  Wifi,
  Download,
  FileArchive,
  ShieldCheck
} from 'lucide-react'
import type { HardwareProbeResult, WelcomeSelection } from './welcome-types'
import { formatPluginErrorMessage, usePluginCenterStore } from '@stores/plugin-center-store'
import { openExternalLink } from '../../lib/external-link'
import { buildOfflineBundleDownloadUrl } from '../../lib/marketing-link'
import { useAppRegion } from '../../lib/app-region'

/**
 * 安装页的两类展示态由 installMethod 决定：
 * - 在线：进入即 installing，展示下载进度条；
 * - 离线：进入即 select_package，先展示「选择离线安装包」按钮；
 *   点击按钮后进入 picking_package（等待用户在系统文件框选中文件），
 *   用户真正确认选中文件后才切到 importing 进度态，与选包前和完成态形成清晰区分。
 */
type InstallPhase =
  | 'select_package'
  | 'picking_package'
  | 'installing'
  | 'importing'
  | 'smoke_testing'
  | 'ready'
  | 'error'

type OfflineImportStage = 'verifying' | 'extracting' | 'committing' | 'completed'

interface PluginSmokeError extends Error {
  code?: string
}

interface WelcomeStep5InstallReadyProps {
  selection: WelcomeSelection
  hardware: HardwareProbeResult
  pluginDir: string | null
  /** 从 Step 4 返回再进来时恢复已就绪态，避免重复执行下载 / 导入 */
  initialReady?: boolean
  onReady?: () => void
  onBack: () => void
  onFinish: () => void
}

function getModularApi(): any {
  if (typeof window === 'undefined') return null
  const w = window as any
  return w.electronAPI?.modularResource ?? w.modularResource ?? null
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  const val = (bytes / Math.pow(1024, i)).toFixed(1)
  return `${val} ${units[i]}`
}

/**
 * 欢迎向导 Step 5：安装与就绪
 *
 * 前 4 步只做选择，本页进入时才真正开始下载 / 导入。
 * 本页有两种 UI 展示态：在线直接进入下载进度界面；离线先给「选择离线安装包」
 * 按钮（不提前弹系统文件框），选中安装包后才切到导入进度界面。
 * 放行规则：主检索引擎安装 / 导入 + 冒烟自检通过就立刻解锁「开启智能文件管理之旅」，
 * 其余选配插件以 fire-and-forget 方式继续后台下载，不阻塞用户进入主界面。
 */
export function WelcomeStep5InstallReady({
  selection,
  hardware,
  pluginDir,
  initialReady = false,
  onReady,
  onBack,
  onFinish
}: WelcomeStep5InstallReadyProps) {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const regionState = useAppRegion()
  const storePluginDir = usePluginCenterStore(s => s.dirInfo?.currentPath || s.dirInfo?.currentDir)
  const effectivePluginDir = pluginDir || storePluginDir
  const { installMethod, selectedEngine, selectedOptionals, generativeEngineMode } = selection
  const optionalIds = Object.keys(selectedOptionals).filter(k => selectedOptionals[k])

  const isOffline = installMethod === 'offline'
  // 离线总包获取页：经 useAppRegion() 与语言映射表动态拼接 `${origin}/${lang}/download/offline#offline-bundle`
  const offlineBundleDownloadUrl = buildOfflineBundleDownloadUrl(
    regionState.activeRegion,
    activeLanguage || i18nScope?.activeLanguage
  )
  // 在线直接进入进度态；离线先停在「待选包」态，等用户点按钮才弹文件选择框
  const [phase, setPhase] = useState<InstallPhase>(
    initialReady ? 'ready' : isOffline ? 'select_package' : 'installing'
  )
  const [percentage, setPercentage] = useState(initialReady ? 100 : isOffline ? 0 : 5)
  const [downloadStats, setDownloadStats] = useState<{
    speedBytesPerSec: number
    downloadedBytes: number
    expectedBytes: number
    state?: string
  }>({
    speedBytesPerSec: 0,
    downloadedBytes: 0,
    expectedBytes: 0
  })
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  // 选配插件后台安装失败提示（禁止静默降级：失败必须让用户看见，并给出补装入口指引）
  const [backgroundError, setBackgroundError] = useState<string | null>(null)
  // 离线总包是一次性带齐全部插件，没有「后台继续下载」的概念
  const [backgroundCount, setBackgroundCount] = useState(
    initialReady && !isOffline ? optionalIds.length : 0
  )
  const [runToken, setRunToken] = useState(0)
  const [packageRequestToken, setPackageRequestToken] = useState(0)
  const [offlineImportInfo, setOfflineImportInfo] = useState<{
    stage: OfflineImportStage
    fileName?: string
  } | null>(null)
  const startedRef = useRef(false)
  const lastNonZeroSpeedRef = useRef(0)

  const isBusy =
    phase === 'picking_package' ||
    phase === 'installing' ||
    phase === 'importing' ||
    phase === 'smoke_testing'

  // 监听主引擎下载进度（只认当前选中的引擎，避免选配插件进度污染主进度条）
  useEffect(() => {
    const modular = getModularApi()
    if (!modular?.onProgress) return
    const unsub = modular.onProgress((payload: any) => {
      if (payload?.moduleId === selectedEngine) {
        if (typeof payload.percentage === 'number') {
          // 下载与解压占 0%~75% 区间，预留 75%~96% 给随后进行的引擎冷启动冒烟自检，避免直接跳到 95% 卡顿假象
          const scaled = Math.round(payload.percentage * 0.75)
          setPercentage(prev => Math.max(prev, Math.min(75, scaled)))
        }
        const incomingSpeed =
          typeof payload.speedBytesPerSec === 'number' ? payload.speedBytesPerSec : 0
        if (incomingSpeed > 0) {
          lastNonZeroSpeedRef.current = incomingSpeed
        }
        setDownloadStats({
          speedBytesPerSec: incomingSpeed,
          downloadedBytes:
            typeof payload.downloadedBytes === 'number' ? payload.downloadedBytes : 0,
          expectedBytes: typeof payload.expectedBytes === 'number' ? payload.expectedBytes : 0,
          state: payload.state
        })
      } else if (
        payload?.moduleId &&
        (payload.state === 'completed' || payload.state === 'failed')
      ) {
        setBackgroundCount(prev => Math.max(0, prev - 1))
        if (payload.state === 'failed') {
          // 选配插件装失败必须显式提示，禁止只在控制台留痕让用户完全无感
          setBackgroundError(t('有个选配插件没装上，稍后到「插件中心」点一下「下载安装」就能补上'))
        }
      }
    })
    return () => {
      unsub?.()
    }
  }, [selectedEngine])

  // 监听主进程离线包导入阶段进度：只有用户在文件框真正确认选中文件后才会收到此事件，
  // 从而严格区分「弹窗等待选文件 (picking_package)」与「正在校验/解压/写入 (importing)」
  useEffect(() => {
    if (!isOffline) return
    const modular = getModularApi()
    if (!modular?.onOfflineImportProgress) return
    const stagePercentMap: Record<OfflineImportStage, number> = {
      verifying: 20,
      extracting: 45,
      committing: 75,
      completed: 80
    }
    const unsub = modular.onOfflineImportProgress(
      (payload: { stage?: OfflineImportStage; fileName?: string; percentage?: number }) => {
        if (!payload?.stage) return
        setOfflineImportInfo({
          stage: payload.stage,
          fileName: payload.fileName
        })
        setPhase(prev =>
          prev === 'picking_package' || prev === 'select_package' || prev === 'importing'
            ? 'importing'
            : prev
        )
        const targetPct = stagePercentMap[payload.stage] ?? 40
        setPercentage(prev => Math.max(prev, targetPct))
      }
    )
    return () => {
      unsub?.()
    }
  }, [isOffline])

  // 离线大包流式解压期间平滑推进进度条（45% -> 72%），避免大体积离线包解压耗时较长时停滞不动
  const isOfflineExtracting = phase === 'importing' && offlineImportInfo?.stage === 'extracting'
  useEffect(() => {
    if (!isOfflineExtracting) return
    const timer = setInterval(() => {
      setPercentage(prev => (prev < 72 ? Math.max(45, prev + 1) : prev))
    }, 1200)
    return () => clearInterval(timer)
  }, [isOfflineExtracting])

  // 解压完成后的引擎冷启动激活与冒烟自检阶段（通常耗时 10~60s）平滑推进进度条 75% -> 96%，避免卡在 75% 停滞不动
  const isPostDownloadInit =
    phase === 'smoke_testing' ||
    (phase === 'installing' && (percentage >= 75 || downloadStats.state === 'completed'))
  useEffect(() => {
    if (!isPostDownloadInit) return
    const timer = setInterval(() => {
      setPercentage(prev => (prev < 96 ? Math.max(75, prev + 1) : prev))
    }, 900)
    return () => clearInterval(timer)
  }, [isPostDownloadInit])

  useEffect(() => {
    // React StrictMode / 从 Step 4 返回再进来时避免重复触发同一轮安装
    if (startedRef.current || initialReady) return
    // 离线态不能一进页面就调用 importOfflinePackage()——该调用会立刻弹出系统文件框。
    // 必须由用户点击「选择离线安装包」把 packageRequestToken 从 0 变成 >0 才启动。
    if (isOffline && packageRequestToken === 0) return
    startedRef.current = true

    const modular = getModularApi()
    const electron = typeof window !== 'undefined' ? (window as any).electronAPI : null

    const syncGenerativeMode = async () => {
      try {
        if (electron?.llmGateway?.setDesiredMode) {
          await electron.llmGateway.setDesiredMode(generativeEngineMode)
        }
      } catch (err) {
        console.warn('[Welcome] 同步智能起名与总结底座失败:', err)
      }
    }

    const isBaseEngineRecord = (rec: any) =>
      Boolean(
        rec &&
        (rec.capability_slot === 'base_embedding' ||
          rec.capability_slot === 'base_ai_engine' ||
          rec.id === 'engine_classic_light' ||
          rec.id === 'engine_gemma_unified')
      )

    const runOnline = async () => {
      setPhase('installing')
      setPercentage(5)
      // 1. 主检索引擎下载与解压（默认优先命中本地预置缓存，如需测试真实网络下载请配置 FIREFLY_SKIP_LOCAL_PRESET=1）
      if (modular?.install) {
        await modular.install(selectedEngine)
      }
      setPercentage(prev => Math.max(prev, 75))

      // 2. 显式参数探活冒烟自检
      setPhase('smoke_testing')
      const profile = selectedEngine.includes('classic') ? 'classic_light' : 'gemma_unified'
      if (modular?.smokeTest) {
        const smokeRes = await modular.smokeTest({ profile })
        if (!smokeRes?.success) {
          // 携带 errorCode，供 catch 里的 formatPluginErrorMessage 按码表转译大白话；
          // FAST_READY_TIMEOUT 等已知码走统一文案，未知则回退到 error 文本。
          const smokeErr: PluginSmokeError = new Error(
            smokeRes?.error || t('引擎启动遇到问题，请尝试重试或切换为极速轻巧引擎')
          )
          if (smokeRes?.errorCode) smokeErr.code = smokeRes.errorCode
          throw smokeErr
        }
      }

      // 3. 激活主库 active 状态与 Epoch
      if (modular?.updateState) {
        await modular.updateState(selectedEngine, { active: true })
      }

      await syncGenerativeMode()

      // 4. 核心主引擎与自检通过，立刻放行解锁「开启智能文件管理之旅」，绝不阻塞用户进入
      setPercentage(100)
      setPhase('ready')
      onReady?.()

      // 5. 其余选配扩展插件在后台以非阻塞方式交由主进程任务队列接管（进入主界面不中断、不丢状态）
      const totalOptionals = optionalIds.length
      if (totalOptionals > 0) {
        setBackgroundCount(totalOptionals)
        if (typeof modular?.enqueueBackgroundInstalls === 'function') {
          modular.enqueueBackgroundInstalls(optionalIds).catch((err: any) => {
            console.warn('[OnlineInstall] 排队后台选配插件安装异常:', err)
            // 排队本身失败（例如插件目录正在迁移）同样必须让用户看见，否则选配插件永远装不上
            setBackgroundError(
              t('选配插件没能开始下载，稍后到「插件中心」点一下「下载安装」就能补上')
            )
          })
        } else {
          ;(async () => {
            for (const optId of optionalIds) {
              try {
                await modular?.install?.(optId)
              } catch (err: any) {
                console.warn(`[OnlineInstall] 选配插件后台安装异常: ${optId}`, err)
              } finally {
                setBackgroundCount(prev => Math.max(0, prev - 1))
              }
            }
          })()
        }
      } else {
        setBackgroundCount(0)
      }
    }

    const runOffline = async () => {
      // 保持 picking_package 直到主进程在用户选定文件后通过 onOfflineImportProgress 推进至 importing
      setPhase('picking_package')
      setPercentage(0)

      if (modular?.abortAll) {
        await modular.abortAll()
      }
      if (!modular?.importOfflinePackage) {
        throw new Error(t('当前版本暂不支持导入离线总包'))
      }

      const imported = await modular.importOfflinePackage({
        preferredEngineId: selectedEngine,
        autoActivateModuleIds: optionalIds
      })
      if (!imported) {
        // 用户在系统文件框里点了取消：不强判为失败，退回「待选包」态即可再点一次。
        // packageRequestToken 保持 >0 且依赖不变，effect 不会自动重跑、不会连弹文件框。
        startedRef.current = false
        setOfflineImportInfo(null)
        setPhase('select_package')
        setPercentage(0)
        setErrorMessage(t('还没有挑选安装包，点下面的按钮再选一次就好'))
        return
      }

      setOfflineImportInfo(prev => ({
        stage: 'completed',
        fileName: prev?.fileName
      }))
      setPhase('importing')
      setPercentage(prev => Math.max(prev, 80))

      let importedEngine = isBaseEngineRecord(imported) ? imported : null
      if (!importedEngine && modular?.list) {
        const installedList = await modular.list({ scope: 'installed' })
        if (Array.isArray(installedList)) {
          importedEngine =
            installedList.find(
              (m: any) =>
                isBaseEngineRecord(m) &&
                (m.install_state === 'active' || m.state === 'active' || m.id === selectedEngine)
            ) ||
            installedList.find(isBaseEngineRecord) ||
            null
        }
      }

      if (!importedEngine) {
        throw new Error(t('所选离线总包中未包含核心检索引擎，请确认文件为完整的 Firefly 离线总包'))
      }

      const activeEngineId =
        importedEngine.id === 'engine_classic_light'
          ? 'engine_classic_light'
          : 'engine_gemma_unified'

      const isAlreadyActive =
        importedEngine.install_state === 'active' || importedEngine.state === 'active'
      if (modular?.updateState && !isAlreadyActive) {
        await modular.updateState(activeEngineId, { active: true })
      }

      // 激活在 Step 2 勾选的选配插件（如敏感内容过滤 perception_nsfw）
      if (modular?.updateState && optionalIds.length > 0) {
        for (const optId of optionalIds) {
          try {
            await modular.updateState(optId, { active: true })
          } catch (optErr) {
            console.warn(`[OfflineInstall] 激活选配模块 ${optId} 失败:`, optErr)
          }
        }
      }

      setPhase('smoke_testing')
      setPercentage(85)
      const profile = activeEngineId.includes('classic') ? 'classic_light' : 'gemma_unified'
      if (modular?.smokeTest) {
        const smokeRes = await modular.smokeTest({ profile })
        if (!smokeRes?.success) {
          // 与在线安装对齐：同步透传结构化 errorCode，供 catch 里的 formatPluginErrorMessage 优先按码表转译
          const smokeErr: PluginSmokeError = new Error(
            smokeRes?.error || t('离线引擎自检未通过，请确认离线总包文件完整无损')
          )
          if (smokeRes?.errorCode) smokeErr.code = smokeRes.errorCode
          throw smokeErr
        }
      }

      await syncGenerativeMode()
      setBackgroundCount(0)
      setPercentage(100)
      setPhase('ready')
      onReady?.()
    }

    const run = async () => {
      setErrorMessage(null)
      try {
        if (installMethod === 'offline') {
          await runOffline()
        } else {
          await runOnline()
        }
      } catch (err: any) {
        setPhase('error')
        // 统一走大白话翻译层：
        // - 技术串（fetch failed / /api/v1/engine/status）→ 转成用户能看懂的提示
        // - 带 code 的错误（如引擎就绪超时 FAST_READY_TIMEOUT）→ 按码表转译
        // - 已经是白话的错误（离线导入 / 自检）→ 原样放行
        // 传整个 err（而非 err.message），以保留 .code 供码表匹配；翻译层对 Error
        // 实例会兜底读 .message，不会因此丢文本。
        setErrorMessage(formatPluginErrorMessage(err) || t('安装遇到问题，请重试'))
      }
    }

    run()
    // runToken 用于在线「重试」，packageRequestToken 用于离线「选包」启动；
    // 其余依赖由 startedRef 保证只读取首次进入页面时的选择快照，故不纳入依赖数组。
  }, [runToken, packageRequestToken])

  /** 离线态：用户点按钮后才真正触发主进程的文件选择对话框 */
  const handleSelectPackage = () => {
    setErrorMessage(null)
    setOfflineImportInfo(null)
    setPhase('picking_package')
    setPercentage(0)
    setPackageRequestToken(token => token + 1)
  }

  const handleRetry = () => {
    startedRef.current = false
    setErrorMessage(null)
    setOfflineImportInfo(null)
    if (isOffline) {
      // 离线失败时退回选包态，让用户重新挑一个完整的安装包，不自动再弹文件框
      setPhase('select_package')
      setPercentage(0)
      return
    }
    setPercentage(5)
    setRunToken(token => token + 1)
  }

  const pageHeader = (() => {
    if (isOffline) {
      if (phase === 'select_package') {
        return {
          title: t('准备导入离线安装包'),
          subtitle: t('挑选你事先下载好的完整离线安装包，全程不联网，剩下的事软件会自动完成')
        }
      }
      if (phase === 'picking_package') {
        return {
          title: t('等待选择离线安装包'),
          subtitle: t('请在弹出的系统文件选择框中选中离线安装包并点击「打开」')
        }
      }
      if (phase === 'importing') {
        return {
          title: t('正在导入离线安装包'),
          subtitle: t('已接收离线安装包，正在校验签名并写入本地目录，请勿关闭窗口')
        }
      }
      if (phase === 'smoke_testing') {
        return {
          title: t('离线包已导入，正在启动检验'),
          subtitle: t('核心组件已全部就位，正在首次启动检索引擎并验证可用性')
        }
      }
      if (phase === 'ready') {
        return {
          title: t('离线安装已完成'),
          subtitle: t('核心检索引擎与所选插件均已就绪，现在就可以开始使用')
        }
      }
      return {
        title: t('离线安装遇到问题'),
        subtitle: t('请查看下方原因，重新挑选完整安装包或返回切换安装方式')
      }
    }
    if (phase === 'ready') {
      return {
        title: t('智能文件管理已安装就绪'),
        subtitle: t('核心检索引擎已启动通过，现在就可以开始使用')
      }
    }
    return {
      title: t('正在为你装好智能文件管理'),
      subtitle: t('先装好最核心的搜索大脑，剩下的插件会在后台接着装，不用一直等')
    }
  })()

  const phaseTitle = (() => {
    if (phase === 'select_package') return t('等待挑选离线安装包')
    if (phase === 'picking_package') return t('正在等待你从系统窗口选择离线安装包...')
    if (phase === 'installing') {
      if (percentage >= 75 || downloadStats.state === 'completed') {
        return t('核心组件已下载完成，正在初始化并装载检索引擎...')
      }
      if (downloadStats.state === 'extracting') {
        return t('安装包下载完成，正在安全解压...')
      }
      if (downloadStats.state === 'verifying') {
        return t('安装包下载完成，正在校验完整性...')
      }
      return t('正在装好主检索引擎，请稍候...')
    }
    if (phase === 'importing') {
      if (offlineImportInfo?.stage === 'verifying') {
        return t('正在校验离线安装包签名与完整性，请稍候...')
      }
      if (offlineImportInfo?.stage === 'extracting') {
        return t('签名校验通过，正在安全解压离线安装包...')
      }
      if (offlineImportInfo?.stage === 'committing') {
        return t('解压完成，正在写入安装目录并登记组件...')
      }
      return t('正在校验并导入离线安装包，请稍候...')
    }
    if (phase === 'smoke_testing') {
      return isOffline
        ? t('离线安装包已导入完成，正在进行首次启动检验...')
        : t('主检索引擎已下载完成，正在进行首次启动检验...')
    }
    if (phase === 'ready') return t('主检索引擎安装完成，可以开始使用了！')
    return t('安装遇到问题')
  })()

  const offlineStageBadge = (() => {
    if (!isOffline) return null
    if (phase === 'importing') {
      if (offlineImportInfo?.stage === 'verifying') return t('验签中')
      if (offlineImportInfo?.stage === 'extracting') return t('解压中')
      if (offlineImportInfo?.stage === 'committing') return t('写入中')
      return t('导入中')
    }
    if (phase === 'smoke_testing') return t('自检中')
    if (phase === 'ready') return t('已完成')
    if (phase === 'error') return t('导入失败')
    return null
  })()

  const offlineSteps = isOffline
    ? [
        {
          key: 'verify',
          label: t('校验签名'),
          status:
            phase === 'ready' ||
            phase === 'smoke_testing' ||
            (phase === 'importing' &&
              offlineImportInfo?.stage !== undefined &&
              offlineImportInfo.stage !== 'verifying')
              ? 'done'
              : phase === 'importing'
                ? 'active'
                : 'pending'
        },
        {
          key: 'extract',
          label: t('解压写入'),
          status:
            phase === 'ready' ||
            phase === 'smoke_testing' ||
            (phase === 'importing' && offlineImportInfo?.stage === 'completed')
              ? 'done'
              : phase === 'importing' &&
                  (offlineImportInfo?.stage === 'extracting' ||
                    offlineImportInfo?.stage === 'committing')
                ? 'active'
                : 'pending'
        },
        {
          key: 'smoke',
          label: t('启动自检'),
          status: phase === 'ready' ? 'done' : phase === 'smoke_testing' ? 'active' : 'pending'
        }
      ]
    : []

  // 两种展示态共用一行摘要：让用户随时看清「怎么拿插件 / 装到哪」
  const summaryRow = (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1.5">
        {isOffline ? (
          <PackageOpen className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
        ) : (
          <Wifi className="w-4 h-4 text-primary" />
        )}
        {isOffline ? t('导入离线安装包') : t('联网在线安装')}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <HardDrive className="w-4 h-4 text-muted-foreground" />
        {t('安装到')}:{' '}
        <b className="font-mono font-semibold text-foreground break-all">
          {effectivePluginDir || t('默认文件夹')}
        </b>
      </span>
    </div>
  )

  return (
    <WelcomeStepLayout
      testId="welcome-step5-container"
      maxWidthClass="max-w-2xl"
      title={pageHeader.title}
      subtitle={pageHeader.subtitle}
      footer={
        <>
          <Button
            data-testid="welcome-step5-back-btn"
            variant="ghost"
            size="sm"
            onClick={onBack}
            disabled={isBusy}
            className="text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="w-4 h-4 mr-1" />
            {t('返回')}
          </Button>
          <Button
            data-testid="welcome-enter-app-btn"
            onClick={onFinish}
            disabled={phase !== 'ready'}
            className={`${
              phase === 'ready'
                ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-lg'
                : 'bg-muted text-muted-foreground cursor-not-allowed'
            } font-medium px-5`}
          >
            {t('开启智能文件管理之旅')}
            <Sparkles className="w-4 h-4 ml-1.5" />
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {(phase === 'select_package' || phase === 'picking_package') && (
          /* 离线选包态：未点按钮前是待选包态；点按钮后、系统文件框尚未选定文件前是等待选文件态，绝不提前展示假导入进度 */
          <Card
            data-testid="welcome-step5-select-package-card"
            className={`p-5 rounded-xl bg-card border shadow-sm transition-colors ${
              phase === 'picking_package' ? 'border-amber-500/40' : 'border-border'
            }`}
          >
            <CardContent className="p-0 space-y-4">
              {summaryRow}

              {phase === 'picking_package' ? (
                <div
                  data-testid="welcome-step5-picking-hint"
                  className="flex items-start gap-3 p-4 rounded-lg bg-amber-500/10 border border-amber-500/30"
                >
                  <span className="w-10 h-10 shrink-0 rounded-lg bg-amber-500/15 inline-flex items-center justify-center">
                    <RefreshCw className="w-5 h-5 text-amber-600 dark:text-amber-400 animate-spin" />
                  </span>
                  <div>
                    <div className="text-sm font-semibold text-foreground">
                      {t('请在弹出的系统窗口中选择离线安装包')}
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
                      {t(
                        '选中 .ffbundle / .ffp / .zip 离线包并点击「打开」后，软件会立刻开始校验签名并导入；如果误点取消，可回到这里重新选择。'
                      )}
                    </p>
                  </div>
                </div>
              ) : (
                <div className="flex items-start gap-3 p-4 rounded-lg bg-emerald-500/10 border border-emerald-500/30">
                  <span className="w-10 h-10 shrink-0 rounded-lg bg-emerald-500/15 inline-flex items-center justify-center">
                    <PackageOpen className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                  </span>
                  <div>
                    <div className="text-sm font-semibold text-foreground">
                      {t('请挑选离线安装包')}
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
                      {t(
                        '选中你事先下载好的完整安装包，软件会自动把它装到上一步选好的文件夹里；全程不联网，也不会上传任何文件。'
                      )}
                    </p>
                    <p className="mt-2 text-xs text-muted-foreground leading-relaxed">
                      {t('还没有安装包？前往官网下载页面获取离线总包：')}
                      <button
                        type="button"
                        data-testid="welcome-offline-bundle-link"
                        onClick={() =>
                          openExternalLink(offlineBundleDownloadUrl, {
                            errorTitle: t('无法打开下载页面')
                          })
                        }
                        className="ml-1 inline font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200"
                      >
                        {offlineBundleDownloadUrl}
                      </button>
                    </p>
                  </div>
                </div>
              )}

              {errorMessage && (
                <div
                  data-testid="welcome-step5-select-package-error"
                  className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-xs"
                >
                  {errorMessage}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-3">
                <Button
                  data-testid="welcome-step5-select-package-btn"
                  onClick={handleSelectPackage}
                  disabled={phase === 'picking_package'}
                  className={
                    phase === 'picking_package'
                      ? 'bg-muted text-muted-foreground font-medium px-5 cursor-wait'
                      : 'bg-emerald-600 hover:bg-emerald-700 text-white font-medium px-5'
                  }
                >
                  {phase === 'picking_package' ? (
                    <>
                      <RefreshCw className="w-4 h-4 mr-1.5 animate-spin" />
                      {t('正在等待选择文件...')}
                    </>
                  ) : (
                    <>
                      <FolderOpen className="w-4 h-4 mr-1.5" />
                      {t('选择离线安装包')}
                    </>
                  )}
                </Button>
                <span className="text-xs text-muted-foreground">
                  {phase === 'picking_package'
                    ? t('文件选择窗口已打开，请完成文件选择')
                    : t('也可以返回上一步改成在线安装，让软件联网自动下载')}
                </span>
              </div>
            </CardContent>
          </Card>
        )}

        {phase !== 'select_package' && phase !== 'picking_package' && (
          <Card
            data-testid="welcome-step5-progress-card"
            className={`p-5 rounded-xl bg-card border shadow-sm transition-colors ${
              phase === 'ready'
                ? 'border-emerald-500/40'
                : phase === 'error'
                  ? 'border-red-500/40'
                  : 'border-primary/40'
            }`}
          >
            <CardContent className="p-0 space-y-4">
              {/* 本轮安装的两个关键选择，让用户知道进度对应什么 */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                {summaryRow}
                {offlineStageBadge && (
                  <span
                    data-testid="welcome-step5-stage-badge"
                    className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium ${
                      phase === 'ready'
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : phase === 'error'
                          ? 'bg-red-500/15 text-red-700 dark:text-red-300'
                          : 'bg-primary/15 text-primary'
                    }`}
                  >
                    {offlineStageBadge}
                  </span>
                )}
              </div>

              {/* 离线导入已选文件名胶囊：明确告诉用户当前正在导入哪个文件 */}
              {isOffline && offlineImportInfo?.fileName && (
                <div
                  data-testid="welcome-step5-offline-filename"
                  className="flex items-center gap-2 px-3 py-2 rounded-lg bg-muted/60 border border-border text-xs text-muted-foreground"
                >
                  <FileArchive className="w-4 h-4 shrink-0 text-primary" />
                  <span className="shrink-0">{t('已选安装包')}:</span>
                  <span className="font-mono font-medium text-foreground truncate">
                    {offlineImportInfo.fileName}
                  </span>
                </div>
              )}

              {/* 离线导入三阶段步进指示器：直观区分 校验签名 -> 解压写入 -> 启动自检 */}
              {isOffline && offlineSteps.length > 0 && (
                <div data-testid="welcome-step5-offline-stages" className="grid grid-cols-3 gap-2">
                  {offlineSteps.map((step, idx) => (
                    <div
                      key={step.key}
                      className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border text-xs transition-colors ${
                        step.status === 'done'
                          ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                          : step.status === 'active'
                            ? 'bg-primary/10 border-primary/40 text-primary font-medium'
                            : 'bg-muted/40 border-border text-muted-foreground'
                      }`}
                    >
                      {step.status === 'done' ? (
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      ) : step.status === 'active' ? (
                        <RefreshCw className="w-3.5 h-3.5 shrink-0 text-primary animate-spin" />
                      ) : (
                        <span className="w-4 h-4 shrink-0 rounded-full border border-current inline-flex items-center justify-center text-[10px]">
                          {idx + 1}
                        </span>
                      )}
                      <span className="truncate">{step.label}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex items-center justify-between text-xs">
                <div className="flex items-center gap-2 font-medium text-foreground">
                  {isBusy ? (
                    <RefreshCw className="w-4 h-4 text-primary animate-spin" />
                  ) : phase === 'ready' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400" />
                  )}
                  <span
                    className={
                      phase === 'ready'
                        ? 'text-emerald-700 dark:text-emerald-300 font-semibold'
                        : ''
                    }
                  >
                    {phaseTitle}
                  </span>
                </div>
                <span className="font-mono font-medium text-foreground">
                  {phase === 'ready'
                    ? '100%'
                    : phase === 'smoke_testing'
                      ? `${percentage}% (${t('自检中')})`
                      : `${percentage}%`}
                </span>
              </div>

              <ProgressBar
                value={phase === 'ready' ? 100 : percentage}
                max={100}
                colorClass={
                  phase === 'ready'
                    ? 'bg-emerald-500'
                    : phase === 'error'
                      ? 'bg-red-500'
                      : 'bg-primary'
                }
              />

              {/* 离线导入进行中专属说明块：与选包前和完成态明确区隔 */}
              {phase === 'importing' && (
                <div
                  data-testid="welcome-step5-importing-hint"
                  className="flex items-start gap-2.5 p-3 rounded-lg bg-primary/10 border border-primary/20 text-xs"
                >
                  <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-primary" />
                  <div className="space-y-0.5">
                    <div className="font-semibold text-foreground">
                      {t('正在本地校验并写入离线安装包')}
                    </div>
                    <p className="text-muted-foreground leading-relaxed">
                      {t(
                        '全程本地安全处理、不消耗流量；离线总包体积较大时解压可能需要 10~60 秒，请保持窗口打开。'
                      )}
                    </p>
                  </div>
                </div>
              )}

              {/* 在线下载过程中的速率与已下载/总大小指示器 */}
              {phase === 'installing' &&
                (() => {
                  const effectiveSpeed =
                    downloadStats.speedBytesPerSec > 0
                      ? downloadStats.speedBytesPerSec
                      : lastNonZeroSpeedRef.current
                  const hasDownloaded = downloadStats.downloadedBytes > 0

                  return (
                    <div
                      data-testid="welcome-step5-download-speed-bar"
                      className="flex items-center justify-between text-xs text-muted-foreground pt-0.5"
                    >
                      <span className="inline-flex items-center gap-1.5 font-mono">
                        {downloadStats.state === 'extracting' ? (
                          <span className="text-primary font-sans">
                            {t('正在校验并安全解压安装包...')}
                          </span>
                        ) : downloadStats.state === 'verifying' ? (
                          <span className="text-primary font-sans">
                            {t('正在校验文件完整性...')}
                          </span>
                        ) : effectiveSpeed > 0 ? (
                          <>
                            <span className="text-primary font-semibold">
                              ⚡ {formatBytes(effectiveSpeed)}/s
                            </span>
                            {downloadStats.expectedBytes > 0 && (
                              <span>
                                ({formatBytes(downloadStats.downloadedBytes)} /{' '}
                                {formatBytes(downloadStats.expectedBytes)})
                              </span>
                            )}
                          </>
                        ) : hasDownloaded ? (
                          <>
                            <span className="text-primary font-sans">{t('正在下载...')}</span>
                            {downloadStats.expectedBytes > 0 && (
                              <span>
                                ({formatBytes(downloadStats.downloadedBytes)} /{' '}
                                {formatBytes(downloadStats.expectedBytes)})
                              </span>
                            )}
                          </>
                        ) : (
                          <span>{t('正在连接高速下载节点...')}</span>
                        )}
                      </span>
                      {downloadStats.expectedBytes > 0 &&
                        downloadStats.state === 'downloading' &&
                        effectiveSpeed > 0 && (
                          <span className="text-muted-foreground">
                            {t('预计还需')}{' '}
                            {Math.max(
                              1,
                              Math.ceil(
                                (downloadStats.expectedBytes - downloadStats.downloadedBytes) /
                                  effectiveSpeed
                              )
                            )}{' '}
                            {t('秒')}
                          </span>
                        )}
                    </div>
                  )
                })()}

              {/* 首次启动自检阶段：明确提示下载/导入已 100% 完成，打消用户误以为卡住的疑虑 */}
              {phase === 'smoke_testing' && (
                <div
                  data-testid="welcome-step5-smoke-testing-hint"
                  className="flex items-start gap-2.5 p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-xs text-emerald-800 dark:text-emerald-300"
                >
                  <Sparkles className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
                  <div className="space-y-0.5">
                    <div className="font-semibold text-foreground">
                      {isOffline ? t('离线安装包已全部导入完成！') : t('核心组件已全部下载完成！')}
                    </div>
                    <p className="text-muted-foreground leading-relaxed">
                      {t('正在首次启动检索引擎并测试检索功能，通常需要约1分钟，请稍候...')}
                    </p>
                  </div>
                </div>
              )}

              {/* 就绪成功横幅：与导入中/安装中形成清晰的翠绿完成态区分 */}
              {phase === 'ready' && (
                <div
                  data-testid="welcome-step5-ready-banner"
                  className="flex items-start gap-2.5 p-3.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-xs"
                >
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
                  <div className="space-y-0.5">
                    <div className="font-semibold text-emerald-800 dark:text-emerald-200">
                      {isOffline
                        ? t('离线安装包导入成功，所有核心组件已就绪')
                        : t('主检索引擎已就绪，可以开始使用')}
                    </div>
                    <p className="text-muted-foreground leading-relaxed">
                      {t('点击右下角「开启智能文件管理之旅」，立即体验本地智能文件搜索与整理。')}
                    </p>
                  </div>
                </div>
              )}

              {/* 主引擎完成即放行，其余插件继续后台下载 */}
              {phase === 'ready' && backgroundCount > 0 && (
                <div
                  data-testid="welcome-step5-background-hint"
                  className="flex items-start gap-2 p-3 rounded-lg bg-primary/10 border border-primary/30 text-primary text-xs"
                >
                  <Sparkles className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                  <span>{t('主检索引擎安装完成，其它插件继续后台下载，不影响你现在就开始用')}</span>
                </div>
              )}

              {/* 选配插件后台安装失败提示：给出明确的补装入口指引，避免用户以为「装好了」 */}
              {backgroundError && (
                <div
                  data-testid="welcome-step5-background-error"
                  className="flex items-start gap-2 p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-xs"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{backgroundError}</span>
                </div>
              )}

              {phase === 'error' && (
                <div className="p-3 bg-red-500/10 text-red-700 dark:text-red-300 rounded-lg text-xs flex flex-col gap-2">
                  <div>{errorMessage}</div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      data-testid="welcome-step5-retry-btn"
                      size="sm"
                      variant="outline"
                      onClick={handleRetry}
                    >
                      <RefreshCw className="w-3.5 h-3.5 mr-1" />
                      {t('重试')}
                    </Button>
                    <span className="text-red-600 dark:text-red-400">
                      {t('也可以返回上一步，换一种安装方式再试')}
                    </span>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {hardware.storageFreeGB < 2.0 && (
          <div className="p-3 bg-red-500/10 border border-red-500/30 rounded-lg text-red-700 dark:text-red-300 text-xs">
            {t('磁盘剩余空间不足，请至少预留 2GB 空间以供下载与安装')}
          </div>
        )}
      </div>
    </WelcomeStepLayout>
  )
}
