import { create } from 'zustand'
import { logger, LogCategory } from '@firefly/shared'

export type PagePreviewMode = 'split' | 'fullscreen' | 'closed'

export type MediaFitMode = 'contain' | 'original' | 'fit-width'

export const VIDEO_PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const

export const MIN_MEDIA_PLAYBACK_RATE = 0.25
export const MAX_MEDIA_PLAYBACK_RATE = 4.0

export function normalizeMediaPlaybackRate(rate: number): number {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
    return 1
  }
  const clamped = Math.min(MAX_MEDIA_PLAYBACK_RATE, Math.max(MIN_MEDIA_PLAYBACK_RATE, rate))
  return Math.round(clamped * 100) / 100
}

export function formatPlaybackRateLabel(rate: number): string {
  const safe = normalizeMediaPlaybackRate(rate)
  return `${Number(safe.toFixed(2))}x`
}

interface PagePreviewState {
  mode: PagePreviewMode
  /** 该页面当前正在预览的文件路径（独立于全局 filePath，避免页面切换时互相覆盖） */
  filePath?: string
  /** 该页面当前正在预览的文件名 */
  fileName?: string
  /** 该页面当前正在预览的扩展名 */
  extension?: string
  /** 视频播放跳转时间戳（秒） */
  currentTime?: number
  /** 视频高亮时间区间 [startSec, endSec] */
  highlightRange?: [number, number]
}

interface PreviewOverlayState {
  isOpen: boolean
  filePath: string
  fileName: string
  extension: string
  currentTime?: number
  highlightRange?: [number, number]
  /** 全局预览音视频静音状态（持久化于 localStorage，文件预览的视频与音频共用，TTS/音乐不受影响） */
  isMediaMuted: boolean
  setMediaMuted: (muted: boolean) => void
  /** 全局预览音视频音量大小 0.0~1.0（持久化于 localStorage，文件预览的视频与音频共用，TTS/音乐不受影响） */
  mediaVolume: number
  setMediaVolume: (volume: number) => void
  /** 全局预览视频播放倍速 0.25~4.0（持久化于 localStorage，跨文件/分栏/全屏/原生与软解流共用） */
  mediaPlaybackRate: number
  setMediaPlaybackRate: (rate: number) => void
  /** 媒体预览缩放三态：contain(等比全显) | original(原始尺寸) | fit-width(适应宽度) */
  mediaFitMode: MediaFitMode
  setMediaFitMode: (mode: MediaFitMode) => void
  cycleMediaFitMode: () => void
  /** 兼容测试/单页的全局预览模式 */
  previewMode: PagePreviewMode
  /** Space QuickLook 临时全屏态（纯内存态，绝不覆写持久化 mode） */
  isQuickLookActive: boolean
  /** 退出 QuickLook 时需还原的原始页面模式 */
  quickLookRestoreMode: PagePreviewMode | null
  /** 当前预览所属的页面标识 */
  activePageId: string
  /** 每个页面独立的预览状态（分栏/全屏/关闭） */
  pageStates: Record<string, PagePreviewState>
  openPreview: (
    filePath: string,
    fileName: string,
    extension: string,
    pageId?: string,
    options?: { currentTime?: number; highlightRange?: [number, number] }
  ) => void
  /**
   * Space 快捷键驱动的无副作用快速预览切换：
   * - closed 态按 Space 进入临时全屏，再按/关闭恢复 closed（绝不覆写持久化偏好）
   * - split 态按 Space 扩至临时全屏（承接视频播放进度），再按/关闭恢复 split
   */
  toggleQuickLook: (
    file?: {
      filePath: string
      fileName: string
      extension: string
      currentTime?: number
      highlightRange?: [number, number]
    } | null,
    pageId?: string
  ) => void
  closePreview: (pageId?: string) => void
  clearPreview: (pageId?: string) => void
  togglePreviewMode: (pageId?: string) => void
  /** 获取指定页面的预览模式 */
  getPagePreviewMode: (pageId: string) => PagePreviewMode
  /** 获取指定页面独立保存的预览文件信息（不受 activePageId 影响） */
  getPagePreviewFile: (pageId: string) => {
    filePath: string
    fileName: string
    extension: string
    currentTime?: number
    highlightRange?: [number, number]
  } | null
}

