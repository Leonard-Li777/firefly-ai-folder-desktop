import { create } from 'zustand'
import type { UseBoundStore, StoreApi } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { AnalysisQueueSnapshot, AnalysisQueueItem, AnalysisStatus } from '@firefly/types/types'
import { captureEvent } from '../lib/posthog'
import { useVirtualDirectoryStore } from './virtual-directory-store'
import { useSettingsStore } from './settings-store'
import { notifyCloudAnalyzeSuccess, notifyCloudAnalyzeFailure } from '../lib/cloud-engine-probe'
import { notifyEnqueueResult } from '../utils/enqueue-notifier'
import { toast } from '../components/common/Toast'
import { t } from '@app/languages'
import {
  SettingsCategory,
  type AnalysisItemDelta,
  type AnalysisQueueUpdateInput,
  type AnalysisTerminalDelta,
  type QueueActionScope,
  type QueueMetaPatch
} from '@firefly/types'

export type QueueTabId = 'main' | 'videos' | 'env' | 'av'

export interface QueueLocatePayload {
  tab: QueueTabId
  /** 音画增强（av）页签精准定位到的子阶段：stage2=阶段1，stage3=阶段2 */
  avStage?: 'stage2' | 'stage3'
  workspaceId?: number
  statusFilter?: string
  filePath?: string
  fileFingerprint?: string
  itemId?: number
  highlight?: boolean
}

export interface QueueLocateTarget extends QueueLocatePayload {
  nonce: number
}

let localLocateNonce = 0

export interface ExtensionReconciliationFileItem {
  fileFingerprint: string
  path: string
  name: string
  smartName: string
  extension: string
  extensions: string[]
  workspaceRootPath: string
}

export interface ExtensionReconciliationCheckResult {
  status: 'completed' | 'stale' | 'error'
  count: number
}

interface InFlightReconciliationEntry {
  promise: Promise<{ ok: boolean; files: ExtensionReconciliationFileItem[] }>
  notifyIfEmpty: boolean
  emptyToastShown: boolean
}

/** 按 workspaceId 索引的在途扩展名校准检查批次（并发点击复用同一请求，空态 Toast 按批次仅弹 1 次） */
const inFlightReconciliationByWorkspace = new Map<number, InFlightReconciliationEntry>()

function getOrCreateInFlightReconciliation(
  targetWsId: number,
  notifyIfEmpty: boolean,
  setState: (partial: { isCheckingReconciliation: boolean }) => void
): InFlightReconciliationEntry {
  const existing = inFlightReconciliationByWorkspace.get(targetWsId)
  if (existing) {
    if (notifyIfEmpty) {
      existing.notifyIfEmpty = true
    }
    return existing
  }

  setState({ isCheckingReconciliation: true })
  const entry: InFlightReconciliationEntry = {
    notifyIfEmpty,
    emptyToastShown: false,
    promise: window.electronAPI!.checkExtensionMismatch!(targetWsId)
      .then(files => ({
        ok: true,
        files: Array.isArray(files) ? files : []
      }))
      .catch(err => {
        console.error('🖥️ 扩展名校准检查失败:', err)
        return { ok: false, files: [] }
      })
      .finally(() => {
        inFlightReconciliationByWorkspace.delete(targetWsId)
        setState({ isCheckingReconciliation: inFlightReconciliationByWorkspace.size > 0 })
      })
  }
  inFlightReconciliationByWorkspace.set(targetWsId, entry)
  return entry
}

function resolveActiveReconciliationWorkspaceId(): number | null {
  const queueWsId = useAnalysisQueueStore.getState().queueWorkspaceId
  if (typeof queueWsId === 'number' && Number.isFinite(queueWsId) && queueWsId > 0) {
    return queueWsId
  }
  const currentWsId = useVirtualDirectoryStore.getState().currentWorkspaceDirectory?.id
  if (typeof currentWsId === 'number' && Number.isFinite(currentWsId) && currentWsId > 0) {
    return currentWsId
  }
  return null
}

interface AnalysisQueueState {
  snapshot: AnalysisQueueSnapshot
  showModal: boolean
  backgroundMode: boolean
  viewMode: 'split' | 'window'
  splitHeight: number
  isSplitOpen: boolean
  isSplitMinimized: boolean
  /** 分析队列独立查看的工作目录 ID；null 表示跟随主窗口当前浏览目录 */
  queueWorkspaceId: number | null
  /** 当前激活的统一队列主 Tab */
  activeTab: QueueTabId
  /** 待消费的定位游标（含单调递增 nonce，防止重复高亮） */
  locatedTarget: QueueLocateTarget | null
  setQueueWorkspaceId: (wsId: number | null) => void
  setActiveTab: (tab: QueueTabId) => void
  setLocatedTarget: (target: QueueLocateTarget | null) => void
  consumeLocatedTarget: () => QueueLocateTarget | null
  openAndLocateQueue: (payload: QueueLocatePayload) => Promise<void>
  setIsSplitMinimized: (minimized: boolean) => void
  setViewMode: (mode: 'split' | 'window') => void
  setSplitHeight: (height: number) => void
  setIsSplitOpen: (open: boolean) => void
  setShowModal: (v: boolean) => void
  toggleQueue: () => void
  refresh: (workspaceId?: number) => Promise<void>
  addItems: (
    items: { path: string; name: string; size: number; type: string; expand?: boolean }[],
    forceReanalyze?: boolean
  ) => Promise<any>
  retryFailed: (scope?: QueueActionScope) => Promise<void>
  clearPending: (scope?: QueueActionScope) => Promise<void>
  clearAll: (scope?: QueueActionScope) => Promise<void>
  deleteItem: (id: number) => Promise<void>
  start: (workspaceId?: number | unknown) => Promise<void>
  // 传参可显式指定要暂停的工作目录（默认取当前工作目录）；
  // 队列可能跑在别的工作目录上，此时必须按快照里的 activeRunningWorkspaceId 暂停
  pause: (workspaceId?: number) => Promise<void>
  reconciliationFiles: ExtensionReconciliationFileItem[]
  reconciliationCountByWorkspace: Record<number, number>
  reconciliationDialogWorkspaceId: number | null
  showReconciliationDialog: boolean
  isCheckingReconciliation: boolean
  setShowReconciliationDialog: (v: boolean) => void
  triggerExtensionReconciliationCheck: (
    workspaceId?: number,
    options?: { notifyIfEmpty?: boolean }
  ) => Promise<ExtensionReconciliationCheckResult>
  refreshReconciliationCount: (workspaceId?: number) => Promise<number>

  // 批量已分析文件入队二次确认弹窗状态
  showConfirmModal: boolean
  /** 已按当前模式完整分析、可安全跳过的文件 */
  confirmModalFiles: any[]
  /** 已产生分析痕迹但未达当前模式要求、需要补全分析的文件（无论选哪个操作都会入队） */
  confirmModalInsufficientFiles: any[]
  /** 完全未分析的文件（不展示在弹窗列表中，但计入总数） */
  confirmModalUntouchedCount: number
  pendingAddItems: any[]
  pendingForceReanalyze: boolean
  setShowConfirmModal: (v: boolean) => void
  handleConfirmSkip: () => Promise<void>
  handleConfirmReanalyze: () => Promise<void>
}

const emptySnapshot: AnalysisQueueSnapshot = { items: [], running: false }

export type {
  QueueMetaPatch,
  AnalysisItemDelta,
  AnalysisTerminalDelta,
  AnalysisQueueUpdateInput
} from '@firefly/types'
export type AnalysisQueueUpdatePayload = AnalysisQueueUpdateInput

const GLOBAL_BUCKET_WS = 'global'
const DEFAULT_BUCKET_KIND = 'analysis-queue'
const COALESCER_FALLBACK_TIMEOUT_MS = 50
const MAX_SEEN_TERMINAL_KEYS = 5000

