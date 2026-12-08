import { useState, useCallback, useEffect, useRef, useMemo } from 'react'
import { SplitPaneSection } from './types'

const STORAGE_PREFIX = 'split-pane:'

function getActualStorageKey(key: string, rawKey?: boolean): string {
  if (!key) return ''
  if (rawKey || key.startsWith(STORAGE_PREFIX) || key.startsWith('hub_split_v1_')) {
    return key
  }
  return STORAGE_PREFIX + key
}

function loadFromStorage(storageKey: string, rawKey?: boolean): Record<string, number> {
  try {
    const actualKey = getActualStorageKey(storageKey, rawKey)
    const raw = actualKey ? localStorage.getItem(actualKey) : null
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

function saveToStorage(storageKey: string, sizes: Record<string, number>, rawKey?: boolean) {
  try {
    const actualKey = getActualStorageKey(storageKey, rawKey)
    if (actualKey) {
      localStorage.setItem(actualKey, JSON.stringify(sizes))
    }
  } catch {
    // localStorage full or unavailable — silently ignore
  }
}

function clearStorage(storageKey: string, rawKey?: boolean) {
  try {
    const actualKey = getActualStorageKey(storageKey, rawKey)
    if (actualKey) {
      localStorage.removeItem(actualKey)
    }
  } catch {
    // silently ignore
  }
}

export function useSplitPaneSizes(
  storageKey: string,
  sections: SplitPaneSection[],
  options?: { rawKey?: boolean }
) {
  const rawKey = options?.rawKey ?? false
  // 缓存 section IDs 的字符串表示
  const sectionIdsStr = useMemo(() => sections.map(s => s.id).join(','), [sections])

  // 将存储键与当前的布局模式绑定，防止不同布局尺寸相互污染；若开启 rawKey 则直接使用 storageKey
  const compositeStorageKey = useMemo(() => {
    if (!storageKey) return ''
    return rawKey ? storageKey : `${storageKey}:${sectionIdsStr}`
  }, [storageKey, sectionIdsStr, rawKey])

  const computeNormalizedSizes = useCallback(
    (stored: Record<string, number>) => {
      const isAllFlex = sections.length > 0 && sections.every(s => s.type === 'flex')
      let totalStoredFlex = 0
      if (isAllFlex) {
        for (const sec of sections) {
          if (stored[sec.id] !== undefined) {
            totalStoredFlex += stored[sec.id]
          }
        }
      }
      const shouldNormalize = isAllFlex && totalStoredFlex > 20
      const defaultTotal = sections.reduce((sum, s) => sum + s.defaultSize, 0)
      const scale = shouldNormalize && totalStoredFlex > 0 ? defaultTotal / totalStoredFlex : 1

      return sections.reduce<Record<string, number>>((acc, sec) => {
        const rawVal = stored[sec.id] ?? sec.defaultSize
        acc[sec.id] = shouldNormalize ? Math.round(rawVal * scale * 10000) / 10000 : rawVal
        return acc
      }, {})
    },
    [sections]
  )

  // 加载初始大小 (React 只在首次挂载时执行此初始化函数)
  const getInitialSizes = () => {
    const stored = compositeStorageKey ? loadFromStorage(compositeStorageKey, rawKey) : {}
    return computeNormalizedSizes(stored)
  }

  const [sizes, setSizes] = useState<Record<string, number>>(getInitialSizes)
  // sizesRef 始终保存最新尺寸（含拖拽期尚未 commit 到 React state 的实时尺寸）。
  // 严禁在 render 期间执行 `sizesRef.current = sizes`，否则拖拽过程中若父组件触发重渲染，
  // 会把未提交的拖拽增量覆写回拖拽前的旧 state，导致面板瞬间弹回原宽度。
  const sizesRef = useRef<Record<string, number>>(sizes)

  // 跟踪上一次的 compositeStorageKey
  const prevCompositeKeyRef = useRef<string>(compositeStorageKey)

  // 当 compositeStorageKey 发生变化（包括布局栏目增减）时，
  // 尝试从新 Key 对应的存储中恢复，如无存储则使用默认值，避免溢出与拖拽失效
  useEffect(() => {
    if (compositeStorageKey !== prevCompositeKeyRef.current) {
      const stored = compositeStorageKey ? loadFromStorage(compositeStorageKey, rawKey) : {}
      const targetSizes = computeNormalizedSizes(stored)
      setSizes(targetSizes)
      sizesRef.current = targetSizes
      prevCompositeKeyRef.current = compositeStorageKey
    }
  }, [compositeStorageKey, computeNormalizedSizes, rawKey])

  const getSize = useCallback(
    (id: string) => sizes[id] ?? sections.find(s => s.id === id)?.defaultSize ?? 0,
    [sizes, sections]
  )

  const setSize = useCallback(
    (id: string, value: number | ((prev: number) => number), options?: { persist?: boolean }) => {
      const shouldPersist = options?.persist ?? true
      const prev = sizesRef.current
      const current = prev[id] ?? 0
      const nextVal = typeof value === 'function' ? value(current) : value
      const next = { ...prev, [id]: Math.round(nextVal * 10000) / 10000 }
      // 同步更新 sizesRef，避免 React 18 批处理延迟执行 updater 导致 flushStorage 读到旧值
      sizesRef.current = next
      setSizes(next)
      if (shouldPersist && compositeStorageKey) {
        saveToStorage(compositeStorageKey, next, rawKey)
      }
    },
    [compositeStorageKey, rawKey]
  )

  const batchSetSizes = useCallback(
    (
      updater: (prev: Record<string, number>) => Record<string, number>,
      options?: { persist?: boolean }
    ) => {
      const shouldPersist = options?.persist ?? true
      const next = updater(sizesRef.current)
      // 同步更新 sizesRef，确保紧随其后的 flushStorage 能读到最后一帧增量
      sizesRef.current = next
      setSizes(next)
      if (shouldPersist && compositeStorageKey) {
        saveToStorage(compositeStorageKey, next, rawKey)
      }
    },
    [compositeStorageKey, rawKey]
  )

  /** 拖拽过程中仅同步更新 sizesRef（不触发 React 重渲染与写盘） */
  const updateSizeDirect = useCallback((id: string, updater: (prev: number) => number): number => {
    const prev = sizesRef.current
    const current = prev[id] ?? 0
    const nextVal = Math.round(updater(current) * 10000) / 10000
    if (nextVal !== current) {
      sizesRef.current = { ...prev, [id]: nextVal }
    }
    return nextVal
  }, [])

  const batchUpdateSizesDirect = useCallback(
    (updater: (prev: Record<string, number>) => Record<string, number>): Record<string, number> => {
      const next = updater(sizesRef.current)
      sizesRef.current = next
      return next
    },
    []
  )

  const flushStorage = useCallback(() => {
    if (compositeStorageKey) {
      saveToStorage(compositeStorageKey, sizesRef.current, rawKey)
    }
  }, [compositeStorageKey, rawKey])

  /** 拖拽结束时将 sizesRef 一次性提交到 React 状态并写盘 */
  const commitSizesRef = useCallback(() => {
    setSizes({ ...sizesRef.current })
    if (compositeStorageKey) {
      saveToStorage(compositeStorageKey, sizesRef.current, rawKey)
    }
  }, [compositeStorageKey, rawKey])

  return {
    sizes,
    sizesRef,
    getSize,
    setSize,
    batchSetSizes,
    updateSizeDirect,
    batchUpdateSizesDirect,
    flushStorage,
    commitSizesRef
  }
}
