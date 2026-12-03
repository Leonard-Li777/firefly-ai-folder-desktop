import { create } from 'zustand'
import { VirtualDirectoryNode, VirtualDirectory, RescueSuggestedDirectory } from '@firefly/types'

export type Stage =
  | 'root-mode-select'
  | 'batch-rename'
  | 'batch-tag'
  | 'batch-duplicate'
  | 'mode-select'
  | 'smart-clustering'
  | 'candidates'
  | 'external-ai'
  | 'custom-tree'
  | 'structure'
  | 'organizing'
  | 'done'
export type OrganizeMode =
  | 'smart-clustering'
  | 'identity-blueprint'
  | 'workflow-preset'
  | 'fast-organize'
  | 'fine-organize'
  | 'custom-tree'
  | 'incremental-organize'
  | 'external-ai'
  | undefined

export interface OrganizeOptions {
  allowCreateNew: boolean
  skipEmptyDirs: boolean
  deduplicateFiles: boolean
  flattenToRoot: boolean
  flattenDirectories?: boolean
}

export interface ProgressInfo {
  current: number
  total: number
  message: string
}

export type OrganizeBranch = 'organize' | 'batch-rename' | 'batch-tag' | 'batch-duplicate'

interface OrganizeStoreState {
  stage: Stage
  activeBranch: OrganizeBranch
  visitedStages: Stage[]
  organizeMode: OrganizeMode
  selectedVDirId: number | null
  currentVDir: VirtualDirectory | null

  draftTree: VirtualDirectoryNode[]
  draft: {
    name: string
    strategy: string
    source: any
    perspective?: string
    rationale?: string
    description?: string
  } | null

  progressInfo: ProgressInfo
  isPaused: boolean
  finalTree: VirtualDirectoryNode[]

  unmatchedCount: number
  hasRescueFailed: boolean
  options: OrganizeOptions

  // ─── 身份蓝图 Stage 4 Done 双滑块与重塑状态 ───────────────────────────
  rawMatches: Record<number | string, Array<{ path: string; score: number; isLeaf?: boolean }>>
  filesMap: Record<number | string, any>
  /** 增量整理历史已归类文件快照（规范化目录路径 -> 文件列表），供滑块重塑无损合并 */
  preservedExistingFilesByPath: Record<string, any[]>
  userPinnedFileMap: Map<string, string[]>
  rescuePinnedFileMap: Map<string, string[]>
  rescueReasonMap: Record<string, string>
  lastRescueUndoSnapshot: {
    finalTree: VirtualDirectoryNode[]
    draftTree: VirtualDirectoryNode[]
    rescuePinnedFileMap: Map<string, string[]>
    rescueReasonMap: Record<string, string>
  } | null
  rescueSuggestedDirs: RescueSuggestedDirectory[]
  rescueMissingFeatureCount: number
  thresholdScore: number
  maxCandidatesPerFile: number

  setStage: (stage: Stage) => void
  setActiveBranch: (branch: OrganizeBranch) => void
  addVisitedStage: (stage: Stage) => void

  setOrganizeMode: (mode: OrganizeMode) => void
  setSelectedVDirId: (id: number | null) => void
  setCurrentVDir: (vdir: VirtualDirectory | null) => void
  setDraftTree: (
    tree: VirtualDirectoryNode[] | ((prev: VirtualDirectoryNode[]) => VirtualDirectoryNode[])
  ) => void
  setDraft: (
    draft: {
      name: string
      strategy: string
      source: any
      perspective?: string
      rationale?: string
      description?: string
    } | null
  ) => void
  setProgressInfo: (info: ProgressInfo) => void
  setIsPaused: (paused: boolean) => void
  setFinalTree: (
    tree: VirtualDirectoryNode[] | ((prev: VirtualDirectoryNode[]) => VirtualDirectoryNode[])
  ) => void
  setUnmatchedCount: (count: number) => void
  setHasRescueFailed: (failed: boolean) => void
  setOptions: (options: OrganizeOptions | ((prev: OrganizeOptions) => OrganizeOptions)) => void
  setRawMatches: (
    matches: Record<number | string, Array<{ path: string; score: number; isLeaf?: boolean }>>
  ) => void
  setFilesMap: (map: Record<number | string, any>) => void
  setPreservedExistingFilesByPath: (map: Record<string, any[]>) => void
  /** 共享滑块写盘尾沿防抖控制器（300ms）：handleSave/skipEmptyDirs 前 cancel，卸载无条件 flush */
  scheduleReshapeSync: (task: () => void, delayMs?: number) => void
  cancelPendingReshapeSync: () => void
  flushPendingReshapeSync: () => void
  setUserPinnedFileMap: (
    mapOrUpdater:
      | Map<string, string[]>
      | ((prev: Map<string, string[]>) => Map<string, string[]>)
  ) => void
  setRescuePinnedFileMap: (
    mapOrUpdater:
      | Map<string, string[]>
      | ((prev: Map<string, string[]>) => Map<string, string[]>)
  ) => void
  setRescueReasonMap: (
    mapOrUpdater: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>)
  ) => void
  setLastRescueUndoSnapshot: (snapshot: OrganizeStoreState['lastRescueUndoSnapshot']) => void
  setRescueSuggestedDirs: (dirs: RescueSuggestedDirectory[]) => void
  setRescueMissingFeatureCount: (count: number) => void
  setThresholdScore: (y: number) => void
  setMaxCandidatesPerFile: (n: number) => void
  // ─── 批量整理容量切片与穿透门禁 ───────────────────────────────────
  organizeFileLimitOverride: number | null
  bypassCapacityLimit: boolean
  setOrganizeFileLimitOverride: (limit: number | null) => void
  setBypassCapacityLimit: (bypass: boolean) => void
  resetOrganizeState: () => void
}