interface NormalizedQueuePayload {
  frameType: 'full' | 'delta'
  isDualTrack: boolean
  wsId: string
  kind: string
  seq?: number
  snapshotSeq?: number
  resyncRequired: boolean
  snapshot?: AnalysisQueueSnapshot
  metaPatch?: QueueMetaPatch
  addedItems?: AnalysisQueueItem[]
  removedIds?: number[]
  itemDeltas?: AnalysisItemDelta[]
  terminalDeltas: AnalysisTerminalDelta[]
}

interface RendererBucketState {
  key: string
  wsId: string
  kind: string
  latestSeq: number
  pendingSeq?: number
  pendingSnapshotSeq?: number
  pendingResync: boolean
  pendingIsDualTrack: boolean
  pendingMode: 'none' | 'full' | 'delta'
  pendingMeta: Omit<AnalysisQueueSnapshot, 'items'> | null
  pendingItemsById: Map<number, AnalysisQueueItem>
  latestFullItemIds: Set<number> | null
  pendingMetaPatch: QueueMetaPatch | null
  pendingAddedItems: Map<number, AnalysisQueueItem>
  pendingRemovedIds: Set<number>
  pendingItemDeltas: Map<number, AnalysisItemDelta>
  pendingDeltas: AnalysisTerminalDelta[]
  rafId: number | null
  timeoutId: ReturnType<typeof setTimeout> | null
}

function normalizeQueuePayload(raw: unknown): NormalizedQueuePayload {
  const obj = (raw ?? {}) as Record<string, any>
  // Wave 3c：优先判定显式增量帧 frameType === 'delta'
  if (obj && typeof obj === 'object' && obj.frameType === 'delta') {
    return {
      frameType: 'delta',
      isDualTrack: true,
      wsId:
        obj.wsId !== undefined && obj.wsId !== null && obj.wsId !== ''
          ? String(obj.wsId)
          : GLOBAL_BUCKET_WS,
      kind: DEFAULT_BUCKET_KIND,
      seq: typeof obj.seq === 'number' ? obj.seq : undefined,
      snapshotSeq: typeof obj.snapshotSeq === 'number' ? obj.snapshotSeq : undefined,
      resyncRequired: obj.resyncRequired === true,
      metaPatch: obj.metaPatch as QueueMetaPatch | undefined,
      addedItems: Array.isArray(obj.addedItems) ? obj.addedItems : [],
      removedIds: Array.isArray(obj.removedIds) ? obj.removedIds : [],
      itemDeltas: Array.isArray(obj.itemDeltas) ? obj.itemDeltas : [],
      terminalDeltas: Array.isArray(obj.terminalDeltas) ? obj.terminalDeltas : []
    }
  }
  if (obj && typeof obj === 'object' && 'snapshot' in obj && obj.snapshot) {
    const snap = obj.snapshot as AnalysisQueueSnapshot
    return {
      frameType: 'full',
      isDualTrack: true,
      wsId:
        obj.wsId !== undefined && obj.wsId !== null && obj.wsId !== ''
          ? String(obj.wsId)
          : GLOBAL_BUCKET_WS,
      kind: DEFAULT_BUCKET_KIND,
      seq: typeof obj.seq === 'number' ? obj.seq : undefined,
      snapshotSeq: typeof obj.snapshotSeq === 'number' ? obj.snapshotSeq : undefined,
      resyncRequired: obj.resyncRequired === true,
      snapshot: snap,
      terminalDeltas: Array.isArray(obj.terminalDeltas) ? obj.terminalDeltas : []
    }
  }
  const legacySnap = (obj as AnalysisQueueSnapshot) || emptySnapshot
  return {
    frameType: 'full',
    isDualTrack: false,
    wsId: GLOBAL_BUCKET_WS,
    kind: DEFAULT_BUCKET_KIND,
    seq: undefined,
    snapshotSeq: undefined,
    resyncRequired: false,
    snapshot: legacySnap,
    terminalDeltas: []
  }
}

export function projectSnapshotForWorkspace(
  raw: AnalysisQueueSnapshot,
  wsId?: number | string | null
): AnalysisQueueSnapshot {
  const rawItems = raw.items || []
  const filteredItems =
    wsId !== undefined && wsId !== null && wsId !== ''
      ? rawItems.filter((i: any) => !i.workspaceId || String(i.workspaceId) === String(wsId))
      : rawItems
  return {
    ...raw,
    items: filteredItems
  }
}

let rawSnapshotState: AnalysisQueueSnapshot = emptySnapshot
/** Wave 3c：模块级权威增量 Map，避免万级队列下每帧全量重建 Map */
const rawItemsById = new Map<number, AnalysisQueueItem>()
let hasBaselineSnapshot = false
const rendererBuckets = new Map<string, RendererBucketState>()
const seenTerminalKeys = new Set<string>()
let hasInitialSnapshotLoaded = false
let lastRunningState = false
let latestGlobalSnapshotSeq = 0
let refreshRequestSeq = 0

function normalizeCachePath(p: string): string {
  const normalize =
    (typeof window !== 'undefined' && window.electronAPI?.utils?.normalizeForCache) ||
    ((s: string) => s.toLowerCase().replace(/[\\/]+$/, ''))
  return normalize(p)
}

function syncRawItemsMapFromSnapshot(snap: AnalysisQueueSnapshot): void {
  rawItemsById.clear()
  for (const item of snap.items || []) {
    if (item && item.id != null) {
      rawItemsById.set(item.id, item)
    }
  }
  hasBaselineSnapshot = true
}

function applyMetaPatchToSnapshot(
  base: AnalysisQueueSnapshot,
  patch: QueueMetaPatch | null
): Omit<AnalysisQueueSnapshot, 'items'> {
  const { items: _ignored, ...rest } = base as any
  const next: Record<string, any> = { ...rest }
  if (!patch) return next as Omit<AnalysisQueueSnapshot, 'items'>
  next.running = patch.running
  if (patch.status !== undefined) next.status = patch.status
  next.activeRunningWorkspaceId = patch.activeRunningWorkspaceId
  next.runningWorkspaceStack = Array.isArray(patch.runningWorkspaceStack)
    ? patch.runningWorkspaceStack.slice()
    : []
  if (patch.currentItemId === null) {
    delete next.currentItemId
  } else if (patch.currentItemId !== undefined) {
    next.currentItemId = patch.currentItemId
  }
  if (patch.currentAnalyzingItem === null) {
    delete next.currentAnalyzingItem
  } else if (patch.currentAnalyzingItem !== undefined) {
    next.currentAnalyzingItem = patch.currentAnalyzingItem
  }
  if (typeof patch.globalPendingCount === 'number') {
    next.globalPendingCount = patch.globalPendingCount
  }
  if (patch.lifecyclePhase !== undefined) {
    next.lifecyclePhase = patch.lifecyclePhase
  }
  if (patch.warmupHintCode === null) {
    delete next.warmupHintCode
  } else if (patch.warmupHintCode !== undefined) {
    next.warmupHintCode = patch.warmupHintCode
  }
  if (patch.videoBackfill !== undefined) {
    next.videoBackfill = patch.videoBackfill
  }
  if (patch.autoYieldedForOrganize !== undefined) {
    next.autoYieldedForOrganize = patch.autoYieldedForOrganize
  }
  return next as Omit<AnalysisQueueSnapshot, 'items'>
}

function applyItemDeltaInPlace(
  prev: AnalysisQueueItem,
  delta: AnalysisItemDelta
): AnalysisQueueItem {
  const next: Record<string, any> = {
    ...prev,
    status: delta.status,
    progress: delta.progress,
    updatedAt: delta.updatedAt
  }
  if (delta.workspaceId !== undefined) next.workspaceId = delta.workspaceId
  if (delta.stage !== undefined) next.stage = delta.stage
  if (delta.analysisStage !== undefined) next.analysisStage = delta.analysisStage
  if (delta.analysisStats !== undefined) next.analysisStats = delta.analysisStats
  if (delta.fromCache !== undefined) next.fromCache = delta.fromCache
  if (delta.error === null) {
    delete next.error
  } else if (delta.error !== undefined) {
    next.error = delta.error
  }
  if (delta.analysisStatus === null) {
    delete next.analysisStatus
  } else if (delta.analysisStatus !== undefined) {
    next.analysisStatus = delta.analysisStatus
  }
  if (delta.degradedMetadata === null) {
    delete next.degradedMetadata
  } else if (delta.degradedMetadata !== undefined) {
    next.degradedMetadata = delta.degradedMetadata
  }
  return next as AnalysisQueueItem
}

