/**
 * 视频预览实时双语字幕会话 Hook
 *
 * 负责将 `FilePreview` 与主进程 `SubtitleRuntimeService`（`window.electronAPI.subtitle`）打通：
 * - 当「通用离线翻译」插件已激活时自动开启实时双语字幕，也支持通过播放控制栏 CC 按钮随时开关
 * - 管理 `startSession` / `stopSession` / `seek` / `onCuePatch` 全生命周期与乱序 epoch 防护
 * - 目标语默认跟随应用界面语言（`resolveUiTargetLang`）
 * - 模型未就绪或算力受限降级 MODE_C 时透出状态给 `SubtitleModeCPrompt`
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVoerkaI18n } from '@voerkai18n/react'
import type {
  BilingualSubtitleCueView,
  ModeCReason,
  SubtitleCuePatchEvent,
  SubtitleModelReadiness
} from '@firefly/types'
import { i18nScope } from '@app/languages'
import { getEditionPolicy } from '../../../../shared/edition/index'
import { useConfigStore } from '../../../stores/config-store'
import { usePluginCenterStore } from '../../../stores/plugin-center-store'
import { resolveUiTargetLang } from '../../common/QuickTranslatePopover'

const TRANSLATION_PLUGIN_MODULE_ID = 'video_ai_bilingual_subtitle'

export interface UseRealtimeVideoSubtitlesOptions {
  isVideo: boolean
  filePath: string
  workspaceId?: number
  /** 当前播放位置（秒），用于启动会话时传给后端优先识别当前播放点 */
  currentTimeSec: number
}

export interface UseRealtimeVideoSubtitlesResult {
  /** 是否已挂载字幕桥接（测试环境未注入时为 false） */
  bridgeAvailable: boolean
  /** 实时双语字幕开关状态 */
  subtitleEnabled: boolean
  /** 切换实时双语字幕开关 */
  toggleSubtitleEnabled: () => void
  /** 当前视频已收到的双语字幕列表（含本地缓存与实时 patch） */
  subtitleCues: BilingualSubtitleCueView[]
  /** 已获取字幕的时间区间（秒，已合并重叠与相邻短间隔），用于在进度条中渲染多段区间指示线 */
  subtitleCoveredRanges: [number, number][]
  /** 是否正在初始化会话或等待首批实时字幕 */
  subtitleLoading: boolean
  /** 会话是否处于活跃状态 */
  sessionActive: boolean
  /** 模型就绪状态（用于 SubtitleModeCPrompt） */
  modelReadiness: SubtitleModelReadiness
  modelDownloadProgress?: number
  modeCReason: ModeCReason | null
  needsUserPromptForQueue: boolean
  autoBgExtractEnabled: boolean
  promptDismissed: boolean
  /** 通知后端播放进度已跳转 */
  notifySeek: (positionSec: number) => void
  /** 当前视频发音语种（与本地 SenseVoice-Small 模型支持语种对齐：'auto' | 'zh' | 'en' | 'ja' | 'ko'） */
  srcLang: string
  /** 手动切换发音语种并重启实时识别会话 */
  setSrcLang: (lang: string) => void
  handleEnqueueImmediate: () => void
  handleEnqueueBackground: () => void
  handleToggleAutoBgExtract: (enabled: boolean) => void
  handleDismissPrompt: () => void
  handleOpenModelSetup: () => void
}

function getSubtitleBridge() {
  if (typeof window === 'undefined') return undefined
  const api = window.electronAPI as { subtitle?: typeof window.electronAPI.subtitle } | undefined
  return (
    api?.subtitle ??
    (window as unknown as { subtitle?: typeof window.electronAPI.subtitle }).subtitle
  )
}

function mergeSubtitleCues(
  prev: readonly BilingualSubtitleCueView[],
  incoming: readonly BilingualSubtitleCueView[]
): BilingualSubtitleCueView[] {
  if (incoming.length === 0) return prev as BilingualSubtitleCueView[]
  const map = new Map<string, BilingualSubtitleCueView>()
  for (const cue of prev) {
    map.set(cue.cueId, cue)
  }
  for (const cue of incoming) {
    map.set(cue.cueId, cue)
  }
  return Array.from(map.values()).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
}

/**
 * 将已获取的字幕 cue 列表合并为有序非重叠的时间区间（秒）。
 * 相邻 cue 间距不超过 gapToleranceSec（默认 3s，覆盖正常句间停顿）时合并为同一连续片段，
 * 跳跃播放或未识别空窗自然保留为多个独立片段。
 */
