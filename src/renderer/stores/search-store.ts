import { create } from 'zustand'
import type { WeMMSearchStatus } from '../components/file-explorer/FileList/types'

export interface WeMMSearchStatusState {
  /** 已确认状态的世代号 */
  requestEpoch: number
  /** 进行中的新世代号（Phase 1 保留旧展示态期间用于拒绝更旧乱序帧） */
  pendingEpoch?: number
  status: WeMMSearchStatus | null
  stale?: boolean
}

/**
 * 搜索历史项
 */
export interface SearchHistoryItem {
  id: string
  keyword: string
  timestamp: Date
  type: 'global' | 'real-directory' | 'virtual-directory' | 'analyzed-directory'
}

/**
 * 搜索状态接口
 */
interface SearchState {
  // 全局全域搜索
  globalSearchKeyword: string
  setGlobalSearchKeyword: (keyword: string) => void
  searchTokens: string[]
  setSearchTokens: (tokens: string[]) => void
  clearGlobalSearch: () => void

  // 浮层显示状态
  isSearchOverlayOpen: boolean
  setIsSearchOverlayOpen: (open: boolean) => void

  // WeMM 搜索期双路/占卡降级会话状态（四态世代机，供 FooterNoticeBanner 消费）
  wemmSearchStatusState: WeMMSearchStatusState | null
  wemmDegradedBannerDismissed: boolean
  setWemmSearchStatus: (
    requestEpoch: number,
    status: WeMMSearchStatus | null | undefined,
    isTerminal?: boolean
  ) => void
  dismissWemmDegradedBanner: () => void
  resetWemmSearchStatus: () => void

  // 真实目录搜索
  realDirectoryKeyword: string
  setRealDirectoryKeyword: (keyword: string) => void

  // 虚拟目录搜索
  analyzedDirectoryKeyword: string
  setAnalyzedDirectoryKeyword: (keyword: string) => void

  // 整理后虚拟目录搜索
  virtualDirectoryKeyword: string
  setVirtualDirectoryKeyword: (keyword: string) => void

  // 搜索历史记录
  searchHistory: SearchHistoryItem[]
  addSearchHistory: (
    keyword: string,
    type: 'global' | 'real-directory' | 'virtual-directory' | 'analyzed-directory'
  ) => void
  clearSearchHistory: () => void
  removeSearchHistoryItem: (id: string) => void
  removeSearchHistoryByKeyword: (keyword: string) => void
  getSearchSuggestions: (
    type: 'global' | 'real-directory' | 'virtual-directory' | 'analyzed-directory',
    currentKeyword: string
  ) => string[]

  // 清除搜索
  clearRealDirectorySearch: () => void
  clearVirtualDirectorySearch: () => void
}

/**
 * 搜索状态管理store
 */