function makeTerminalKey(delta: AnalysisTerminalDelta): string {
  return `${delta.id}:${delta.status}:${delta.updatedAt}`
}

function rememberTerminalKey(key: string): boolean {
  if (seenTerminalKeys.has(key)) return false
  if (seenTerminalKeys.size >= MAX_SEEN_TERMINAL_KEYS) {
    const oldest = seenTerminalKeys.values().next().value
    if (oldest !== undefined) seenTerminalKeys.delete(oldest)
  }
  seenTerminalKeys.add(key)
  return true
}

function mergeRawSnapshotFromRefresh(
  snap: AnalysisQueueSnapshot,
  wsId?: number | string | null
): AnalysisQueueSnapshot {
  if (!wsId || wsId === 0 || wsId === GLOBAL_BUCKET_WS) {
    rawSnapshotState = { ...snap, items: (snap.items || []).slice() }
    syncRawItemsMapFromSnapshot(rawSnapshotState)
    return rawSnapshotState
  }
  const targetWsStr = String(wsId)
  const preservedOtherItems = (rawSnapshotState.items || []).filter(
    (i: any) => i.workspaceId && String(i.workspaceId) !== targetWsStr
  )
  const incomingIds = new Set((snap.items || []).map(i => i.id))
  const mergedOthers = preservedOtherItems.filter(i => !incomingIds.has(i.id))
  rawSnapshotState = {
    ...snap,
    items: [...mergedOthers, ...(snap.items || [])]
  }
  syncRawItemsMapFromSnapshot(rawSnapshotState)
  return rawSnapshotState
}

// 全局 Store 单例 Key：防止 Vite dev 模式下同一模块被加载为多个实例
// （例如 import URL 带 ?t= 与不带 ?t= 的模块缓存分裂），导致 zustand store
// 被重复创建、各组件订阅不同实例而互不同步（表现为 Footer 点击切换分析队列面板失效）。
const GLOBAL_STORE_KEY = '__fireflyAnalysisQueueStore__'
const GLOBAL_INIT_KEY = '__fireflyAnalysisQueueStoreInitialized__'

type AnalysisQueueStoreInstance = UseBoundStore<StoreApi<AnalysisQueueState>>

/**
 * 获取已挂在 window 上的全局 store 实例，避免模块实例分裂时重复创建
 */
function getExistingGlobalStore(): AnalysisQueueStoreInstance | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as any)[GLOBAL_STORE_KEY]
}

const getInitialViewMode = (): 'split' | 'window' => {
  const saved = localStorage.getItem('queue_view_mode')
  return saved === 'window' ? 'window' : 'split'
}

const getInitialSplitHeight = (): number => {
  const saved = localStorage.getItem('queue_split_height')
  const parsed = saved ? parseInt(saved, 10) : 300
  return isNaN(parsed) ? 300 : Math.max(150, Math.min(parsed, 800))
}

