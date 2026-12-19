import { useEffect, useMemo, useRef, useState } from 'react'
import type { WorkspaceDirectory } from '@firefly/types'
import { LogCategory, logger } from '@firefly/shared'
import type { FileType, StickyGroupMode } from '../types'
import { flattenSmartClusterDirectoriesToMap } from '../utils/file-grouping'

const EMPTY_CLUSTER_MAP: ReadonlyMap<string, string> = new Map()
const CACHE_TTL_MS = 5 * 60 * 1000
const MAX_CACHE_ENTRIES = 20
export const SMART_CLUSTER_DEBOUNCE_MS = 250

interface CachedClusterEntry {
  createdAt: number
  map: Map<string, string>
}

const smartClusterCache = new Map<string, CachedClusterEntry>()
const inFlightClusterRequests = new Map<string, Promise<Map<string, string>>>()

/** 仅用于单元测试清理模块级缓存与在途请求 */
export function clearSmartClusterCacheForTest(): void {
  smartClusterCache.clear()
  inFlightClusterRequests.clear()
}

function getCachedClusterMap(key: string): Map<string, string> | null {
  const entry = smartClusterCache.get(key)
  if (!entry) return null
  if (Date.now() - entry.createdAt > CACHE_TTL_MS) {
    smartClusterCache.delete(key)
    return null
  }
  return entry.map
}

function setCachedClusterMap(key: string, map: Map<string, string>): void {
  if (smartClusterCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = smartClusterCache.keys().next().value
    if (oldestKey) smartClusterCache.delete(oldestKey)
  }
  smartClusterCache.set(key, { createdAt: Date.now(), map })
}

export interface UseFileListSmartClusterParams {
  activeGroupBy: StickyGroupMode
  files: FileType[]
  workspaceDirectoryPath?: string
  workspaceDirectories: WorkspaceDirectory[]
  currentWorkspaceDirectory: WorkspaceDirectory | null
  isPathEqual: (p1?: string | null, p2?: string | null) => boolean
  isSubPath: (parent: string, child: string) => boolean
  normalizeForCache: (path: string) => string
  debounceMs?: number
}

export interface UseFileListSmartClusterResult {
  smartClusterMap: ReadonlyMap<string, string>
  smartClusterLoading: boolean
}

interface WorkspaceClusterBatch {
  workspaceId?: number
  workspaceDirectoryPath?: string
  fileIds?: number[]
  fileCount: number
}

function parseNumericFileId(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim())
    return Number.isSafeInteger(n) && n > 0 ? n : null
  }
  return null
}

/**
 * 复用系统智能聚类（organize-real-directory/smart-cluster-hac，maxDepth: 1），
 * 按当前文件列表所属工作区计算一级聚类分组映射，并带 5 分钟会话缓存与竞态取消保护。
 */