/** 正在播放的视频全局活跃播放进度单例（秒），用于分栏/全屏/外部应用无缝秒级接力，不触发重绘 */
let currentVideoPlaybackTime: number | undefined = undefined

export function setCurrentVideoPlaybackTime(time: number | undefined): void {
  currentVideoPlaybackTime = time
}

export function getCurrentVideoPlaybackTime(): number | undefined {
  return currentVideoPlaybackTime
}

export const MEDIA_MUTED_STORAGE_KEY = 'firefly_media_muted_state'

/**
 * 读取全局预览音视频静音偏好。
 * 首次使用（无持久化记录）返回 true：全局音视频初始默认静音，避免办公场景意外外放；
 * 用户手动解除静音后由 saveMediaMutedState 记忆，后续跨文件/跨会话延续用户选择。
 */
export function loadMediaMutedState(): boolean {
  try {
    const val = localStorage.getItem(MEDIA_MUTED_STORAGE_KEY)
    if (val !== null) {
      return val === 'true'
    }
  } catch (err) {
    console.error('加载音视频静音状态失败:', err)
  }
  return true
}

export function saveMediaMutedState(muted: boolean): void {
  try {
    localStorage.setItem(MEDIA_MUTED_STORAGE_KEY, String(muted))
  } catch (err) {
    console.error('保存音视频静音状态失败:', err)
  }
}

export function getMediaMuted(): boolean {
  return usePreviewOverlayStore.getState().isMediaMuted
}

export function setMediaMuted(muted: boolean): void {
  usePreviewOverlayStore.getState().setMediaMuted(muted)
}

export const MEDIA_VOLUME_STORAGE_KEY = 'firefly_media_volume_state'

export function loadMediaVolumeState(): number {
  try {
    const val = localStorage.getItem(MEDIA_VOLUME_STORAGE_KEY)
    if (val !== null) {
      const num = Number(val)
      if (Number.isFinite(num) && num >= 0 && num <= 1) {
        return num
      }
    }
  } catch (err) {
    console.error('加载音视频音量状态失败:', err)
  }
  return 1.0
}

export function saveMediaVolumeState(volume: number): void {
  try {
    const safe = Math.min(1, Math.max(0, volume))
    localStorage.setItem(MEDIA_VOLUME_STORAGE_KEY, String(safe))
  } catch (err) {
    console.error('保存音视频音量状态失败:', err)
  }
}

export function getMediaVolume(): number {
  return usePreviewOverlayStore.getState().mediaVolume
}

export function setMediaVolume(volume: number): void {
  usePreviewOverlayStore.getState().setMediaVolume(volume)
}

export const MEDIA_PLAYBACK_RATE_STORAGE_KEY = 'firefly_media_playback_rate_state'

export function loadMediaPlaybackRateState(): number {
  try {
    const val = localStorage.getItem(MEDIA_PLAYBACK_RATE_STORAGE_KEY)
    if (val !== null) {
      const num = Number(val)
      if (
        Number.isFinite(num) &&
        num >= MIN_MEDIA_PLAYBACK_RATE &&
        num <= MAX_MEDIA_PLAYBACK_RATE
      ) {
        return normalizeMediaPlaybackRate(num)
      }
    }
  } catch (err) {
    console.error('加载视频播放倍速状态失败:', err)
  }
  return 1
}

export function saveMediaPlaybackRateState(rate: number): void {
  try {
    const safe = normalizeMediaPlaybackRate(rate)
    localStorage.setItem(MEDIA_PLAYBACK_RATE_STORAGE_KEY, String(safe))
  } catch (err) {
    console.error('保存视频播放倍速状态失败:', err)
  }
}