export const useAnalysisQueueStore: AnalysisQueueStoreInstance =
  getExistingGlobalStore() ||
  create<AnalysisQueueState>((set, get) => ({
    snapshot: emptySnapshot,
    showModal: false,
    backgroundMode: false,
    viewMode: getInitialViewMode(),
    splitHeight: getInitialSplitHeight(),
    isSplitOpen: false,
    queueWorkspaceId: null,
    activeTab: 'main',
    locatedTarget: null,
    reconciliationFiles: [],
    reconciliationCountByWorkspace: {},
    reconciliationDialogWorkspaceId: null,
    showReconciliationDialog: false,
    isCheckingReconciliation: false,

    // 批量已分析文件入队二次确认弹窗状态
    showConfirmModal: false,
    confirmModalFiles: [],
    confirmModalInsufficientFiles: [],
    confirmModalUntouchedCount: 0,
    pendingAddItems: [],
    pendingForceReanalyze: false,
    setShowConfirmModal: v => {
      if (!v) {
        set({
          showConfirmModal: false,
          confirmModalFiles: [],
          confirmModalInsufficientFiles: [],
          confirmModalUntouchedCount: 0,
          pendingAddItems: [],
          pendingForceReanalyze: false
        })
      } else {
        set({ showConfirmModal: true })
      }
    },
    /**
     * 跳过已完成的文件：仅剔除「已按当前模式完整分析」的那部分。
     * 「分析不完整」与「完全未分析」的文件一律照常入队，确保结果最终完整。
     *
     * 注意：当 confirmModalFiles 为空时（所选文件全部属于「需要补全」），
     * 本方法等价于「全部入队」，前端会将其表述为「继续分析」而非「跳过已完成」。
     */
    handleConfirmSkip: async () => {
      const { pendingAddItems, confirmModalFiles } = get()
      const isPathEqual =
        window.electronAPI?.utils?.isPathEqual || ((a: string, b: string) => a === b)
      const itemsToAdd = pendingAddItems.filter(
        i => !confirmModalFiles.some(f => f?.path && isPathEqual(f.path, i.path))
      )

      // 重置状态并隐藏弹窗
      set({
        showConfirmModal: false,
        confirmModalFiles: [],
        confirmModalInsufficientFiles: [],
        confirmModalUntouchedCount: 0,
        pendingAddItems: [],
        pendingForceReanalyze: false
      })

      if (itemsToAdd.length > 0) {
        try {
          const res = await window.electronAPI!.addToAnalysisQueue(itemsToAdd, false)
          await get().refresh()
          if (res && res.addedCount === 0 && res.updatedCount === 0) {
            notifyEnqueueResult(res)
            return
          }
          await get().start()
          // 强制以 split 面板形式打开队列，确保用户可见进度
          useAnalysisQueueStore.setState({
            viewMode: 'split',
            isSplitOpen: true,
            showModal: false,
            isSplitMinimized: false
          })
          window.electronAPI?.setQueueViewMode?.({ mode: 'split', isSplitOpen: true })
          if (res?.blockedCount > 0) {
            notifyEnqueueResult(res)
          }
        } catch (err: any) {
          console.error('🖥️ 确认跳过并加入分析队列失败:', err)
          toast.error(err?.message || t('加入分析队列失败'))
        }
      } else {
        await get().refresh()
      }
    },
    /**
     * 全部重新分析：所选文件整体强制重跑（典型场景：更换模型后希望用新模型重新分析）。
     */
    handleConfirmReanalyze: async () => {
      const { pendingAddItems } = get()

      // 重置状态并隐藏弹窗
      set({
        showConfirmModal: false,
        confirmModalFiles: [],
        confirmModalInsufficientFiles: [],
        confirmModalUntouchedCount: 0,
        pendingAddItems: [],
        pendingForceReanalyze: false
      })

      if (pendingAddItems.length > 0) {
        try {
          const res = await window.electronAPI!.addToAnalysisQueue(pendingAddItems, true)
          await get().refresh()
          if (res && res.addedCount === 0 && res.updatedCount === 0) {
            notifyEnqueueResult(res)
            return
          }
          await get().start()
          // 强制以 split 面板形式打开队列，确保用户可见进度
          useAnalysisQueueStore.setState({
            viewMode: 'split',
            isSplitOpen: true,
            showModal: false,
            isSplitMinimized: false
          })
          window.electronAPI?.setQueueViewMode?.({ mode: 'split', isSplitOpen: true })
          if (res?.blockedCount > 0) {
            notifyEnqueueResult(res)
          }
        } catch (err: any) {
          console.error('🖥️ 确认全部重新分析失败:', err)
          toast.error(err?.message || t('加入分析队列失败'))
        }
      }
    },

    isSplitMinimized: localStorage.getItem('queue_split_minimized') === 'true',
    setIsSplitMinimized: minimized => {
      localStorage.setItem('queue_split_minimized', String(minimized))
      set({ isSplitMinimized: minimized })
    },

    setViewMode: mode => {
      localStorage.setItem('queue_view_mode', mode)
      const isSplitOpen = mode === 'split'
      set({ viewMode: mode, isSplitOpen, showModal: false, isSplitMinimized: false })
      window.electronAPI?.setQueueViewMode?.({ mode, isSplitOpen })
    },

    setSplitHeight: height => {
      const validHeight = Math.max(150, Math.min(height, window.innerHeight * 0.7))
      localStorage.setItem('queue_split_height', String(validHeight))
      set({ splitHeight: validHeight })
    },

    setIsSplitOpen: open => set({ isSplitOpen: open }),

    setQueueWorkspaceId: wsId => {
      const normalizedWsId =
        typeof wsId === 'number' && Number.isFinite(wsId) && wsId > 0 ? wsId : null
      // 绝不修改主窗口 currentWorkspaceDirectory；仅独立更新队列视图投影并拉取目标工作区快照
      flushAnalysisQueueUpdates()
      cachedSnapshot = null
      const effectiveWsId =
        normalizedWsId ?? useVirtualDirectoryStore.getState().currentWorkspaceDirectory?.id
      set({
        queueWorkspaceId: normalizedWsId,
        snapshot: projectSnapshotForWorkspace(rawSnapshotState, effectiveWsId)
      })
      if (
        typeof window !== 'undefined' &&
        typeof window.electronAPI?.getAnalysisQueue === 'function'
      ) {
        void get().refresh(effectiveWsId)
      }
    },

    setActiveTab: tab => set({ activeTab: tab }),

    setLocatedTarget: target => set({ locatedTarget: target }),

    consumeLocatedTarget: () => {
      const current = get().locatedTarget
      if (current) {
        set({ locatedTarget: null })
      }
      return current
    },

    openAndLocateQueue: async payload => {
      const { viewMode } = get()
      const targetWsId =
        typeof payload.workspaceId === 'number' &&
        Number.isFinite(payload.workspaceId) &&
        payload.workspaceId > 0
          ? payload.workspaceId
          : undefined

      if (viewMode === 'window' && typeof window.electronAPI?.locateQueueWindow === 'function') {
        try {
          await window.electronAPI.locateQueueWindow({
            ...payload,
            workspaceId: targetWsId,
            highlight: payload.highlight ?? true
          })
        } catch (err) {
          console.error('🖥️ 独立队列窗口定位失败:', err)
        }
        return
      }

      const nonce = ++localLocateNonce
      const nextTarget: QueueLocateTarget = {
        ...payload,
        workspaceId: targetWsId,
        highlight: payload.highlight ?? true,
        nonce
      }
      const nextWsId = targetWsId ?? get().queueWorkspaceId
      const effectiveWsId =
        nextWsId ?? useVirtualDirectoryStore.getState().currentWorkspaceDirectory?.id

      cachedSnapshot = null
      set({
        activeTab: payload.tab,
        queueWorkspaceId: nextWsId ?? null,
        locatedTarget: nextTarget,
        isSplitOpen: true,
        isSplitMinimized: false,
        showModal: false,
        snapshot: projectSnapshotForWorkspace(rawSnapshotState, effectiveWsId)
      })
      if (
        typeof window !== 'undefined' &&
        typeof window.electronAPI?.getAnalysisQueue === 'function'
      ) {
        void get().refresh(effectiveWsId)
      }
    },

    setShowModal: v => set({ showModal: v, backgroundMode: !v }),
    setShowReconciliationDialog: v => {
      const prevOpen = get().showReconciliationDialog
      const dialogWsId = get().reconciliationDialogWorkspaceId
      set({ showReconciliationDialog: v })
      // 弹窗关闭后静默刷新对应工作区徽章计数（如用户已完成更名/不更名，立即清零或刷新）
      if (prevOpen && !v) {
        const targetWsId = dialogWsId ?? resolveActiveReconciliationWorkspaceId()
        if (targetWsId != null) {
          void get().refreshReconciliationCount(targetWsId)
        }
      }
    },

    refreshReconciliationCount: async (workspaceId?: number) => {
      const targetWsId =
        typeof workspaceId === 'number' && Number.isFinite(workspaceId) && workspaceId > 0
          ? workspaceId
          : resolveActiveReconciliationWorkspaceId()
      if (
        targetWsId == null ||
        typeof window === 'undefined' ||
        !window.electronAPI?.checkExtensionMismatch
      ) {
        return 0
      }

      const entry = getOrCreateInFlightReconciliation(targetWsId, false, set)
      const outcome = await entry.promise
      if (!outcome.ok) {
        return get().reconciliationCountByWorkspace[targetWsId] ?? 0
      }
      const count = outcome.files.length
      set(state => ({
        reconciliationCountByWorkspace: {
          ...state.reconciliationCountByWorkspace,
          [targetWsId]: count
        }
      }))
      return count
    },

    triggerExtensionReconciliationCheck: async (
      workspaceId?: number,
      options?: { notifyIfEmpty?: boolean }
    ): Promise<ExtensionReconciliationCheckResult> => {
      if (typeof window === 'undefined' || !window.electronAPI?.checkExtensionMismatch) {
        return { status: 'completed', count: 0 }
      }

      const initialActiveWsId = resolveActiveReconciliationWorkspaceId()
      let targetWsId: number | null =
        typeof workspaceId === 'number' && Number.isFinite(workspaceId) && workspaceId > 0
          ? workspaceId
          : initialActiveWsId

      if (targetWsId == null && window.electronAPI.getCurrentWorkspaceDirectory) {
        try {
          const dir = await window.electronAPI.getCurrentWorkspaceDirectory()
          if (dir?.id != null && Number.isFinite(Number(dir.id)) && Number(dir.id) > 0) {
            targetWsId = Number(dir.id)
          }
        } catch {
          return { status: 'error', count: 0 }
        }
      }

      if (targetWsId == null) {
        return { status: 'completed', count: 0 }
      }

      // 并发在途复用：同工作区已有检查在途时复用同一底层 Promise；
      // 若任意等待方要求 notifyIfEmpty，则该在途批次升级为可提示，并在收尾时至多弹出 1 次空态 Toast
      const entry = getOrCreateInFlightReconciliation(
        targetWsId,
        options?.notifyIfEmpty === true,
        set
      )
      const outcome = await entry.promise
      if (!outcome.ok) {
        return {
          status: 'error',
          count: get().reconciliationCountByWorkspace[targetWsId] ?? 0
        }
      }

      const files = outcome.files
      const count = files.length

      set(state => ({
        reconciliationCountByWorkspace: {
          ...state.reconciliationCountByWorkspace,
          [targetWsId]: count
        }
      }))

      // Stale-Response Guard：异步 IPC 返回时校验当前活跃工作区是否仍为目标工作区（含工作区卸载过渡态）
      const currentActiveWsId = resolveActiveReconciliationWorkspaceId()
      if (
        (currentActiveWsId != null && Number(currentActiveWsId) !== Number(targetWsId)) ||
        (initialActiveWsId != null && currentActiveWsId == null)
      ) {
        return { status: 'stale', count }
      }

      if (count > 0) {
        set({
          reconciliationFiles: files,
          reconciliationDialogWorkspaceId: targetWsId,
          showReconciliationDialog: true
        })
        return { status: 'completed', count }
      }

      if (entry.notifyIfEmpty && !entry.emptyToastShown) {
        entry.emptyToastShown = true
        toast.info(t('当前无需校准的已分析文件'))
      }
      return { status: 'completed', count: 0 }
    },

    toggleQueue: () => {
      const { viewMode, isSplitOpen, showModal } = get()
      if (showModal) {
        set({ showModal: false })
        return
      }
      if (viewMode === 'split') {
        const nextOpen = !isSplitOpen
        set({ isSplitOpen: nextOpen, isSplitMinimized: false })
      } else if (isSplitOpen) {
        // viewMode 为 'window' 但 split 面板被强制打开（如批量分析后），
        // 再次点击应关闭而非继续强制打开，保证「队列 x/x」按钮可正常切换显隐
        set({ isSplitOpen: false, showModal: false, isSplitMinimized: false })
      } else {
        // 从工具栏/Footer 点击时，统一切换到底部分栏面板
        // 避免用户因 viewMode 被持久化为 'window' 而无法正常切换队列面板
        set({ viewMode: 'split', isSplitOpen: true, showModal: false, isSplitMinimized: false })
        window.electronAPI?.setQueueViewMode?.({ mode: 'split', isSplitOpen: true })
      }
    },

    refresh: async (workspaceId?: number) => {
      const reqSeq = ++refreshRequestSeq
      const currentWs = useVirtualDirectoryStore.getState().currentWorkspaceDirectory
      const queueWsId = get().queueWorkspaceId
      const wsId =
        typeof workspaceId === 'number' && Number.isFinite(workspaceId) && workspaceId > 0
          ? workspaceId
          : (queueWsId ?? currentWs?.id ?? 0)
      const snap = await window.electronAPI!.getAnalysisQueue(wsId)
      // 若期间发起了更新的 refresh（例如快速切换工作区），丢弃过时响应防覆写
      if (reqSeq !== refreshRequestSeq) return
      const latestQueueWsId = get().queueWorkspaceId
      const latestWsId =
        latestQueueWsId ?? useVirtualDirectoryStore.getState().currentWorkspaceDirectory?.id
      const merged = mergeRawSnapshotFromRefresh(
        (snap as AnalysisQueueSnapshot) || emptySnapshot,
        wsId
      )
      cachedSnapshot = null
      set({ snapshot: projectSnapshotForWorkspace(merged, latestWsId) })
    },

    addItems: async (items, forceReanalyze) => {
      captureEvent('添加分析项目', {
        count: items.length,
        forceReanalyze,
        first_item_type: items[0]?.type
      })

      const checkFn =
        window.electronAPI?.checkAlreadyAnalyzedFiles || window.electronAPI?.checkStage4Files

      if (!forceReanalyze && items.length > 1 && checkFn) {
        try {
          const analyzedRes = await checkFn(items.map(i => i.path))
          if (analyzedRes && analyzedRes.length > 0) {
            const isPathEqual =
              window.electronAPI?.utils?.isPathEqual || ((a: string, b: string) => a === b)

            // 按后端返回的 status 分为两组：
            // - analyzed     : 已按当前模式完整分析，可安全跳过
            // - insufficient : 已分析过但未达当前模式要求，必须入队补全
            const analyzedFiles: any[] = []
            const insufficientFiles: any[] = []
            items.forEach(item => {
              const hit = analyzedRes.find((res: any) => {
                const resPath = typeof res === 'string' ? res : res?.path
                return resPath && isPathEqual(resPath, item.path)
              })
              if (!hit) return
              const merged = typeof hit === 'object' ? { ...item, ...hit } : item
              if (typeof hit === 'object' && hit.status === 'insufficient') {
                insufficientFiles.push(merged)
              } else {
                analyzedFiles.push(merged)
              }
            })

            // 完全未分析的文件数量（既不完整也算不上已达标的那些）
            const reportedCount = analyzedFiles.length + insufficientFiles.length
            const untouchedCount = Math.max(0, items.length - reportedCount)

            // 触发条件：只要存在「已有分析痕迹」的文件就弹窗，而不是仅限于
            // 「可跳过」的那部分。
            //
            // 原因：insufficient（已分析但未达当前模式要求）同样需要用户知情 ——
            // 典型场景是已完成【标准分析】的文件在【全面分析】模式下会被重新分析。
            // 若只以 analyzedFiles 为条件，当所选文件全部是 insufficient 时
            // （例如 68 个已完成标准分析 + 77 个中间态，没有一个是"可跳过"的），
            // 弹窗会被整体跳过并静默入队，用户将完全不知道已完成的部分被重跑。
            if (analyzedFiles.length + insufficientFiles.length > 0) {
              set({
                confirmModalFiles: analyzedFiles,
                confirmModalInsufficientFiles: insufficientFiles,
                confirmModalUntouchedCount: untouchedCount,
                pendingAddItems: items,
                pendingForceReanalyze: !!forceReanalyze,
                showConfirmModal: true
              })
              return {
                addedCount: 0,
                updatedCount: 0,
                blockedCount: 0,
                blockedWorkspaces: [],
                pendingConfirm: true
              }
            }
          }
        } catch (err) {
          console.error('🖥️ 检查已分析文件失败:', err)
        }
      }

      const res = await window.electronAPI!.addToAnalysisQueue(items, forceReanalyze)
      await get().refresh()
      return res || { addedCount: 0, updatedCount: 0, blockedCount: 0, blockedWorkspaces: [] }
    },

    retryFailed: async (scope?: QueueActionScope) => {
      captureEvent('点击重试失败分析')
      await window.electronAPI!.retryFailedAnalysis(scope)
      await get().refresh(scope?.workspaceId)
    },

    clearPending: async (scope?: QueueActionScope) => {
      captureEvent('点击清除待处理分析')
      await window.electronAPI!.clearPendingAnalysis(scope)
      await get().refresh(scope?.workspaceId)
    },

    clearAll: async (scope?: QueueActionScope) => {
      captureEvent('点击清空所有队列')
      await window.electronAPI!.clearAllAnalysis?.(scope)
      await get().refresh(scope?.workspaceId)
    },

    deleteItem: async (id: number) => {
      await window.electronAPI!.deleteAnalysisItem(String(id))
      await get().refresh()
    },

    start: async (workspaceId?: number | unknown) => {
      const targetWsId =
        typeof workspaceId === 'number'
          ? workspaceId
          : useVirtualDirectoryStore.getState().currentWorkspaceDirectory?.id
      captureEvent('开始分析')
      await window.electronAPI!.startAnalysis(targetWsId)
      await get().refresh()
    },

    pause: async (workspaceId?: number | unknown) => {
      const targetWsId =
        typeof workspaceId === 'number'
          ? workspaceId
          : useVirtualDirectoryStore.getState().currentWorkspaceDirectory?.id
      captureEvent('暂停分析')
      try {
        set(state => ({ snapshot: { ...state.snapshot, running: false } }))
        await window.electronAPI!.pauseAnalysis(targetWsId)
      } catch (e) {
        console.error('🖥️ Store: pause API call failed', e)
      }
      await get().refresh()
    }
  }))