export function useFileListSmartCluster({
  activeGroupBy,
  files,
  workspaceDirectoryPath,
  workspaceDirectories,
  currentWorkspaceDirectory,
  isPathEqual,
  isSubPath,
  normalizeForCache,
  debounceMs = SMART_CLUSTER_DEBOUNCE_MS
}: UseFileListSmartClusterParams): UseFileListSmartClusterResult {
  const isEnabled = activeGroupBy === 'smart-cluster' && files.length > 0

  const { batches, requestKey } = useMemo(() => {
    if (!isEnabled) {
      return { batches: [] as WorkspaceClusterBatch[], requestKey: '' }
    }

    const byWorkspace = new Map<
      string,
      {
        workspaceId?: number
        workspaceDirectoryPath?: string
        numericIds: Set<number>
        fileCount: number
      }
    >()

    const resolveWorkspaceForFile = (
      file: FileType
    ): { workspaceId?: number; workspaceDirectoryPath?: string } | null => {
      const rawWsId = (file as any).workspaceId ?? (file as any).workspace_id
      const parsedWsId = parseNumericFileId(rawWsId)
      if (parsedWsId !== null) {
        return { workspaceId: parsedWsId }
      }
      if (file.path && workspaceDirectories.length > 0) {
        for (const ws of workspaceDirectories) {
          if (ws.path && (isPathEqual(ws.path, file.path) || isSubPath(ws.path, file.path))) {
            return { workspaceId: ws.id, workspaceDirectoryPath: ws.path }
          }
        }
      }
      if (workspaceDirectoryPath) {
        const matched = workspaceDirectories.find(
          w =>
            w.path &&
            (isPathEqual(w.path, workspaceDirectoryPath) ||
              isSubPath(w.path, workspaceDirectoryPath))
        )
        if (matched) return { workspaceId: matched.id, workspaceDirectoryPath: matched.path }
        return { workspaceDirectoryPath }
      }
      if (currentWorkspaceDirectory?.id != null) {
        return {
          workspaceId: currentWorkspaceDirectory.id,
          workspaceDirectoryPath: currentWorkspaceDirectory.path
        }
      }
      return null
    }

    for (const file of files) {
      const ws = resolveWorkspaceForFile(file)
      if (!ws) continue
      const key =
        ws.workspaceId != null
          ? `id:${ws.workspaceId}`
          : `path:${normalizeForCache(ws.workspaceDirectoryPath || '')}`
      let bucket = byWorkspace.get(key)
      if (!bucket) {
        bucket = {
          workspaceId: ws.workspaceId,
          workspaceDirectoryPath: ws.workspaceDirectoryPath,
          numericIds: new Set<number>(),
          fileCount: 0
        }
        byWorkspace.set(key, bucket)
      }
      bucket.fileCount += 1
      const fid = parseNumericFileId((file as any).fileId ?? file.id)
      if (fid !== null) {
        bucket.numericIds.add(fid)
      }
    }

    const computedBatches: WorkspaceClusterBatch[] = []
    const sigParts: string[] = []
    for (const [wsKey, bucket] of Array.from(byWorkspace.entries()).sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      if (bucket.fileCount < 2) continue
      const sortedIds = Array.from(bucket.numericIds).sort((a, b) => a - b)
      // 当该工作区内拿到的有效数字 ID 数量 >= 2 时精准限定聚类子集；否则按工作区全量聚类并在前端按路径匹配当前列表文件
      const useScopedIds = sortedIds.length >= 2
      computedBatches.push({
        workspaceId: bucket.workspaceId,
        workspaceDirectoryPath: bucket.workspaceDirectoryPath,
        fileIds: useScopedIds ? sortedIds : undefined,
        fileCount: bucket.fileCount
      })
      sigParts.push(
        useScopedIds
          ? `v2:${wsKey}#ids:${sortedIds.join(',')}`
          : `v2:${wsKey}#all:${bucket.fileCount}`
      )
    }

    return {
      batches: computedBatches,
      requestKey: sigParts.join('|')
    }
  }, [
    isEnabled,
    files,
    workspaceDirectoryPath,
    workspaceDirectories,
    currentWorkspaceDirectory,
    isPathEqual,
    isSubPath,
    normalizeForCache
  ])

  const batchesRef = useRef<WorkspaceClusterBatch[]>(batches)
  batchesRef.current = batches
  const normalizeForCacheRef = useRef(normalizeForCache)
  normalizeForCacheRef.current = normalizeForCache

  const [state, setState] = useState<{
    key: string
    map: ReadonlyMap<string, string>
    loading: boolean
  }>(() => ({ key: '', map: EMPTY_CLUSTER_MAP, loading: false }))

  useEffect(() => {
    const effectBatches = batchesRef.current
    if (!isEnabled || !requestKey || effectBatches.length === 0) {
      setState(prev =>
        prev.key === '' && !prev.loading && prev.map === EMPTY_CLUSTER_MAP
          ? prev
          : { key: '', map: EMPTY_CLUSTER_MAP, loading: false }
      )
      return
    }

    const cached = getCachedClusterMap(requestKey)
    if (cached) {
      setState({ key: requestKey, map: cached, loading: false })
      return
    }

    const smartClusterHac = window.electronAPI?.organizeRealDirectory?.smartClusterHac
    if (typeof smartClusterHac !== 'function') {
      setState({ key: requestKey, map: EMPTY_CLUSTER_MAP, loading: false })
      return
    }

    let cancelled = false
    setState(prev => ({
      key: requestKey,
      map: prev.key === requestKey ? prev.map : EMPTY_CLUSTER_MAP,
      loading: true
    }))

    const run = async () => {
      if (cancelled) return

      try {
        let pending = inFlightClusterRequests.get(requestKey)
        if (!pending) {
          pending = (async () => {
            const merged = new Map<string, string>()
            let allSucceeded = true
            const results = await Promise.all(
              effectBatches.map(batch =>
                smartClusterHac({
                  workspaceId: batch.workspaceId,
                  workspaceDirectoryPath: batch.workspaceDirectoryPath,
                  fileIds: batch.fileIds,
                  // 使用 2 层精细语义聚类并在前端展平取叶子语义簇，避免 maxDepth: 1 过粗退化为「纯文本 / 图片 / 快捷方式指向」等文件格式大类
                  maxDepth: 2,
                  maxRootDirectories: Math.min(
                    16,
                    Math.max(6, Math.ceil(Math.sqrt(batch.fileCount)))
                  ),
                  maxSubdirectories: 8,
                  maxLeafSize: 20,
                  similarityThreshold: 0.65,
                  clusteringMode: 'precise'
                }).catch(err => {
                  allSucceeded = false
                  logger.warn(LogCategory.RENDERER, '[FileList] 一级聚类分组 IPC 调用失败:', err)
                  return null
                })
              )
            )
            const normalize = normalizeForCacheRef.current
            for (const res of results) {
              if (res?.success && Array.isArray(res.directories)) {
                const subMap = flattenSmartClusterDirectoriesToMap(res.directories, normalize)
                for (const [k, v] of subMap.entries()) {
                  if (!merged.has(k)) {
                    merged.set(k, v)
                  }
                }
              } else {
                allSucceeded = false
              }
            }
            if (allSucceeded) {
              setCachedClusterMap(requestKey, merged)
            }
            return merged
          })().finally(() => {
            inFlightClusterRequests.delete(requestKey)
          })
          inFlightClusterRequests.set(requestKey, pending)
        }

        const merged = await pending
        if (cancelled) return
        setState({ key: requestKey, map: merged, loading: false })
      } catch (error) {
        if (cancelled) return
        logger.warn(LogCategory.RENDERER, '[FileList] 一级聚类分组异常:', error)
        setState({ key: requestKey, map: EMPTY_CLUSTER_MAP, loading: false })
      }
    }

    const delay = Math.max(0, debounceMs)
    const timer = setTimeout(() => {
      void run()
    }, delay)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [isEnabled, requestKey, debounceMs])

  if (!isEnabled) {
    return { smartClusterMap: EMPTY_CLUSTER_MAP, smartClusterLoading: false }
  }

  return {
    smartClusterMap: state.key === requestKey ? state.map : EMPTY_CLUSTER_MAP,
    smartClusterLoading: state.key === requestKey ? state.loading : Boolean(requestKey)
  }
}