export const useSearchStore = create<SearchState>((set, get) => ({
  // 初始状态
  globalSearchKeyword: '',
  searchTokens: [],
  isSearchOverlayOpen: false,
  wemmSearchStatusState: null,
  wemmDegradedBannerDismissed: false,
  realDirectoryKeyword: '',
  analyzedDirectoryKeyword: '',
  virtualDirectoryKeyword: '',
  searchHistory: loadSearchHistory(),

  // 设置全局全域搜索关键词
  setGlobalSearchKeyword: (keyword: string) => {
    set({
      globalSearchKeyword: keyword,
      isSearchOverlayOpen: Boolean(keyword.trim())
    })
  },

  // 设置分词
  setSearchTokens: (tokens: string[]) => {
    set({ searchTokens: tokens })
  },

  // 清除全局搜索
  // 顶部搜索框是唯一入口，它同时驱动「全域浮层关键词」与「当前页面本地搜索关键词」
  // （真实目录 / 已分析 / 虚拟目录，见 DirectoryHeader 的 setGlobalSearchKeyword + onSearch 双写）。
  // 因此退出搜索必须把这几路关键词一并复位：否则浮层虽关闭，底层页面仍会滞留在
  // search-list 视图并继续显示上一轮搜索结果，而非该目录的正常文件列表。
  clearGlobalSearch: () => {
    set({
      globalSearchKeyword: '',
      searchTokens: [],
      isSearchOverlayOpen: false,
      wemmSearchStatusState: null,
      wemmDegradedBannerDismissed: false,
      realDirectoryKeyword: '',
      analyzedDirectoryKeyword: '',
      virtualDirectoryKeyword: ''
    })
  },

  setWemmSearchStatus: (
    requestEpoch: number,
    status: WeMMSearchStatus | null | undefined,
    isTerminal = false
  ) => {
    const stored = get().wemmSearchStatusState
    const highWaterEpoch = stored
      ? Math.max(stored.requestEpoch, stored.pendingEpoch ?? stored.requestEpoch)
      : -1

    // 乱序旧世代帧一律丢弃（含晚到终帧）
    if (stored && requestEpoch < highWaterEpoch) {
      return
    }

    // 显式携带有效状态（含恢复态 [4, 5] 或 null 显式清空）
    if (status !== undefined) {
      if (status === null) {
        set({
          wemmSearchStatusState: null,
          wemmDegradedBannerDismissed: false
        })
        return
      }
      const recovered = status.activeRoutes.includes(5) && !status.degradationReason
      set({
        wemmSearchStatusState: {
          requestEpoch,
          status,
          stale: false
        },
        ...(recovered ? { wemmDegradedBannerDismissed: false } : {})
      })
      return
    }

    // status === undefined：区分新世代 Phase 1、同世代中间帧与终帧/取消清理
    if (isTerminal) {
      set({
        wemmSearchStatusState: null,
        wemmDegradedBannerDismissed: false
      })
      return
    }

    if (stored && requestEpoch > highWaterEpoch) {
      // Phase 1 新世代到来但尚无新状态：保留旧展示态（含旧 requestEpoch），标记 stale 并推进 pendingEpoch 守卫
      set({
        wemmSearchStatusState: {
          requestEpoch: stored.requestEpoch,
          pendingEpoch: requestEpoch,
          status: stored.status,
          stale: true
        }
      })
    }
  },

  dismissWemmDegradedBanner: () => {
    set({ wemmDegradedBannerDismissed: true })
  },

  resetWemmSearchStatus: () => {
    set({
      wemmSearchStatusState: null,
      wemmDegradedBannerDismissed: false
    })
  },

  // 设置浮层显隐
  setIsSearchOverlayOpen: (open: boolean) => {
    set({ isSearchOverlayOpen: open })
  },

  // 设置真实目录搜索关键词（不自动添加历史记录，由SearchBar组件控制）
  setRealDirectoryKeyword: (keyword: string) => {
    set({ realDirectoryKeyword: keyword })
  },

  // 设置虚拟目录搜索关键词（不自动添加历史记录，由SearchBar组件控制）
  setAnalyzedDirectoryKeyword: (keyword: string) => {
    set({ analyzedDirectoryKeyword: keyword, virtualDirectoryKeyword: keyword })
  },

  // 设置整理后虚拟目录搜索关键词（只更新 virtualDirectoryKeyword）
  setVirtualDirectoryKeyword: (keyword: string) => {
    set({ virtualDirectoryKeyword: keyword })
  },

  // 添加搜索历史
  addSearchHistory: (
    keyword: string,
    type: 'global' | 'real-directory' | 'virtual-directory' | 'analyzed-directory'
  ) => {
    const trimmedKeyword = keyword.trim()
    if (!trimmedKeyword) return

    const state = get()

    // 检查是否已存在相同的搜索记录
    const existingIndex = state.searchHistory.findIndex(
      item => item.keyword === trimmedKeyword && item.type === type
    )

    let newHistory: SearchHistoryItem[]

    if (existingIndex !== -1) {
      // 如果存在，更新时间戳并移到最前面
      const existingItem = state.searchHistory[existingIndex]
      newHistory = [
        { ...existingItem, timestamp: new Date() },
        ...state.searchHistory.filter((_, index) => index !== existingIndex)
      ]
    } else {
      // 如果不存在，添加新记录
      newHistory = [
        {
          id: `${Date.now()}-${Math.random()}`,
          keyword: trimmedKeyword,
          timestamp: new Date(),
          type
        },
        ...state.searchHistory
      ]
    }

    // 限制历史记录数量为50条
    if (newHistory.length > 50) {
      newHistory = newHistory.slice(0, 50)
    }

    set({ searchHistory: newHistory })
    saveSearchHistory(newHistory)
  },

  // 清除所有搜索历史
  clearSearchHistory: () => {
    set({ searchHistory: [] })
    saveSearchHistory([])
  },

  // 移除单条搜索历史
  removeSearchHistoryItem: (id: string) => {
    const state = get()
    const newHistory = state.searchHistory.filter(item => item.id !== id)
    set({ searchHistory: newHistory })
    saveSearchHistory(newHistory)
  },

  // 按关键词移除搜索历史（全域去重删除）
  removeSearchHistoryByKeyword: (keyword: string) => {
    const state = get()
    const target = keyword.trim()
    const newHistory = state.searchHistory.filter(item => item.keyword.trim() !== target)
    set({ searchHistory: newHistory })
    saveSearchHistory(newHistory)
  },

  // 获取搜索建议
  getSearchSuggestions: (
    type: 'global' | 'real-directory' | 'virtual-directory' | 'analyzed-directory',
    currentKeyword: string
  ) => {
    const state = get()
    const trimmedKeyword = currentKeyword.trim().toLowerCase()

    // global 模式下聚合全量历史并按 keyword 去重，兼容旧页面历史记录
    const sourceList =
      type === 'global'
        ? state.searchHistory
        : state.searchHistory.filter(item => item.type === type)

    const seen = new Set<string>()
    const dedupedKeywords: string[] = []
    for (const item of sourceList) {
      const kw = item.keyword.trim()
      if (!kw || seen.has(kw)) continue
      seen.add(kw)
      dedupedKeywords.push(kw)
    }

    const maxCount = type === 'global' ? 8 : 5
    if (!trimmedKeyword) {
      // 如果没有输入，返回最近的历史记录
      return dedupedKeywords.slice(0, maxCount)
    }

    // 根据关键词模糊过滤并返回匹配的历史记录
    return dedupedKeywords
      .filter(kw => kw.toLowerCase().includes(trimmedKeyword))
      .slice(0, maxCount)
  },

  // 清除真实目录搜索
  clearRealDirectorySearch: () => {
    set({ realDirectoryKeyword: '' })
  },

  // 清除虚拟目录搜索
  clearVirtualDirectorySearch: () => {
    set({ analyzedDirectoryKeyword: '' })
  }
}))

/**
 * 从localStorage加载搜索历史
 */
function loadSearchHistory(): SearchHistoryItem[] {
  try {
    const stored = localStorage.getItem('search-history')
    if (stored) {
      const parsed = JSON.parse(stored)
      // 转换时间戳字符串为Date对象
      return parsed.map((item: any) => ({
        ...item,
        timestamp: new Date(item.timestamp)
      }))
    }
  } catch (error) {
    console.error('加载搜索历史失败:', error)
  }
  return []
}

/**
 * 保存搜索历史到localStorage
 */
function saveSearchHistory(history: SearchHistoryItem[]): void {
  try {
    localStorage.setItem('search-history', JSON.stringify(history))
  } catch (error) {
    console.error('保存搜索历史失败:', error)
  }
}
