import { useState, useMemo, useEffect, useCallback, useRef } from 'react'
import { DimensionGroup } from '@firefly/types'
import { useAnalyzedDirectoryStore } from '@/renderer/stores/analyzed-directory-store'

// 模块级全量预设维度 SWR 缓存（按工作区 + 语言隔离）：
// 首屏命中缓存 0ms 直出并后台静默校验（SWR），避免离开再进入时白屏/双次重算，
// 同时在组件卸载期间监听全局标签/文件变更事件主动失效，杜绝数据陈旧。
const fullPresetGroupsCache = new Map<string, { groups: DimensionGroup[]; hash: number }>()

function computePresetGroupsHash(groups: DimensionGroup[]): number {
  let hash = 2166136261
  const mix = (str: string) => {
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i)
      hash = Math.imul(hash, 16777619)
    }
  }
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]
    mix(`${g.id}|${g.code || ''}|${g.name}|`)
    const tags = g.tags || []
    for (let j = 0; j < tags.length; j++) {
      const t = tags[j]
      mix(`${t.tagValue}:${t.fileCount ?? 0},`)
    }
  }
  return hash >>> 0
}

function getPresetGroupsCacheKey(wsDir: any, lang?: string): string | null {
  const workspaceId = wsDir?.workspace_id ?? wsDir?.id
  const workspacePath = wsDir?.path
  if (workspaceId === undefined && !workspacePath) return null
  return `${workspaceId ?? workspacePath}::${lang || 'zh-CN'}`
}

export function clearBatchTagPresetCache(): void {
  fullPresetGroupsCache.clear()
}

// 模块级常驻失效监听：即使 BatchTagView 已卸载，后台 AI 分析或其它页面增删改标签后也能立即清理陈旧缓存
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const invalidatePresetCache = () => {
    fullPresetGroupsCache.clear()
  }
  window.addEventListener('tags-updated', invalidatePresetCache)
  window.addEventListener('tags:updated', invalidatePresetCache)
  window.addEventListener('files-updated', invalidatePresetCache)
  // 开发期 Vite HMR 重载模块时清理旧监听，防止监听器累积
  if ((import.meta as any).hot) {
    ;(import.meta as any).hot.dispose(() => {
      window.removeEventListener('tags-updated', invalidatePresetCache)
      window.removeEventListener('tags:updated', invalidatePresetCache)
      window.removeEventListener('files-updated', invalidatePresetCache)
    })
  }
}

/**
 * 批量标签工作台全量预设维度 SWR 加载 Hook：
 * - 首屏命中工作区+语言级缓存时 0ms 直出；
 * - 后台静默校验，仅当内容指纹变化时更新状态；
 * - 通过请求代际序号 loadSeqRef 防止快速切换工作区/语言时慢响应反盖新状态。
 */
export function usePresetDimensions(activeLanguage?: string) {
  const currentWorkspaceDirectory = useAnalyzedDirectoryStore(
    (s: any) => s.currentWorkspaceDirectory
  )

  const presetCacheKey = useMemo(
    () => getPresetGroupsCacheKey(currentWorkspaceDirectory, activeLanguage),
    [currentWorkspaceDirectory, activeLanguage]
  )

  const initialCachedPresets = presetCacheKey
    ? fullPresetGroupsCache.get(presetCacheKey)?.groups
    : undefined

  const [fullPresetGroups, setFullPresetGroups] = useState<DimensionGroup[]>(
    () => initialCachedPresets ?? []
  )
  const [isLoadingPresets, setIsLoadingPresets] = useState<boolean>(
    () => !initialCachedPresets || initialCachedPresets.length === 0
  )

  // 请求代际序号与挂载标记：防止快速切换工作区/语言时旧慢响应反盖新状态
  const loadSeqRef = useRef(0)
  const isMountedRef = useRef(true)
  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      loadSeqRef.current++
    }
  }, [])

  // 工作区或语言切换时立即同步切换缓存视图；未命中缓存时清空旧工作区/语言视图防止串扰残留
  useEffect(() => {
    const cached = presetCacheKey ? fullPresetGroupsCache.get(presetCacheKey) : undefined
    if (cached && cached.groups.length > 0) {
      setFullPresetGroups(cached.groups)
      setIsLoadingPresets(false)
    } else {
      setFullPresetGroups([])
      setIsLoadingPresets(true)
    }
  }, [presetCacheKey])

  // 拉取全量预设维度与标签数据（SWR：命中缓存时仍后台静默校验，仅数据确有变动时触发更新）
  const loadFullDimensions = useCallback(
    async (forceRefresh = false) => {
      const seq = ++loadSeqRef.current
      try {
        const wsDir = currentWorkspaceDirectory
        const cacheKey = presetCacheKey
        const cachedEntry = cacheKey ? fullPresetGroupsCache.get(cacheKey) : undefined
        const workspacePath = wsDir?.path
        const workspaceId = (wsDir as any)?.workspace_id ?? (wsDir as any)?.id
        const res = await window.electronAPI?.analyzedDirectory?.getDimensionGroups({
          ...(workspacePath ? { workspaceDirectoryPath: workspacePath } : {}),
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          includeAllPresetTags: true,
          excludeExtensionDimension: true
        })
        if (res?.groups && res.groups.length > 0) {
          const nextHash = computePresetGroupsHash(res.groups)
          if (cacheKey) {
            fullPresetGroupsCache.set(cacheKey, { groups: res.groups, hash: nextHash })
          }
          // 竞态保护：若期间已切换工作区/语言或卸载，仅回填其对应缓存，严禁污染当前视图状态
          if (!isMountedRef.current || seq !== loadSeqRef.current) {
            return
          }
          // 静默校验若内容指纹与当前缓存一致，跳过 setState 避免无效重渲染
          if (forceRefresh || !cachedEntry || cachedEntry.hash !== nextHash) {
            setFullPresetGroups(res.groups)
          }
        }
      } catch (err) {
        console.warn('[BatchTagView] 加载全量预设维度失败，使用传入的维度数据:', err)
      } finally {
        if (isMountedRef.current && seq === loadSeqRef.current) {
          setIsLoadingPresets(false)
        }
      }
    },
    [currentWorkspaceDirectory, presetCacheKey]
  )

  // 挂载或工作区/语言切换时拉取全量预设维度与标签数据（SWR 静默校验）
  useEffect(() => {
    loadFullDimensions(false)
  }, [loadFullDimensions])

  // 监听全局标签更新广播（如删除标签或保存变更后自动同步）；
  // 防抖合并同时派发的 'tags-updated' 与 'tags:updated' 双事件，避免重复拉取全量维度树
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const handleTagsChanged = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        loadFullDimensions(true)
      }, 150)
    }
    window.addEventListener('tags-updated', handleTagsChanged)
    window.addEventListener('tags:updated', handleTagsChanged)
    return () => {
      if (timer) clearTimeout(timer)
      window.removeEventListener('tags-updated', handleTagsChanged)
      window.removeEventListener('tags:updated', handleTagsChanged)
    }
  }, [loadFullDimensions])

  return {
    fullPresetGroups,
    isLoadingPresets,
    loadFullDimensions
  }
}