export function mergeSubtitleCueRanges(
  cues: readonly Pick<BilingualSubtitleCueView, 'startMs' | 'endMs'>[],
  gapToleranceSec = 3
): [number, number][] {
  if (!Array.isArray(cues) || cues.length === 0) return []
  const tol = Number.isFinite(gapToleranceSec) && gapToleranceSec >= 0 ? gapToleranceSec : 0
  const intervals: [number, number][] = []
  for (const cue of cues) {
    if (!Number.isFinite(cue.startMs) || !Number.isFinite(cue.endMs)) continue
    const startSec = Math.max(0, cue.startMs / 1000)
    const endSec = cue.endMs / 1000
    if (endSec <= startSec) continue
    intervals.push([startSec, endSec])
  }
  if (intervals.length === 0) return []
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: [number, number][] = [intervals[0]]
  for (let i = 1; i < intervals.length; i++) {
    const [startSec, endSec] = intervals[i]
    const last = merged[merged.length - 1]
    if (startSec <= last[1] + tol) {
      if (endSec > last[1]) last[1] = endSec
    } else {
      merged.push([startSec, endSec])
    }
  }
  return merged
}

export function useRealtimeVideoSubtitles({
  isVideo,
  filePath,
  workspaceId,
  currentTimeSec
}: UseRealtimeVideoSubtitlesOptions): UseRealtimeVideoSubtitlesResult {
  const { activeLanguage } = useVoerkaI18n(i18nScope)
  const configuredLanguage = useConfigStore(s => s.config?.LANGUAGE as string | undefined)
  const modules = usePluginCenterStore(s => s.modules)
  const openPluginCenter = usePluginCenterStore(s => s.openOverlay)

  const subtitleBridge = getSubtitleBridge()
  const bridgeAvailable = Boolean(subtitleBridge?.startSession)

  const targetLang = useMemo(
    () => resolveUiTargetLang(configuredLanguage || activeLanguage),
    [configuredLanguage, activeLanguage]
  )

  const editionPolicy = getEditionPolicy()
  const hasPluginCenter = editionPolicy.hasCapability('plugin_center')
  const hasBilingualSubtitle = editionPolicy.hasCapability('subtitle_bilingual')
  const isPluginActiveFromStore = useMemo(
    () =>
      !hasPluginCenter ||
      (modules || []).some(
        m => m.id === TRANSLATION_PLUGIN_MODULE_ID && m.install_state === 'active'
      ),
    [hasPluginCenter, modules]
  )

  // 用户显式切换过开关后以用户意图为准；否则当插件已激活（或萤核千寻原声字幕模式）时默认自动开启
  const [userPreference, setUserPreference] = useState<boolean | null>(null)
  const [autoPluginActive, setAutoPluginActive] = useState<boolean>(isPluginActiveFromStore)
  const [subtitleCues, setSubtitleCues] = useState<BilingualSubtitleCueView[]>([])
  const [srcLang, setSrcLangState] = useState<string>('auto')
  const [sessionActive, setSessionActive] = useState(false)
  const [sessionStarting, setSessionStarting] = useState(false)
  const [seekPending, setSeekPending] = useState(false)
  const [modelReadiness, setModelReadiness] = useState<SubtitleModelReadiness>('ready')
  const [modelDownloadProgress, setModelDownloadProgress] = useState<number | undefined>(undefined)
  const [modeCReason, setModeCReason] = useState<ModeCReason | null>(null)
  const [needsUserPromptForQueue, setNeedsUserPromptForQueue] = useState(false)
  const [autoBgExtractEnabled, setAutoBgExtractEnabled] = useState(false)
  const [promptDismissed, setPromptDismissed] = useState(false)

  const sessionIdRef = useRef<string | null>(null)
  const sessionEpochRef = useRef<number>(0)
  const sourceKeyRef = useRef<string | null>(null)
  const currentTimeSecRef = useRef<number>(currentTimeSec)
  currentTimeSecRef.current = currentTimeSec
  const subtitleCuesRef = useRef<BilingualSubtitleCueView[]>(subtitleCues)
  subtitleCuesRef.current = subtitleCues
  const seekDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const seekPendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastDispatchedSeekRef = useRef<{ sec: number; atMs: number } | null>(null)
  const pendingSeekSecRef = useRef<number | null>(null)
  const srcLangFilePathRef = useRef<string>(filePath)
  const pendingForceRefreshAsrRef = useRef<boolean>(false)

  // 文件切换当帧同步归零发音语种，避免会话 effect 先用旧文件的 srcLang 触发一次多余 startSession
  const effectiveSrcLang = srcLangFilePathRef.current === filePath ? srcLang : 'auto'

  const setSrcLang = useCallback(
    (lang: string) => {
      const next = (lang || 'auto').trim() || 'auto'
      srcLangFilePathRef.current = filePath
      pendingForceRefreshAsrRef.current = true
      setSrcLangState(next)
      setSubtitleCues([])
      sourceKeyRef.current = null
    },
    [filePath]
  )

  useEffect(() => {
    if (isPluginActiveFromStore) {
      setAutoPluginActive(true)
    }
  }, [isPluginActiveFromStore])

  // 冷启动若插件列表尚未水合，探测一次模块状态，避免视频首次打开时漏掉自动开启（search_free 无插件中心且已默认开启，跳过探测）
  useEffect(() => {
    if (!hasPluginCenter || !isVideo || !bridgeAvailable || autoPluginActive) return
    let cancelled = false
    const check = async () => {
      try {
        const listRes = await window.electronAPI?.modularResource?.list?.()
        if (cancelled || !Array.isArray(listRes)) return
        const active = listRes.some(
          m => m.id === TRANSLATION_PLUGIN_MODULE_ID && m.install_state === 'active'
        )
        if (active) setAutoPluginActive(true)
      } catch {
        // 忽略探测异常
      }
    }
    void check()
    return () => {
      cancelled = true
    }
  }, [hasPluginCenter, isVideo, bridgeAvailable, autoPluginActive])

  const subtitleEnabled = userPreference !== null ? userPreference : autoPluginActive

  const toggleSubtitleEnabled = useCallback(() => {
    setPromptDismissed(false)
    setUserPreference(prev => {
      const current = prev !== null ? prev : autoPluginActive
      return !current
    })
  }, [autoPluginActive])

  // 切换视频文件时重置字幕与提示状态
  useEffect(() => {
    srcLangFilePathRef.current = filePath
    pendingForceRefreshAsrRef.current = false
    setSubtitleCues([])
    setSrcLangState('auto')
    setSeekPending(false)
    setModelReadiness('ready')
    setModelDownloadProgress(undefined)
    setModeCReason(null)
    setNeedsUserPromptForQueue(false)
    setPromptDismissed(false)
    sourceKeyRef.current = null
    lastDispatchedSeekRef.current = null
    pendingSeekSecRef.current = null
  }, [filePath])

  // 订阅实时字幕增量推送
  useEffect(() => {
    if (!isVideo || !subtitleBridge?.onCuePatch) return
    const unsubscribe = subtitleBridge.onCuePatch((event: SubtitleCuePatchEvent) => {
      if (!event || !sessionIdRef.current) return
      if (sourceKeyRef.current && event.sourceKey !== sourceKeyRef.current) return
      if (event.sessionEpoch < sessionEpochRef.current) return
      if (Array.isArray(event.cues) && event.cues.length > 0) {
        setSubtitleCues(prev => mergeSubtitleCues(prev, event.cues))
        setSeekPending(false)
        if (seekPendingTimerRef.current) {
          clearTimeout(seekPendingTimerRef.current)
          seekPendingTimerRef.current = null
        }
      }
    })
    return () => {
      unsubscribe?.()
    }
  }, [isVideo, subtitleBridge])

  // 管理 P0 实时字幕会话生命周期
  useEffect(() => {
    if (!isVideo || !subtitleEnabled || !filePath || !subtitleBridge?.startSession) {
      if (sessionIdRef.current && subtitleBridge?.stopSession) {
        const prevSid = sessionIdRef.current
        sessionIdRef.current = null
        sessionEpochRef.current = 0
        setSessionActive(false)
        setSessionStarting(false)
        void subtitleBridge.stopSession({ sessionId: prevSid }).catch(() => {})
      }
      return
    }

    let cancelled = false
    const safeWorkspaceId =
      typeof workspaceId === 'number' && Number.isFinite(workspaceId) ? workspaceId : 0
    const playheadMs =
      Number.isFinite(currentTimeSecRef.current) && currentTimeSecRef.current > 0
        ? Math.floor(currentTimeSecRef.current * 1000)
        : 0

    setSessionStarting(true)
    setPromptDismissed(false)

    const forceRefreshAsr = pendingForceRefreshAsrRef.current
    pendingForceRefreshAsrRef.current = false

    const start = async () => {
      try {
        const res = await subtitleBridge.startSession({
          workspaceId: safeWorkspaceId,
          fileFingerprint: filePath,
          filePath,
          tgtLang: targetLang,
          ...(effectiveSrcLang !== 'auto' ? { srcLang: effectiveSrcLang } : {}),
          ...(forceRefreshAsr ? { forceRefreshAsr: true } : {}),
          bilingualMode: hasBilingualSubtitle,
          playheadMs
        })

        if (cancelled) {
          if (res && !('cancelled' in res) && res.sessionId) {
            void subtitleBridge.stopSession({ sessionId: res.sessionId }).catch(() => {})
          }
          return
        }

        if (!res || 'cancelled' in res) {
          setSessionActive(false)
          return
        }

        const prevSourceKey = sourceKeyRef.current
        const nextSourceKey = res.sourceKey || null
        sourceKeyRef.current = nextSourceKey
        setModelReadiness(res.modelReadiness)
        setModelDownloadProgress(res.modelDownloadProgress)
        setModeCReason(res.modeCReason ?? null)
        setNeedsUserPromptForQueue(Boolean(res.needsUserPromptForQueue))

        if (prevSourceKey !== nextSourceKey) {
          setSubtitleCues(Array.isArray(res.cachedCues) ? res.cachedCues : [])
        } else if (Array.isArray(res.cachedCues) && res.cachedCues.length > 0) {
          setSubtitleCues(prev => mergeSubtitleCues(prev, res.cachedCues))
        }

        if (res.sessionId && res.executionMode !== 'MODE_C') {
          sessionIdRef.current = res.sessionId
          sessionEpochRef.current = res.sessionEpoch
          setSessionActive(true)
          const pendingSec = pendingSeekSecRef.current
          if (
            pendingSec !== null &&
            Math.abs(pendingSec * 1000 - playheadMs) > 2000 &&
            subtitleBridge.seek
          ) {
            pendingSeekSecRef.current = null
            void subtitleBridge
              .seek({ sessionId: res.sessionId, positionMs: Math.floor(pendingSec * 1000) })
              .then(seekRes => {
                if (
                  seekRes &&
                  typeof seekRes.sessionEpoch === 'number' &&
                  seekRes.sessionEpoch > sessionEpochRef.current
                ) {
                  sessionEpochRef.current = seekRes.sessionEpoch
                }
              })
              .catch(() => {})
          }
        } else {
          sessionIdRef.current = null
          setSessionActive(false)
        }
      } catch {
        if (!cancelled) {
          setSessionActive(false)
        }
      } finally {
        if (!cancelled) {
          setSessionStarting(false)
        }
      }
    }

    void start()

    return () => {
      cancelled = true
      if (seekDebounceTimerRef.current) {
        clearTimeout(seekDebounceTimerRef.current)
        seekDebounceTimerRef.current = null
      }
      if (seekPendingTimerRef.current) {
        clearTimeout(seekPendingTimerRef.current)
        seekPendingTimerRef.current = null
      }
      const sid = sessionIdRef.current
      sessionIdRef.current = null
      sessionEpochRef.current = 0
      setSessionActive(false)
      setSessionStarting(false)
      setSeekPending(false)
      if (sid && subtitleBridge?.stopSession) {
        void subtitleBridge.stopSession({ sessionId: sid }).catch(() => {})
      }
    }
  }, [
    isVideo,
    subtitleEnabled,
    filePath,
    workspaceId,
    targetLang,
    effectiveSrcLang,
    subtitleBridge
  ])

  const notifySeek = useCallback(
    (positionSec: number) => {
      if (!Number.isFinite(positionSec) || positionSec < 0) return
      const sid = sessionIdRef.current
      if (!sid) {
        // 会话尚未完成 startSession 时先暂存目标位置，待就绪后立刻跳转
        pendingSeekSecRef.current = positionSec
        return
      }
      if (!subtitleBridge?.seek) return

      const now = Date.now()
      const last = lastDispatchedSeekRef.current
      // 过滤 handleUnifiedSeek + onSeeked 双触发或同位置重复 seek，避免刚启动的 ASR 窗口被反复取消
      if (last && Math.abs(last.sec - positionSec) < 1.5 && now - last.atMs < 1500) {
        return
      }

      const posMs = Math.floor(positionSec * 1000)
      const hasCueNearby = subtitleCuesRef.current.some(
        c => posMs >= c.startMs - 1500 && posMs <= c.endMs + 1500
      )
      if (!hasCueNearby) {
        setSeekPending(true)
        if (seekPendingTimerRef.current) {
          clearTimeout(seekPendingTimerRef.current)
        }
        seekPendingTimerRef.current = setTimeout(() => {
          setSeekPending(false)
          seekPendingTimerRef.current = null
        }, 8000)
      }

      if (seekDebounceTimerRef.current) {
        clearTimeout(seekDebounceTimerRef.current)
      }
      seekDebounceTimerRef.current = setTimeout(() => {
        seekDebounceTimerRef.current = null
        const activeSid = sessionIdRef.current
        if (!activeSid || !subtitleBridge?.seek) return
        lastDispatchedSeekRef.current = { sec: positionSec, atMs: Date.now() }
        void subtitleBridge
          .seek({ sessionId: activeSid, positionMs: posMs })
          .then(res => {
            if (
              res &&
              typeof res.sessionEpoch === 'number' &&
              res.sessionEpoch > sessionEpochRef.current
            ) {
              sessionEpochRef.current = res.sessionEpoch
            }
          })
          .catch(() => {})
      }, 150)
    },
    [subtitleBridge]
  )

  const handleEnqueueImmediate = useCallback(() => {
    if (!subtitleBridge?.enqueueImmediate || !sourceKeyRef.current) return
    const safeWorkspaceId =
      typeof workspaceId === 'number' && Number.isFinite(workspaceId) ? workspaceId : 0
    void subtitleBridge
      .enqueueImmediate({
        workspaceId: safeWorkspaceId,
        fileFingerprint: filePath,
        sourceKey: sourceKeyRef.current,
        tgtLang: targetLang,
        triggerSource: 'playback_prompt',
        playheadMs: Math.max(0, Math.floor(currentTimeSecRef.current * 1000))
      })
      .finally(() => setPromptDismissed(true))
  }, [subtitleBridge, workspaceId, filePath, targetLang])

  const handleEnqueueBackground = useCallback(() => {
    if (!subtitleBridge?.enqueueBackground) return
    const safeWorkspaceId =
      typeof workspaceId === 'number' && Number.isFinite(workspaceId) ? workspaceId : 0
    void subtitleBridge
      .enqueueBackground({
        workspaceId: safeWorkspaceId,
        fileFingerprints: [filePath],
        tgtLang: targetLang,
        triggerSource: 'playback_prompt'
      })
      .finally(() => setPromptDismissed(true))
  }, [subtitleBridge, workspaceId, filePath, targetLang])

  const handleToggleAutoBgExtract = useCallback(
    (enabled: boolean) => {
      setAutoBgExtractEnabled(enabled)
      if (!subtitleBridge?.setAutoBgExtract) return
      void subtitleBridge
        .setAutoBgExtract({ enabled, defaultTargetLang: targetLang })
        .catch(() => {})
    },
    [subtitleBridge, targetLang]
  )

  const handleDismissPrompt = useCallback(() => {
    setPromptDismissed(true)
  }, [])

  const handleOpenModelSetup = useCallback(() => {
    void openPluginCenter({ focusSlot: 'general' })
  }, [openPluginCenter])

  const subtitleCoveredRanges = useMemo(() => mergeSubtitleCueRanges(subtitleCues), [subtitleCues])

  return {
    bridgeAvailable,
    subtitleEnabled,
    toggleSubtitleEnabled,
    subtitleCues,
    subtitleCoveredRanges,
    subtitleLoading: sessionStarting || seekPending || (sessionActive && subtitleCues.length === 0),
    sessionActive,
    modelReadiness,
    modelDownloadProgress,
    modeCReason,
    needsUserPromptForQueue,
    autoBgExtractEnabled,
    promptDismissed,
    notifySeek,
    srcLang: effectiveSrcLang,
    setSrcLang,
    handleEnqueueImmediate,
    handleEnqueueBackground,
    handleToggleAutoBgExtract,
    handleDismissPrompt,
    handleOpenModelSetup
  }
}