function cancelBucketTimers(bucket: RendererBucketState): void {
  if (bucket.rafId !== null) {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(bucket.rafId)
    }
    bucket.rafId = null
  }
  if (bucket.timeoutId !== null) {
    clearTimeout(bucket.timeoutId)
    bucket.timeoutId = null
  }
}

function getOrCreateRendererBucket(wsId: string, kind: string): RendererBucketState {
  const key = `${wsId}::${kind}`
  let bucket = rendererBuckets.get(key)
  if (!bucket) {
    bucket = {
      key,
      wsId,
      kind,
      latestSeq: 0,
      pendingSeq: undefined,
      pendingResync: false,
      pendingIsDualTrack: false,
      pendingMode: 'none',
      pendingMeta: null,
      pendingItemsById: new Map(),
      latestFullItemIds: null,
      pendingMetaPatch: null,
      pendingAddedItems: new Map(),
      pendingRemovedIds: new Set(),
      pendingItemDeltas: new Map(),
      pendingDeltas: [],
      rafId: null,
      timeoutId: null
    }
    rendererBuckets.set(key, bucket)
  }
  return bucket
}

function applyTerminalSideEffects(
  deltas: AnalysisTerminalDelta[],
  isDualTrack: boolean,
  prevSnapshot: AnalysisQueueSnapshot,
  currentSnapshot: AnalysisQueueSnapshot,
  filteredItems: AnalysisQueueItem[]
): void {
  const items = currentSnapshot.items || []
  const completedItems = items.filter((i: any) => i.status === 'completed')

  // PRD-0045：分析管线云端成功点亮「已启动」/失败写入引擎异常（仅生效引擎=cloud 时）
  try {
    const mode = useSettingsStore.getState()?.config?.aiServiceMode
    if (mode === 'cloud') {
      if (isDualTrack) {
        for (const delta of deltas) {
          if (delta.status === 'completed') {
            notifyCloudAnalyzeSuccess()
          } else if (delta.status === 'failed') {
            notifyCloudAnalyzeFailure(delta.error || 'failed', {
              provider: '',
              model: '',
              asActiveEngine: true
            })
          }
        }
      } else {
        const prevCompleted = (prevSnapshot?.items || []).filter(
          (i: any) => i.status === 'completed'
        ).length
        if (completedItems.length > prevCompleted) {
          notifyCloudAnalyzeSuccess()
        }
        const prevFailed = (prevSnapshot?.items || []).filter(
          (i: any) => i.status === 'failed'
        ).length
        const failedItems = items.filter((i: any) => i.status === 'failed')
        if (failedItems.length > prevFailed) {
          const last = failedItems[failedItems.length - 1]
          notifyCloudAnalyzeFailure(
            last?.error || (last as any)?.message || String(last?.status || 'failed'),
            {
              provider: '',
              model: '',
              asActiveEngine: true
            }
          )
        }
      }
    }
  } catch {
    // 状态通知失败不影响分析队列本身
  }

  if (lastRunningState && !currentSnapshot.running) {
    const failedCount = items.filter((i: any) => i.status === 'failed').length
    const completedCount = completedItems.length

    captureEvent('分析会话结束', {
      total_items: items.length,
      completed_count: completedCount,
      failed_count: failedCount
    })

    // 触发扩展名校准检查（统一入口：含 Stale-Response Guard 与在途 Promise 复用）
    const finishedWsId =
      prevSnapshot.activeRunningWorkspaceId != null &&
      Number.isFinite(Number(prevSnapshot.activeRunningWorkspaceId)) &&
      Number(prevSnapshot.activeRunningWorkspaceId) > 0
        ? Number(prevSnapshot.activeRunningWorkspaceId)
        : undefined
    void useAnalysisQueueStore
      .getState()
      .triggerExtensionReconciliationCheck(finishedWsId, { notifyIfEmpty: false })
  }

  // 检查是否有新的文件分析完成，触发虚拟目录的小红点/呼吸点提示
  // 双轨模式下 terminalDeltas 本身就是增量事件，不受 hasInitialSnapshotLoaded 门控
  if (isDualTrack) {
    const currentWsId = useVirtualDirectoryStore.getState().currentWorkspaceDirectory?.id
    const newlyCompletedItems = deltas.filter(d => {
      if (d.status !== 'completed') return false
      const isFile = d.itemType ? d.itemType === 'file' : !d.isDirectory
      if (!isFile) return false
      if (currentWsId && d.workspaceId && String(d.workspaceId) !== String(currentWsId)) {
        return false
      }
      return true
    })
    if (newlyCompletedItems.length > 0) {
      import('./analyzed-directory-store')
        .then(({ useAnalyzedDirectoryStore }) => {
          useAnalyzedDirectoryStore.getState().incrementNewFilesCount(newlyCompletedItems as any[])
        })
        .catch(err => {
          console.error('🖥️ 无法加载已分析目录Store:', err)
        })
    }
  } else if (hasInitialSnapshotLoaded) {
    const currentCompletedFiles = filteredItems.filter(
      (i: any) => i.status === 'completed' && i.itemType === 'file'
    )
    const prevCompletedIds = new Set(
      (prevSnapshot.items || [])
        .filter((i: any) => i.status === 'completed' && i.itemType === 'file')
        .map((i: any) => i.id)
    )

    const newlyCompletedItems = currentCompletedFiles.filter(
      (i: any) => !prevCompletedIds.has(i.id)
    )

    if (newlyCompletedItems.length > 0) {
      import('./analyzed-directory-store')
        .then(({ useAnalyzedDirectoryStore }) => {
          useAnalyzedDirectoryStore.getState().incrementNewFilesCount(newlyCompletedItems)
        })
        .catch(err => {
          console.error('🖥️ 无法加载已分析目录Store:', err)
        })
    }
  } else {
    hasInitialSnapshotLoaded = true
  }

  lastRunningState = Boolean(currentSnapshot.running)
}