const initialOptions: OrganizeOptions = {
  allowCreateNew: true,
  skipEmptyDirs: false,
  deduplicateFiles: true,
  flattenToRoot: false
}

// 共享滑块重塑 SQLite 落盘防抖句柄（与 useOrganizeStore 绑定，防多处竞态覆写）
let pendingReshapeSyncTimer: ReturnType<typeof setTimeout> | null = null
let pendingReshapeSyncTask: (() => void) | null = null

export const useOrganizeStore = create<OrganizeStoreState>(set => ({
  stage: 'root-mode-select',
  activeBranch: 'organize',
  visitedStages: ['root-mode-select'],
  organizeMode: undefined,
  selectedVDirId: null,
  currentVDir: null,

  draftTree: [],
  draft: null,

  progressInfo: { current: 0, total: 0, message: '' },
  isPaused: false,
  finalTree: [],

  unmatchedCount: 0,
  hasRescueFailed: false,
  options: initialOptions,

  rawMatches: {},
  filesMap: {},
  preservedExistingFilesByPath: {},
  userPinnedFileMap: new Map<string, string[]>(),
  rescuePinnedFileMap: new Map<string, string[]>(),
  rescueReasonMap: {},
  lastRescueUndoSnapshot: null,
  rescueSuggestedDirs: [],
  rescueMissingFeatureCount: 0,
  thresholdScore: 0.4,
  maxCandidatesPerFile: 1,
  organizeFileLimitOverride: null,
  bypassCapacityLimit: false,
  setOrganizeFileLimitOverride: organizeFileLimitOverride => set({ organizeFileLimitOverride }),
  setBypassCapacityLimit: bypassCapacityLimit => set({ bypassCapacityLimit }),

  setStage: stage =>
    set(state => {
      let branch = state.activeBranch || 'organize'
      if (stage === 'batch-rename') {
        branch = 'batch-rename'
      } else if (stage === 'batch-tag') {
        branch = 'batch-tag'
      } else if (stage === 'batch-duplicate') {
        branch = 'batch-duplicate'
      } else if (
        stage === 'mode-select' ||
        stage === 'candidates' ||
        stage === 'custom-tree' ||
        stage === 'external-ai' ||
        stage === 'smart-clustering' ||
        stage === 'structure' ||
        stage === 'organizing' ||
        stage === 'done'
      ) {
        branch = 'organize'
      }

      const prevVisited = state.visitedStages || ['root-mode-select']
      const newVisited = prevVisited.includes(stage)
        ? prevVisited
        : [...prevVisited, stage]

      const isReturningHome = stage === 'root-mode-select'

      return {
        stage,
        activeBranch: branch,
        visitedStages: newVisited,
        ...(isReturningHome
          ? {
              organizeFileLimitOverride: null,
              bypassCapacityLimit: false
            }
          : {})
      }
    }),

  setActiveBranch: activeBranch =>
    set(state => {
      const stage = activeBranch === 'organize' ? (state.stage === 'batch-duplicate' || state.stage === 'batch-rename' || state.stage === 'batch-tag' ? 'root-mode-select' : state.stage) : activeBranch
      const prevVisited = state.visitedStages || ['root-mode-select']
      const newVisited = prevVisited.includes(stage) ? prevVisited : [...prevVisited, stage]
      return {
        activeBranch,
        stage,
        visitedStages: newVisited
      }
    }),
  addVisitedStage: stage =>
    set(state => ({
      visitedStages: (state.visitedStages || []).includes(stage)
        ? state.visitedStages
        : [...(state.visitedStages || []), stage]
    })),

  setOrganizeMode: organizeMode => set({ organizeMode }),
  setSelectedVDirId: selectedVDirId => set({ selectedVDirId }),
  setCurrentVDir: currentVDir => set({ currentVDir }),

  setDraftTree: tree =>
    set(state => ({
      draftTree: typeof tree === 'function' ? tree(state.draftTree) : tree
    })),
  setDraft: draft => set({ draft }),

  setProgressInfo: progressInfo => set({ progressInfo }),
  setIsPaused: isPaused => set({ isPaused }),

  setFinalTree: tree =>
    set(state => ({
      finalTree: typeof tree === 'function' ? tree(state.finalTree) : tree
    })),

  setUnmatchedCount: unmatchedCount => set({ unmatchedCount }),
  setHasRescueFailed: hasRescueFailed => set({ hasRescueFailed }),

  setOptions: options =>
    set(state => ({
      options: typeof options === 'function' ? options(state.options) : options
    })),

  setRawMatches: rawMatches => set({ rawMatches }),
  setFilesMap: filesMap => set({ filesMap }),
  setPreservedExistingFilesByPath: preservedExistingFilesByPath =>
    set({ preservedExistingFilesByPath }),
  scheduleReshapeSync: (task, delayMs = 300) => {
    if (pendingReshapeSyncTimer !== null) {
      clearTimeout(pendingReshapeSyncTimer)
      pendingReshapeSyncTimer = null
    }
    pendingReshapeSyncTask = task
    pendingReshapeSyncTimer = setTimeout(() => {
      pendingReshapeSyncTimer = null
      const fn = pendingReshapeSyncTask
      pendingReshapeSyncTask = null
      fn?.()
    }, delayMs)
  },
  cancelPendingReshapeSync: () => {
    if (pendingReshapeSyncTimer !== null) {
      clearTimeout(pendingReshapeSyncTimer)
      pendingReshapeSyncTimer = null
    }
    pendingReshapeSyncTask = null
  },
  flushPendingReshapeSync: () => {
    if (pendingReshapeSyncTimer !== null) {
      clearTimeout(pendingReshapeSyncTimer)
      pendingReshapeSyncTimer = null
    }
    const fn = pendingReshapeSyncTask
    pendingReshapeSyncTask = null
    fn?.()
  },
  setUserPinnedFileMap: mapOrUpdater =>
    set(state => ({
      userPinnedFileMap:
        typeof mapOrUpdater === 'function'
          ? mapOrUpdater(state.userPinnedFileMap)
          : mapOrUpdater
    })),
  setRescuePinnedFileMap: mapOrUpdater =>
    set(state => ({
      rescuePinnedFileMap:
        typeof mapOrUpdater === 'function'
          ? mapOrUpdater(state.rescuePinnedFileMap)
          : mapOrUpdater
    })),
  setRescueReasonMap: mapOrUpdater =>
    set(state => ({
      rescueReasonMap:
        typeof mapOrUpdater === 'function' ? mapOrUpdater(state.rescueReasonMap) : mapOrUpdater
    })),
  setLastRescueUndoSnapshot: lastRescueUndoSnapshot => set({ lastRescueUndoSnapshot }),
  setRescueSuggestedDirs: rescueSuggestedDirs => set({ rescueSuggestedDirs }),
  setRescueMissingFeatureCount: rescueMissingFeatureCount => set({ rescueMissingFeatureCount }),
  setThresholdScore: thresholdScore => set({ thresholdScore }),
  setMaxCandidatesPerFile: maxCandidatesPerFile => set({ maxCandidatesPerFile }),

  resetOrganizeState: () => {
    if (pendingReshapeSyncTimer !== null) {
      clearTimeout(pendingReshapeSyncTimer)
      pendingReshapeSyncTimer = null
    }
    pendingReshapeSyncTask = null
    set({
      stage: 'root-mode-select',
      activeBranch: 'organize',
      visitedStages: ['root-mode-select'],
      organizeMode: undefined,
      selectedVDirId: null,
      currentVDir: null,
      draftTree: [],
      draft: null,
      progressInfo: { current: 0, total: 0, message: '' },
      isPaused: false,
      finalTree: [],
      unmatchedCount: 0,
      hasRescueFailed: false,
      options: initialOptions,
      rawMatches: {},
      filesMap: {},
      preservedExistingFilesByPath: {},
      userPinnedFileMap: new Map<string, string[]>(),
      rescuePinnedFileMap: new Map<string, string[]>(),
      rescueReasonMap: {},
      lastRescueUndoSnapshot: null,
      rescueSuggestedDirs: [],
      rescueMissingFeatureCount: 0,
      thresholdScore: 0.4,
      maxCandidatesPerFile: 1,
      organizeFileLimitOverride: null,
      bypassCapacityLimit: false
    })
  }
}))