export function getMediaPlaybackRate(): number {
  return usePreviewOverlayStore.getState().mediaPlaybackRate
}

export function setMediaPlaybackRate(rate: number): void {
  usePreviewOverlayStore.getState().setMediaPlaybackRate(rate)
}

function getStorageKey(pageId: string): string {
  return `preview-mode-${pageId}`
}

function loadPagePreviewMode(pageId: string): PagePreviewMode {
  try {
    const stored = pageId ? sessionStorage.getItem(getStorageKey(pageId)) : null
    const fallback = localStorage.getItem('preview-mode')
    const res = stored || fallback
    if (res === 'split' || res === 'fullscreen' || res === 'closed') {
      return res
    }
  } catch (error) {
    console.error('加载页面预览模式失败:', error)
  }
  return 'split'
}

function savePagePreviewMode(pageId: string, mode: PagePreviewMode): void {
  try {
    if (pageId) sessionStorage.setItem(getStorageKey(pageId), mode)
    localStorage.setItem('preview-mode', mode)
  } catch (error) {
    console.error('保存页面预览模式失败:', error)
  }
}

/**
 * 全局文件预览覆盖层状态
 * 通过 activePageId 隔离不同页面的预览：
 * - openPreview 设置 activePageId 为调用方的 pageId
 * - 各页面的 SplitPreviewPanel 只在 activePageId === 自己的 pageId 时显示预览
 * - closePreview 可选传入 pageId 做校验
 * - 每个页面独立存储预览模式（分栏/全屏/关闭），互不影响
 */
