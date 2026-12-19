/**
 * Footer 双插件影音增强服务状态轮播栏 (`FooterWemmServiceTicker`)
 *
 * 位于 Footer 右侧待补文件状态区块（`FooterPendingBackfillTicker`）之后、
 * 配置审计区块（`FooterConfigTicker`）之前，按 4 秒节奏纵向切换展示两个影音增强插件服务的实时状态：
 * 1. 音画联合检索插件（`wemm_embed` / `STAGE2_MODULE_ID`）
 * 2. 长视频深度理解插件（`wemm_video` / `STAGE3_MODULE_ID`）
 *
 * 交互：
 * - 鼠标悬停或键盘聚焦时暂停切换，并在 Tooltip 一次性展示双插件状态摘要；
 * - 点击直达当前工作目录设置的「待补分析文件」Tab（`pending_backfill`）。
 *
 * 【i18n 与零黑话铁律】所有 UI 文案均为内联静态 `t('...')` 大白话，严禁传入变量或暴露工程术语。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ResolvedWeMMConfig, WeMMModuleId, WorkspaceDirectory } from '@firefly/types'
import { LogCategory, logger } from '@firefly/shared'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { cn } from '../../lib/utils'
import { usePluginCenterStore } from '../../stores/plugin-center-store'
import { useWemmRuntimeStore } from '../../stores/wemm-runtime-store'
import { useEngineStore } from '../../stores/engine-store'
import { useSettingsStore } from '../../stores/settings-store'
import { prefetchWorkspaceSettingsDialog } from '../../lib/workspace-settings-prefetch'
import {
  STAGE2_MODULE_ID,
  STAGE3_MODULE_ID,
  detectNonWindowsPlatform
} from '../settings/workspace/av-enhance-panel-helpers'
import type {
  RuntimeSlotFooterPayload,
  RuntimeSlotId
} from '../../../electron/runtime-services/engine-bridge/engine-bridge-service/wemm-footer-projection'

export interface FooterWemmServiceTickerProps {
  currentWorkspace: WorkspaceDirectory | null
  onOpenPendingBackfill: () => void
}

type HardwareSupportTier = 'FULL' | 'PARTIAL' | 'UNSUPPORTED'

interface WemmTickerItem {
  id: 'embed' | 'video'
  shortLabel: string
  fullLabel: string
  statusText: string
  toneClass: string
  dotClass: string
}

interface AvEnhanceConfigBridge {
  getResolvedConfig?: (
    workspaceId: string
  ) => Promise<{ ok: true; config: ResolvedWeMMConfig } | { ok: false; message?: string }>
  onConfigChanged?: (
    callback: (payload: { workspaceId: string; config?: ResolvedWeMMConfig }) => void
  ) => () => void
  onVramRecovered?: (
    callback: (payload: { workspaceId: string; config?: ResolvedWeMMConfig }) => void
  ) => () => void
}

const TICKER_INTERVAL_MS = 4000

function getAvEnhanceConfigBridge(): AvEnhanceConfigBridge | null {
  if (typeof window === 'undefined') return null
  const win = window as unknown as {
    electronAPI?: { avEnhance?: AvEnhanceConfigBridge }
    avEnhance?: AvEnhanceConfigBridge
  }
  return win.electronAPI?.avEnhance ?? win.avEnhance ?? null
}

function resolveServicePresentation(params: {
  slotId: Exclude<RuntimeSlotId, 'llm'>
  supported: boolean
  installed: boolean
  quarantined: boolean
  runtimePayload: RuntimeSlotFooterPayload | null
  t: (text: string) => string
}): { statusText: string; toneClass: string; dotClass: string } {
  const { slotId, supported, installed, quarantined, runtimePayload, t } = params

  if (!supported) {
    return {
      statusText: t('暂不支持'),
      toneClass: 'text-muted-foreground bg-muted/60',
      dotClass: 'bg-muted-foreground/50'
    }
  }

  if (!installed) {
    return {
      statusText: t('未安装'),
      toneClass: 'text-muted-foreground bg-muted/60',
      dotClass: 'bg-muted-foreground/50'
    }
  }

  const isLiveSlotTargeted =
    runtimePayload?.slot === slotId && runtimePayload.connectionState !== 'stale'
  if (quarantined || (isLiveSlotTargeted && runtimePayload?.phase === 'error')) {
    return {
      statusText: t('异常'),
      toneClass: 'text-rose-700 bg-rose-500/10 dark:text-rose-400',
      dotClass: 'bg-rose-500'
    }
  }

  if (isLiveSlotTargeted && runtimePayload) {
    switch (runtimePayload.phase) {
      case 'serving':
        return {
          statusText: t('运行中'),
          toneClass: 'text-emerald-700 bg-emerald-500/15 dark:text-emerald-400',
          dotClass: 'bg-emerald-500 animate-pulse'
        }
      case 'starting':
      case 'swapping':
        return {
          statusText: t('准备中'),
          toneClass: 'text-sky-700 bg-sky-500/10 dark:text-sky-400',
          dotClass: 'bg-sky-500 animate-pulse'
        }
      case 'cooling_down':
        return {
          statusText: t('冷却中'),
          toneClass: 'text-amber-700 bg-amber-500/15 dark:text-amber-300',
          dotClass: 'bg-amber-500'
        }
      default:
        break
    }
  }

  if (slotId === 'wemm_embed') {
    return {
      statusText: t('常驻待命'),
      toneClass: 'text-emerald-700 bg-emerald-500/10 dark:text-emerald-400',
      dotClass: 'bg-emerald-500/80'
    }
  }

  return {
    statusText: t('按需唤醒'),
    toneClass: 'text-blue-700 bg-blue-500/10 dark:text-blue-400',
    dotClass: 'bg-blue-500/80'
  }
}

export const FooterWemmServiceTicker: React.FC<FooterWemmServiceTickerProps> = ({
  currentWorkspace,
  onOpenPendingBackfill
}) => {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const workspaceId = currentWorkspace?.id ?? null

  const modules = usePluginCenterStore(s => s.modules)
  const loadModules = usePluginCenterStore(s => s.loadModules)
  const runtimePayload = useWemmRuntimeStore(s => s.payload)
  const engineSnapshot = useEngineStore(s => s.snapshot)
  const isWorkspaceSettingsOpen = useSettingsStore(s => s.isWorkspaceSettingsOpen)

  const [avConfig, setAvConfig] = useState<ResolvedWeMMConfig | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [isPaused, setIsPaused] = useState(false)

  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const modulesRequestedRef = useRef(false)
  const prevSettingsOpenRef = useRef(isWorkspaceSettingsOpen)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refreshModules = useCallback(() => {
    if (typeof loadModules !== 'function') return
    void Promise.resolve(loadModules()).catch(err => {
      logger.warn(LogCategory.RENDERER, '[FooterWemmServiceTicker] 加载插件列表失败:', err)
    })
  }, [loadModules])

  // 首次挂载强制拉取一次真实插件列表（usePluginCenterStore 初始值含种子占位项，不可用 modules.length > 0 跳过）
  useEffect(() => {
    if (modulesRequestedRef.current) return
    modulesRequestedRef.current = true
    refreshModules()
  }, [refreshModules])

  const loadResolvedConfig = useCallback(async () => {
    const seq = ++requestSeqRef.current
    if (workspaceId == null) {
      setAvConfig(null)
      return
    }
    setAvConfig(null)
    const bridge = getAvEnhanceConfigBridge()
    if (!bridge?.getResolvedConfig) return
    try {
      const res = await bridge.getResolvedConfig(String(workspaceId))
      if (!mountedRef.current || seq !== requestSeqRef.current) return
      if (res && res.ok) {
        setAvConfig(res.config)
      } else {
        logger.warn(
          LogCategory.RENDERER,
          `[FooterWemmServiceTicker] 读取影音增强配置返回失败 (ws=${workspaceId}):`,
          res?.message
        )
      }
    } catch (err) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return
      logger.warn(
        LogCategory.RENDERER,
        `[FooterWemmServiceTicker] 读取影音增强配置失败 (ws=${workspaceId}):`,
        err
      )
    }
  }, [workspaceId])

  useEffect(() => {
    void loadResolvedConfig()
  }, [loadResolvedConfig])

  // 关闭工作区设置弹窗后刷新一次配置与插件状态
  useEffect(() => {
    const wasOpen = prevSettingsOpenRef.current
    prevSettingsOpenRef.current = isWorkspaceSettingsOpen
    if (wasOpen && !isWorkspaceSettingsOpen) {
      void loadResolvedConfig()
      refreshModules()
    }
  }, [isWorkspaceSettingsOpen, loadResolvedConfig, refreshModules])

  // 订阅影音增强配置与显存恢复推送，保持零轮询同步
  useEffect(() => {
    if (workspaceId == null) return
    const bridge = getAvEnhanceConfigBridge()
    if (!bridge) return
    const wsIdStr = String(workspaceId)
    const unsubConfig = bridge.onConfigChanged?.(payload => {
      if (!payload || String(payload.workspaceId) !== wsIdStr || !mountedRef.current) return
      if (payload.config) {
        requestSeqRef.current += 1
        setAvConfig(payload.config)
      } else {
        void loadResolvedConfig()
      }
    })
    const unsubVram = bridge.onVramRecovered?.(payload => {
      if (!payload || String(payload.workspaceId) !== wsIdStr || !mountedRef.current) return
      if (payload.config) {
        requestSeqRef.current += 1
        setAvConfig(payload.config)
      } else {
        void loadResolvedConfig()
      }
    })
    return () => {
      if (typeof unsubConfig === 'function') unsubConfig()
      if (typeof unsubVram === 'function') unsubVram()
    }
  }, [workspaceId, loadResolvedConfig])

  const moduleMap = useMemo(() => new Map(modules.map(m => [m.id, m])), [modules])
  const embedMod = moduleMap.get(STAGE2_MODULE_ID as WeMMModuleId)
  const videoMod = moduleMap.get(STAGE3_MODULE_ID as WeMMModuleId)

  const isNonWindows = detectNonWindowsPlatform()
  const physicalVramMb = avConfig?.physicalVramMb ?? 0

  const hardwareTier: HardwareSupportTier = useMemo(() => {
    if (isNonWindows) return 'UNSUPPORTED'
    // 尚无工作区配置返回时先按完整支持处理，由安装态与实时运行态决定展示，避免误报“暂不支持”
    if (!avConfig) return 'FULL'
    if (
      avConfig.executionMode === 'unsupported' ||
      !avConfig.pluginRequirements?.canInstall ||
      (physicalVramMb > 0 && physicalVramMb < 6144)
    ) {
      return 'UNSUPPORTED'
    }
    if (avConfig.hardwareTier === 'STAGE2_ONLY' || (physicalVramMb > 0 && physicalVramMb < 8192)) {
      return 'PARTIAL'
    }
    return 'FULL'
  }, [isNonWindows, avConfig, physicalVramMb])

  const embedSupported = hardwareTier === 'FULL' || hardwareTier === 'PARTIAL'
  const videoSupported = hardwareTier === 'FULL'
  const embedInstalled = embedSupported && embedMod?.install_state === 'active'
  const videoInstalled = videoSupported && videoMod?.install_state === 'active'

  const isQuarantined = useMemo(() => {
    const raw = engineSnapshot?.raw as any
    if (raw?.arbiter?.phase === 'quarantined' || raw?.quarantined === true) return true
    if (
      avConfig &&
      hardwareTier !== 'UNSUPPORTED' &&
      avConfig.pluginRequirements?.canStart === false &&
      avConfig.executionMode !== 'paused_vram_busy'
    ) {
      return true
    }
    return false
  }, [engineSnapshot?.raw, avConfig, hardwareTier])

  const items = useMemo<WemmTickerItem[]>(() => {
    const embedState = resolveServicePresentation({
      slotId: 'wemm_embed',
      supported: embedSupported,
      installed: embedInstalled,
      quarantined: isQuarantined,
      runtimePayload,
      t
    })
    const videoState = resolveServicePresentation({
      slotId: 'wemm_video',
      supported: videoSupported,
      installed: videoInstalled,
      quarantined: isQuarantined,
      runtimePayload,
      t
    })
    return [
      {
        id: 'embed',
        shortLabel: t('音画检索'),
        fullLabel: t('音画联合检索插件'),
        ...embedState
      },
      {
        id: 'video',
        shortLabel: t('视频理解'),
        fullLabel: t('长视频深度理解插件'),
        ...videoState
      }
    ]
  }, [
    embedSupported,
    embedInstalled,
    videoSupported,
    videoInstalled,
    isQuarantined,
    runtimePayload,
    t,
    activeLanguage
  ])

  // 4 秒周期切换展示两个插件服务状态，悬停或聚焦时暂停
  useEffect(() => {
    if (isPaused || items.length <= 1) return
    const timer = window.setInterval(() => {
      setActiveIndex(prev => (prev + 1) % items.length)
    }, TICKER_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [isPaused, items.length])

  const currentItem = items[activeIndex % items.length]
  const tooltipText = [
    // i18n-paragraph-ok
    t('影音增强服务状态'),
    `${items[0].fullLabel}：${items[0].statusText}`,
    `${items[1].fullLabel}：${items[1].statusText}`,
    t('点击直达待补分析文件')
  ].join('\n')

  return (
    <button
      type="button"
      data-testid="footer-wemm-service-ticker"
      data-active-service={currentItem.id}
      onMouseEnter={() => {
        setIsPaused(true)
        prefetchWorkspaceSettingsDialog()
      }}
      onMouseLeave={() => setIsPaused(false)}
      onFocus={() => {
        setIsPaused(true)
        prefetchWorkspaceSettingsDialog()
      }}
      onBlur={() => setIsPaused(false)}
      onClick={onOpenPendingBackfill}
      title={tooltipText}
      className="group inline-flex items-center gap-1.5 text-xs opacity-85 hover:opacity-100 cursor-pointer transition-opacity min-w-0 max-w-[220px] overflow-hidden"
    >
      <span
        key={currentItem.id}
        className={cn(
          'inline-flex flex-1 min-w-0 items-center gap-1 font-semibold px-2 py-0.5 rounded overflow-hidden justify-center whitespace-nowrap transition-all duration-300 animate-in fade-in slide-in-from-bottom-1',
          currentItem.toneClass
        )}
      >
        <span className={cn('w-1.5 h-1.5 rounded-full shrink-0', currentItem.dotClass)} />
        <span className="opacity-75 font-medium shrink-0 max-w-[96px] truncate">
          {currentItem.shortLabel}
        </span>
        <span className="opacity-45 shrink-0">·</span>
        <span className="min-w-0 truncate">{currentItem.statusText}</span>
      </span>
    </button>
  )
}

export default FooterWemmServiceTicker