function flushBucket(key: string): void {
  const bucket = rendererBuckets.get(key)
  if (!bucket) return
  cancelBucketTimers(bucket)

  const hasPendingFull =
    bucket.pendingMode === 'full' &&
    (bucket.pendingMeta !== null || bucket.latestFullItemIds !== null)
  const hasPendingDelta = bucket.pendingMode === 'delta'
  const hasPendingDeltas = bucket.pendingDeltas.length > 0
  if (!hasPendingFull && !hasPendingDelta && !hasPendingDeltas && !bucket.pendingResync) return

  const prevProjectedSnapshot = useAnalysisQueueStore.getState().snapshot
  const pendingDeltas = bucket.pendingDeltas.splice(0, bucket.pendingDeltas.length)
  const isDualTrack = bucket.pendingIsDualTrack
  const incomingSeq = bucket.pendingSeq
  const incomingSnapshotSeq = bucket.pendingSnapshotSeq
  const resyncRequired = bucket.pendingResync
  const hasSeqGap =
    isDualTrack &&
    incomingSeq !== undefined &&
    bucket.latestSeq > 0 &&
    incomingSeq > bucket.latestSeq + 1

  if (incomingSeq !== undefined && incomingSeq > bucket.latestSeq) {
    bucket.latestSeq = incomingSeq
  }
  bucket.pendingSeq = undefined
  bucket.pendingSnapshotSeq = undefined
  bucket.pendingResync = false
  bucket.pendingIsDualTrack = false
  bucket.pendingMode = 'none'

  let appliedDeltaIncremental = false
  const storeQueueWsId = useAnalysisQueueStore.getState().queueWorkspaceId
  const currentWsId =
    storeQueueWsId ?? useVirtualDirectoryStore.getState().currentWorkspaceDirectory?.id
  const belongsToCurrentWs = (item: AnalysisQueueItem): boolean => {
    if (currentWsId === undefined || currentWsId === null || (currentWsId as any) === '') {
      return true
    }
    return !(item as any).workspaceId || String((item as any).workspaceId) === String(currentWsId)
  }

  if (hasPendingFull) {
    // 若主进程提供了全局单调 snapshotSeq，则仅接受 >= latestGlobalSnapshotSeq 的全量快照，
    // 防止 'global' 桶与具体 wsId 桶跨帧乱序覆盖或已删跨区条目复活
    const isStaleGlobalSnapshot =
      incomingSnapshotSeq !== undefined && incomingSnapshotSeq < latestGlobalSnapshotSeq

    if (!isStaleGlobalSnapshot) {
      if (incomingSnapshotSeq !== undefined) {
        latestGlobalSnapshotSeq = incomingSnapshotSeq
      }
      const fullIds = bucket.latestFullItemIds
      const nextItems: AnalysisQueueItem[] = []
      if (incomingSnapshotSeq === undefined && bucket.wsId !== GLOBAL_BUCKET_WS) {
        // 兼容单测直接构造的局部快照：保留其他工作区未覆盖项
        for (const existing of rawSnapshotState.items || []) {
          const ws = (existing as any).workspaceId
          if (ws && String(ws) !== bucket.wsId && (!fullIds || !fullIds.has(existing.id))) {
            nextItems.push(existing)
          }
        }
      }
      if (fullIds) {
        for (const id of fullIds) {
          const merged = bucket.pendingItemsById.get(id)
          if (merged) nextItems.push(merged)
        }
      } else {
        for (const merged of bucket.pendingItemsById.values()) {
          nextItems.push(merged)
        }
      }

      rawSnapshotState = {
        ...(bucket.pendingMeta || rawSnapshotState),
        items: nextItems
      }
      syncRawItemsMapFromSnapshot(rawSnapshotState)
      cachedSnapshot = null
    }
    bucket.pendingMeta = null
    bucket.pendingItemsById.clear()
    bucket.latestFullItemIds = null
  } else if (hasPendingDelta) {
    const metaPatch = bucket.pendingMetaPatch
    const addedList = Array.from(bucket.pendingAddedItems.values())
    const removedList = Array.from(bucket.pendingRemovedIds.values())
    const itemDeltaList = Array.from(bucket.pendingItemDeltas.values())
    bucket.pendingMetaPatch = null
    bucket.pendingAddedItems.clear()
    bucket.pendingRemovedIds.clear()
    bucket.pendingItemDeltas.clear()

    const isStaleGlobalSnapshot =
      incomingSnapshotSeq !== undefined && incomingSnapshotSeq < latestGlobalSnapshotSeq

    if (!hasBaselineSnapshot) {
      // 缺失本地基线收到 delta 帧：先消费同帧 terminalDeltas 避免冷启动丢小红点/云端上报，再触发 refresh() 拉取全量
      const freshDeltas = pendingDeltas.filter(d => rememberTerminalKey(makeTerminalKey(d)))
      if (freshDeltas.length > 0) {
        applyTerminalSideEffects(
          freshDeltas,
          isDualTrack,
          prevProjectedSnapshot,
          rawSnapshotState,
          prevProjectedSnapshot.items || []
        )
      }
      if (
        typeof window !== 'undefined' &&
        typeof window.electronAPI?.getAnalysisQueue === 'function'
      ) {
        void useAnalysisQueueStore.getState().refresh()
      }
      return
    }

    if (!isStaleGlobalSnapshot) {
      if (incomingSnapshotSeq !== undefined) {
        latestGlobalSnapshotSeq = incomingSnapshotSeq
      }
      // P1 防脏缓存错绑：仅当 cachedSnapshot 与当前 prevProjectedSnapshot 同引用时，才原地增量修补 cachedIdMap/cachedPathMap
      const canPatchCachedMaps = cachedSnapshot !== null && cachedSnapshot === prevProjectedSnapshot

      for (const removedId of removedList) {
        const oldItem = rawItemsById.get(removedId)
        rawItemsById.delete(removedId)
        if (canPatchCachedMaps && oldItem) {
          cachedIdMap.delete(removedId)
          if (oldItem.path) cachedPathMap.delete(normalizeCachePath(oldItem.path))
        }
      }

      for (const added of addedList) {
        rawItemsById.set(added.id, added)
        if (canPatchCachedMaps && belongsToCurrentWs(added)) {
          cachedIdMap.set(added.id, added)
          if (added.path) cachedPathMap.set(normalizeCachePath(added.path), added)
        }
      }

      for (const delta of itemDeltaList) {
        const prev = rawItemsById.get(delta.id)
        if (!prev) continue
        const updated = applyItemDeltaInPlace(prev, delta)
        rawItemsById.set(delta.id, updated)
        if (canPatchCachedMaps && belongsToCurrentWs(updated)) {
          cachedIdMap.set(updated.id, updated)
          if (updated.path) cachedPathMap.set(normalizeCachePath(updated.path), updated)
        }
      }

      const nextMeta = applyMetaPatchToSnapshot(rawSnapshotState, metaPatch)
      const nextItems = Array.from(rawItemsById.values())
      if (addedList.length > 0) {
        // 增量帧新增项时维持与主进程同源顺序：文件排最前、目录排最后，同类型按 priority 降序、id 升序
        nextItems.sort((a, b) => {
          const aIsDir = a.itemType === 'directory' ? 1 : 0
          const bIsDir = b.itemType === 'directory' ? 1 : 0
          if (aIsDir !== bIsDir) return aIsDir - bIsDir
          const aPriority = Number((a as AnalysisQueueItem & { priority?: number }).priority ?? 0)
          const bPriority = Number((b as AnalysisQueueItem & { priority?: number }).priority ?? 0)
          if (aPriority !== bPriority) return bPriority - aPriority
          return a.id - b.id
        })
        rawItemsById.clear()
        for (const item of nextItems) {
          rawItemsById.set(item.id, item)
        }
      }
      rawSnapshotState = {
        ...nextMeta,
        items: nextItems
      }
      appliedDeltaIncremental = canPatchCachedMaps
    }
  }

  const projected = projectSnapshotForWorkspace(rawSnapshotState, currentWsId)
  if (appliedDeltaIncremental) {
    // 增量维护 cachedIdMap/cachedPathMap 后直接绑定新 snapshot 引用，getQueueMaps 命中 O(1) 缓存、零全量重建
    cachedSnapshot = projected
  }
  useAnalysisQueueStore.setState({ snapshot: projected })

  const freshDeltas = pendingDeltas.filter(d => rememberTerminalKey(makeTerminalKey(d)))
  applyTerminalSideEffects(
    freshDeltas,
    isDualTrack,
    prevProjectedSnapshot,
    rawSnapshotState,
    projected.items
  )

  if (
    (resyncRequired || hasSeqGap) &&
    typeof window !== 'undefined' &&
    typeof window.electronAPI?.getAnalysisQueue === 'function'
  ) {
    void useAnalysisQueueStore.getState().refresh()
  }
}