export const usePreviewOverlayStore = create<PreviewOverlayState>((set, get) => ({
  isOpen: false,
  filePath: '',
  fileName: '',
  extension: '',
  previewMode: 'split',
  isQuickLookActive: false,
  quickLookRestoreMode: null,
  activePageId: '',
  pageStates: {},
  isMediaMuted: loadMediaMutedState(),
  setMediaMuted: (muted: boolean) => {
    saveMediaMutedState(muted)
    set({ isMediaMuted: muted })
  },
  mediaVolume: loadMediaVolumeState(),
  setMediaVolume: (volume: number) => {
    const safe = Math.min(1, Math.max(0, volume))
    saveMediaVolumeState(safe)
    set({ mediaVolume: safe })
  },
  mediaPlaybackRate: loadMediaPlaybackRateState(),
  setMediaPlaybackRate: (rate: number) => {
    const safe = normalizeMediaPlaybackRate(rate)
    saveMediaPlaybackRateState(safe)
    set({ mediaPlaybackRate: safe })
  },
  mediaFitMode: 'contain',
  setMediaFitMode: (mode: MediaFitMode) => set({ mediaFitMode: mode }),
  cycleMediaFitMode: () =>
    set(state => {
      const nextMap: Record<MediaFitMode, MediaFitMode> = {
        contain: 'original',
        original: 'fit-width',
        'fit-width': 'contain'
      }
      return { mediaFitMode: nextMap[state.mediaFitMode] }
    }),

  getPagePreviewMode: (pageId: string) => {
    const state = get()
    const stored = state.pageStates[pageId]
    if (stored) return stored.mode
    const loaded = loadPagePreviewMode(pageId)
    // 缓存到 pageStates
    set(state => ({
      pageStates: { ...state.pageStates, [pageId]: { mode: loaded } }
    }))
    return loaded
  },

  openPreview: (filePath, fileName, extension, pageId = '', options) => {
    if (!pageId) {
      return
    }
    const state = get()
    const currentTime = options?.currentTime
    const highlightRange = options?.highlightRange
    setCurrentVideoPlaybackTime(currentTime)

    // 优先读取显式设置的 state.previewMode（供单元测试/单页控制），否则按 pageStates/storage 规则
    const pageMode =
      state.previewMode !== 'split'
        ? state.previewMode
        : state.pageStates[pageId]?.mode || loadPagePreviewMode(pageId)

    // 幂等防护：如果参数与状态完全一致（含时间戳），则直接返回，防范死循环
    if (
      state.filePath === filePath &&
      state.fileName === fileName &&
      state.extension === extension &&
      state.activePageId === pageId &&
      state.currentTime === currentTime &&
      state.pageStates[pageId]?.filePath === filePath &&
      state.pageStates[pageId]?.currentTime === currentTime &&
      (state.pageStates[pageId]?.mode === 'split' || !state.pageStates[pageId]) &&
      !state.isOpen
    ) {
      return
    }

    if (pageMode === 'fullscreen') {
      set({
        isOpen: true,
        filePath,
        fileName,
        extension,
        currentTime,
        highlightRange,
        activePageId: pageId,
        previewMode: 'fullscreen',
        // 同步写入页面独立状态
        pageStates: {
          ...state.pageStates,
          [pageId]: {
            ...state.pageStates[pageId],
            mode: 'fullscreen',
            filePath,
            fileName,
            extension,
            currentTime,
            highlightRange
          }
        }
      })
    } else {
      // 'split' 或 'closed' 模式都在分栏中打开，并自动切换到 split 模式
      if (pageMode === 'closed') {
        savePagePreviewMode(pageId, 'split')
      }
      set({
        isOpen: false,
        filePath,
        fileName,
        extension,
        currentTime,
        highlightRange,
        activePageId: pageId,
        previewMode: 'split',
        // 同步写入页面独立状态（filePath/fileName/extension 与全局同步，但各页面互不干扰）
        pageStates: {
          ...state.pageStates,
          [pageId]: {
            ...state.pageStates[pageId],
            mode: 'split',
            filePath,
            fileName,
            extension,
            currentTime,
            highlightRange
          }
        }
      })
    }
  },

  toggleQuickLook: (file, pageId) => {
    const state = get()
    const targetPageId = pageId || state.activePageId
    if (!targetPageId) return

    // 若当前已处于 QuickLook 临时全屏，退出并无副作用恢复原模式（严禁写 localStorage/sessionStorage）
    if (state.isQuickLookActive && state.isOpen) {
      const restoreMode = state.quickLookRestoreMode ?? 'closed'
      const liveTime = getCurrentVideoPlaybackTime()
      const existingPage = state.pageStates[targetPageId]
      const nextCurrentTime = liveTime ?? existingPage?.currentTime ?? state.currentTime

      if (restoreMode === 'closed') {
        setCurrentVideoPlaybackTime(undefined)
        set({
          isOpen: false,
          isQuickLookActive: false,
          quickLookRestoreMode: null,
          filePath: '',
          fileName: '',
          extension: '',
          currentTime: undefined,
          highlightRange: undefined,
          previewMode: 'closed',
          pageStates: {
            ...state.pageStates,
            [targetPageId]: {
              mode: 'closed',
              filePath: '',
              fileName: '',
              extension: '',
              currentTime: undefined,
              highlightRange: undefined
            }
          }
        })
      } else {
        set({
          isOpen: false,
          isQuickLookActive: false,
          quickLookRestoreMode: null,
          previewMode: restoreMode,
          currentTime: nextCurrentTime,
          pageStates: {
            ...state.pageStates,
            [targetPageId]: {
              ...existingPage,
              mode: restoreMode,
              filePath: existingPage?.filePath || state.filePath,
              fileName: existingPage?.fileName || state.fileName,
              extension: existingPage?.extension || state.extension,
              currentTime: nextCurrentTime,
              highlightRange: existingPage?.highlightRange ?? state.highlightRange
            }
          }
        })
      }
      return
    }

    // 进入临时全屏 QuickLook（不调用 savePagePreviewMode，保护用户原有偏好）
    if (!file?.filePath) return
    const currentMode = state.pageStates[targetPageId]?.mode ?? loadPagePreviewMode(targetPageId)
    const liveTime = getCurrentVideoPlaybackTime()
    const effectiveCurrentTime =
      state.filePath === file.filePath
        ? (liveTime ?? file.currentTime ?? state.currentTime)
        : file.currentTime
    const effectiveHighlightRange =
      file.highlightRange ?? (state.filePath === file.filePath ? state.highlightRange : undefined)
    setCurrentVideoPlaybackTime(effectiveCurrentTime)

    set({
      isOpen: true,
      isQuickLookActive: true,
      quickLookRestoreMode: currentMode,
      filePath: file.filePath,
      fileName: file.fileName,
      extension: file.extension,
      currentTime: effectiveCurrentTime,
      highlightRange: effectiveHighlightRange,
      activePageId: targetPageId,
      previewMode: 'fullscreen',
      pageStates: {
        ...state.pageStates,
        [targetPageId]: {
          ...state.pageStates[targetPageId],
          mode: 'fullscreen',
          filePath: file.filePath,
          fileName: file.fileName,
          extension: file.extension,
          currentTime: effectiveCurrentTime,
          highlightRange: effectiveHighlightRange
        }
      }
    })
  },

  closePreview: pageId => {
    const state = get()
    // 若处于 QuickLook 临时全屏，走无副作用退出路径，避免覆写持久化 mode: 'fullscreen'
    if (state.isQuickLookActive && state.isOpen) {
      get().toggleQuickLook(null, pageId || state.activePageId)
      return
    }
    setCurrentVideoPlaybackTime(undefined)
    if (pageId && state.activePageId && state.activePageId !== pageId) return
    const targetPageId = pageId || state.activePageId
    const pageMode = targetPageId
      ? state.pageStates[targetPageId]?.mode || loadPagePreviewMode(targetPageId)
      : state.previewMode

    if (pageMode === 'fullscreen') {
      if (targetPageId) {
        savePagePreviewMode(targetPageId, 'fullscreen')
      }
      set({
        isOpen: false,
        filePath: '',
        fileName: '',
        extension: '',
        currentTime: undefined,
        highlightRange: undefined,
        activePageId: '',
        previewMode: 'fullscreen',
        // 同步清空页面独立状态中的文件信息与跳轴参数，但保留全屏模式偏好记忆
        ...(targetPageId
          ? {
              pageStates: {
                ...state.pageStates,
                [targetPageId]: {
                  mode: 'fullscreen',
                  filePath: '',
                  fileName: '',
                  extension: '',
                  currentTime: undefined,
                  highlightRange: undefined
                }
              }
            }
          : {})
      })
    } else {
      // split 模式 → 关闭预览栏，切换到 closed 模式
      if (targetPageId) {
        savePagePreviewMode(targetPageId, 'closed')
      }
      set({
        isOpen: false,
        filePath: '',
        fileName: '',
        extension: '',
        currentTime: undefined,
        highlightRange: undefined,
        activePageId: '',
        ...(targetPageId
          ? {
              pageStates: {
                ...state.pageStates,
                // 清空文件信息与跳轴参数，同时标记为 closed 模式
                [targetPageId]: {
                  mode: 'closed',
                  filePath: '',
                  fileName: '',
                  extension: '',
                  currentTime: undefined,
                  highlightRange: undefined
                }
              }
            }
          : {})
      })
    }
  },

  /** 清空预览内容但不改变页面模式（用于单击不可预览文件时回到提示页面） */
  clearPreview: pageId => {
    const state = get()
    const pageHasFile = Boolean(pageId && state.pageStates[pageId]?.filePath)
    const isTopLevelTarget = !pageId || state.activePageId === pageId
    const topLevelHasFile = Boolean(state.filePath || state.fileName || state.extension)

    if (!pageId) {
      if (!topLevelHasFile && state.activePageId === '') return
    } else if (!pageHasFile && (!isTopLevelTarget || !topLevelHasFile)) {
      return
    }

    if (isTopLevelTarget) {
      setCurrentVideoPlaybackTime(undefined)
    }

    set({
      ...(isTopLevelTarget
        ? {
            filePath: '',
            fileName: '',
            extension: '',
            currentTime: undefined,
            highlightRange: undefined,
            activePageId: pageId || ''
          }
        : {}),
      // 同步清空目标页面独立状态中的文件信息（不误伤其他活跃页顶层状态）
      ...(pageId
        ? {
            pageStates: {
              ...state.pageStates,
              [pageId]: {
                ...state.pageStates[pageId],
                mode: state.pageStates[pageId]?.mode ?? loadPagePreviewMode(pageId),
                filePath: '',
                fileName: '',
                extension: '',
                currentTime: undefined,
                highlightRange: undefined
              }
            }
          }
        : {})
    })
  },

  togglePreviewMode: (pageId?: string) => {
    const state = get()
    const targetPageId = pageId || state.activePageId
    const currentMode = targetPageId
      ? state.pageStates[targetPageId]?.mode || loadPagePreviewMode(targetPageId)
      : state.previewMode

    const newMode: PagePreviewMode = currentMode === 'fullscreen' ? 'split' : 'fullscreen'
    savePagePreviewMode(targetPageId, newMode)

    const targetPageState = targetPageId ? state.pageStates[targetPageId] : undefined
    const effectiveFilePath = targetPageState?.filePath || state.filePath
    const effectiveFileName = targetPageState?.fileName || state.fileName
    const effectiveExtension = targetPageState?.extension || state.extension
    const liveTime = getCurrentVideoPlaybackTime()
    const effectiveCurrentTime = liveTime ?? targetPageState?.currentTime ?? state.currentTime
    const effectiveHighlightRange = targetPageState?.highlightRange ?? state.highlightRange

    if (newMode === 'fullscreen' && effectiveFilePath) {
      set({
        previewMode: newMode,
        activePageId: targetPageId || state.activePageId,
        filePath: effectiveFilePath,
        fileName: effectiveFileName,
        extension: effectiveExtension,
        currentTime: effectiveCurrentTime,
        highlightRange: effectiveHighlightRange,
        isOpen: true,
        ...(targetPageId
          ? {
              pageStates: {
                ...state.pageStates,
                [targetPageId]: {
                  ...state.pageStates[targetPageId],
                  mode: newMode,
                  filePath: effectiveFilePath,
                  fileName: effectiveFileName,
                  extension: effectiveExtension,
                  currentTime: effectiveCurrentTime,
                  highlightRange: effectiveHighlightRange
                }
              }
            }
          : {})
      })
    } else if (newMode === 'split') {
      set({
        previewMode: newMode,
        activePageId: targetPageId || state.activePageId,
        filePath: effectiveFilePath,
        fileName: effectiveFileName,
        extension: effectiveExtension,
        currentTime: effectiveCurrentTime,
        highlightRange: effectiveHighlightRange,
        isOpen: false,
        ...(targetPageId
          ? {
              pageStates: {
                ...state.pageStates,
                [targetPageId]: {
                  ...state.pageStates[targetPageId],
                  mode: newMode,
                  filePath: effectiveFilePath,
                  fileName: effectiveFileName,
                  extension: effectiveExtension,
                  currentTime: effectiveCurrentTime,
                  highlightRange: effectiveHighlightRange
                }
              }
            }
          : {})
      })
    } else {
      set({
        previewMode: newMode,
        ...(targetPageId
          ? {
              pageStates: {
                ...state.pageStates,
                [targetPageId]: { ...state.pageStates[targetPageId], mode: newMode }
              }
            }
          : {})
      })
    }
  },

  getPagePreviewFile: (pageId: string) => {
    const state = get()
    const pageState = state.pageStates[pageId]
    if (!pageState?.filePath) return null
    return {
      filePath: pageState.filePath,
      fileName: pageState.fileName || '',
      extension: pageState.extension || '',
      currentTime: pageState.currentTime,
      highlightRange: pageState.highlightRange
    }
  }
}))