export function flushAnalysisQueueUpdates(): void {
  for (const key of Array.from(rendererBuckets.keys())) {
    flushBucket(key)
  }
}

export function getRawAnalysisQueueSnapshot(): AnalysisQueueSnapshot {
  return rawSnapshotState
}

export function resetAnalysisQueueCoalescerForTest(): void {
  for (const bucket of rendererBuckets.values()) {
    cancelBucketTimers(bucket)
  }
  rendererBuckets.clear()
  seenTerminalKeys.clear()
  rawItemsById.clear()
  rawSnapshotState = emptySnapshot
  hasBaselineSnapshot = false
  hasInitialSnapshotLoaded = false
  lastRunningState = false
  latestGlobalSnapshotSeq = 0
  refreshRequestSeq = 0
  cachedSnapshot = null
  cachedIdMap = new Map()
  cachedPathMap = new Map()
  queueMapRebuildCount = 0
}

export function enqueueAnalysisQueueUpdate(rawPayload: unknown): void {
  const normalized = normalizeQueuePayload(rawPayload)
  const bucket = getOrCreateRendererBucket(normalized.wsId, normalized.kind)

  // 忽略乱序/过期旧帧的快照覆盖（但保留未见过的 terminalDeltas）
  const isStaleSeq =
    normalized.isDualTrack &&
    normalized.seq !== undefined &&
    bucket.latestSeq > 0 &&
    normalized.seq <= bucket.latestSeq

  if (!isStaleSeq) {
    bucket.pendingIsDualTrack = bucket.pendingIsDualTrack || normalized.isDualTrack
    if (normalized.seq !== undefined) {
      bucket.pendingSeq =
        bucket.pendingSeq !== undefined
          ? Math.max(bucket.pendingSeq, normalized.seq)
          : normalized.seq
    }
    if (normalized.snapshotSeq !== undefined) {
      bucket.pendingSnapshotSeq =
        bucket.pendingSnapshotSeq !== undefined
          ? Math.max(bucket.pendingSnapshotSeq, normalized.snapshotSeq)
          : normalized.snapshotSeq
    }
    if (normalized.resyncRequired) {
      bucket.pendingResync = true
    }

    if (normalized.frameType === 'delta') {
      if (!hasBaselineSnapshot && bucket.pendingMode !== 'full') {
        bucket.pendingResync = true
        bucket.pendingMode = 'delta'
      } else if (bucket.pendingMode !== 'full') {
        bucket.pendingMode = 'delta'
        if (normalized.metaPatch) {
          bucket.pendingMetaPatch = normalized.metaPatch
        }
        if (normalized.addedItems) {
          for (const added of normalized.addedItems) {
            if (added && added.id != null) {
              bucket.pendingRemovedIds.delete(added.id)
              bucket.pendingAddedItems.set(added.id, added)
            }
          }
        }
        if (normalized.removedIds) {
          for (const removedId of normalized.removedIds) {
            bucket.pendingAddedItems.delete(removedId)
            bucket.pendingItemDeltas.delete(removedId)
            bucket.pendingRemovedIds.add(removedId)
          }
        }
        if (normalized.itemDeltas) {
          for (const delta of normalized.itemDeltas) {
            if (delta && delta.id != null) {
              const addedPrev = bucket.pendingAddedItems.get(delta.id)
              if (addedPrev) {
                bucket.pendingAddedItems.set(delta.id, applyItemDeltaInPlace(addedPrev, delta))
              } else {
                const prevDelta = bucket.pendingItemDeltas.get(delta.id)
                bucket.pendingItemDeltas.set(
                  delta.id,
                  prevDelta ? { ...prevDelta, ...delta } : delta
                )
              }
            }
          }
        }
      }
    } else if (normalized.snapshot) {
      // full 帧优先覆盖同帧内残留的 delta 缓冲
      bucket.pendingMode = 'full'
      bucket.pendingMetaPatch = null
      bucket.pendingAddedItems.clear()
      bucket.pendingRemovedIds.clear()
      bucket.pendingItemDeltas.clear()
      const { items = [], ...meta } = normalized.snapshot
      bucket.pendingMeta = meta
      const idSet = new Set<number>()
      for (const item of items) {
        if (item && item.id != null) {
          idSet.add(item.id)
          const prev = bucket.pendingItemsById.get(item.id)
          bucket.pendingItemsById.set(item.id, prev ? { ...prev, ...item } : item)
        }
      }
      bucket.latestFullItemIds = idSet
    }
  }

  if (normalized.terminalDeltas.length > 0) {
    if (normalized.isDualTrack) {
      bucket.pendingIsDualTrack = true
    }
    for (const delta of normalized.terminalDeltas) {
      bucket.pendingDeltas.push(delta)
    }
  }

  if (bucket.rafId === null && bucket.timeoutId === null) {
    if (typeof requestAnimationFrame === 'function') {
      bucket.rafId = requestAnimationFrame(() => flushBucket(bucket.key))
    }
    bucket.timeoutId = setTimeout(() => flushBucket(bucket.key), COALESCER_FALLBACK_TIMEOUT_MS)
  }
}

// 仅在首次加载的模块实例上注册全局事件订阅，避免模块实例分裂时重复注册监听器
if (!(typeof window !== 'undefined' && (window as any)[GLOBAL_INIT_KEY])) {
  if (typeof window !== 'undefined') {
    ;(window as any)[GLOBAL_INIT_KEY] = true
  }

  // Subscribe to workspace directory changes
  useVirtualDirectoryStore.subscribe((state, prevState) => {
    if (state.currentWorkspaceDirectory?.id !== prevState.currentWorkspaceDirectory?.id) {
      // 仅当队列未手动解耦切换工作目录（queueWorkspaceId === null）时跟随主窗口切换
      const decoupledWsId = useAnalysisQueueStore.getState().queueWorkspaceId
      if (decoupledWsId !== null) return
      // 切换 wsId 时：flush 旧桶并取消旧定时器，不得无差别丢弃未消费原始状态
      flushAnalysisQueueUpdates()
      hasInitialSnapshotLoaded = false
      cachedSnapshot = null
      const nextWsId = state.currentWorkspaceDirectory?.id
      useAnalysisQueueStore.setState({
        snapshot: projectSnapshotForWorkspace(rawSnapshotState, nextWsId)
      })
      if (typeof window.electronAPI?.getAnalysisQueue === 'function') {
        useAnalysisQueueStore.getState().refresh()
      }
    }
  })

  // 隐藏态双保险与恢复立刷（B1 / J-01）
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushAnalysisQueueUpdates()
      } else if (document.visibilityState === 'visible') {
        flushAnalysisQueueUpdates()
        if (typeof window.electronAPI?.getAnalysisQueue === 'function') {
          void useAnalysisQueueStore.getState().refresh()
        }
      }
    })
  }

  // Subscribe to main-process updates once per app
  if (typeof window !== 'undefined' && window.electronAPI) {
    // 监听分析队列动态刹车事件（当工作区处于 pending 时主动提示并引导配置）
    window.electronAPI.onAnalysisQueueLatchBrake?.((payload: { workspaceId: number }) => {
      toast.warning(
        t('当前工作区尚未配置 AI 策略，分析已暂停。请先完成工作区配置。'),
        6000,
        `latch-brake-${payload.workspaceId}`,
        {
          label: t('前往配置'),
          onClick: () => {
            useSettingsStore.getState().openSettings(SettingsCategory.WORKSPACE_CONFIG, {
              workspaceId: payload.workspaceId
            })
          }
        }
      )
    })

    const unsub = window.electronAPI!.onAnalysisQueueUpdated((payload: any) => {
      enqueueAnalysisQueueUpdate(payload)
    })

    window.electronAPI.onQueueViewModeChanged(({ mode, isSplitOpen }) => {
      localStorage.setItem('queue_view_mode', mode)
      useAnalysisQueueStore.setState({ viewMode: mode, isSplitOpen })
    })

    // 在订阅后立即执行一次主动刷新，以确保初始状态同步
    useAnalysisQueueStore.getState().refresh()

    // Note: no cleanup here since this module is singleton
  }
}

if (typeof window !== 'undefined') {
  // 注册/复用全局单例，避免 Vite dev 模块实例分裂导致多个 store 状态不同步
  ;(window as any)[GLOBAL_STORE_KEY] = useAnalysisQueueStore
  ;(window as any).useAnalysisQueueStore = useAnalysisQueueStore
}

// 维护快速 Map 缓存，加速基于 ID 和路径的 O(1) 查找，避免大型队列下的线性查找开销
let cachedSnapshot: AnalysisQueueSnapshot | null = null
let cachedIdMap = new Map<number, AnalysisQueueItem>()
let cachedPathMap = new Map<string, AnalysisQueueItem>()
let queueMapRebuildCount = 0

export function getQueueMapRebuildCountForTest(): number {
  return queueMapRebuildCount
}

export function getQueueMapsForTest(snapshot: AnalysisQueueSnapshot) {
  return getQueueMaps(snapshot)
}

function getQueueMaps(snapshot: AnalysisQueueSnapshot) {
  if (cachedSnapshot === snapshot) {
    return { idMap: cachedIdMap, pathMap: cachedPathMap }
  }
  queueMapRebuildCount += 1
  cachedSnapshot = snapshot
  cachedIdMap = new Map()
  cachedPathMap = new Map()

  for (const item of snapshot.items) {
    if (item.id != null) cachedIdMap.set(item.id, item)
    if (item.path) cachedPathMap.set(normalizeCachePath(item.path), item)
  }
  return { idMap: cachedIdMap, pathMap: cachedPathMap }
}

export function useFileQueueState(itemIdOrPath: string | number, isAnalyzedOnDisk?: boolean) {
  return useAnalysisQueueStore(
    useShallow(state => {
      if (itemIdOrPath === '' || itemIdOrPath === undefined || itemIdOrPath === null) {
        return { status: undefined, error: undefined }
      }

      const isNumericId =
        typeof itemIdOrPath === 'number' ||
        (!isNaN(Number(itemIdOrPath)) &&
          typeof itemIdOrPath === 'string' &&
          itemIdOrPath.trim() !== '')
      const numericId = isNumericId ? Number(itemIdOrPath) : null

      const { idMap, pathMap } = getQueueMaps(state.snapshot)
      let item: AnalysisQueueItem | undefined
      if (typeof itemIdOrPath === 'string') {
        item = pathMap.get(normalizeCachePath(itemIdOrPath))
      }

      if (!item && numericId !== null) {
        item = idMap.get(numericId)
      }

      let status: AnalysisStatus | undefined = undefined
      let error: string | undefined = undefined

      if (item) {
        status = item.status
        error = item.status === 'failed' ? item.error || undefined : undefined
      } else if (isAnalyzedOnDisk) {
        status = 'completed'
      }

      return { status, error }
    })
  )
}
