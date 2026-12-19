import { create } from 'zustand'
import type { FileItem } from '@firefly/types'
import { PAGE_IDS, type PageId } from '../constants/page-ids'
import { getPreviewRouteType, resolvePreviewExtension } from '../lib/preview-utils'
import { usePreviewOverlayStore } from './preview-overlay-store'
import { usePluginCenterStore } from './plugin-center-store'
import { useSearchStore } from './search-store'
import { ensurePreviewPanelOpen } from '../components/file-explorer/FileList/hooks/useFileItemActions'

export interface ExternalInspectEntry {
  item: FileItem
  /** 所属工作区根目录（允许穿越当前工作目录） */
  workspaceDirectoryPath?: string
  /** 单调序号，保证同路径重复点击仍可触发状态刷新 */
  seq: number
}

interface ExternalInspectState {
  currentRoutePath: string | null
  entriesByPage: Record<string, ExternalInspectEntry | null>
  setCurrentRoutePath: (pathname: string) => void
  inspectFileOnPage: (pageId: PageId, item: FileItem, workspaceDirectoryPath?: string) => void
  clearInspectOnPage: (pageId: PageId) => void
  clearAllInspects: () => void
}

let nextInspectSeq = 1

export const useExternalInspectStore = create<ExternalInspectState>(set => ({
  currentRoutePath: null,
  entriesByPage: {},

  setCurrentRoutePath: pathname => {
    set(state => (state.currentRoutePath === pathname ? state : { currentRoutePath: pathname }))
  },

  inspectFileOnPage: (pageId, item, workspaceDirectoryPath) => {
    const seq = nextInspectSeq++
    set(state => ({
      entriesByPage: {
        ...state.entriesByPage,
        [pageId]: { item, workspaceDirectoryPath, seq }
      }
    }))
  },

  clearInspectOnPage: pageId => {
    set(state => {
      if (!state.entriesByPage[pageId]) return state
      const next = { ...state.entriesByPage }
      delete next[pageId]
      return { entriesByPage: next }
    })
  },

  clearAllInspects: () => {
    set({ entriesByPage: {} })
  }
}))

/**
 * 解析当前窗口路由路径（兼容 Electron HashRouter 与 BrowserRouter / jsdom）。
 */
export function resolveCurrentRoutePath(): string {
  if (typeof window === 'undefined') return '/'
  const hash = window.location.hash || ''
  if (hash.startsWith('#/')) {
    return hash.slice(1).split('?')[0] || '/'
  }
  return (window.location.pathname || '/').split('?')[0] || '/'
}

/**
 * 判断当前所处页面是否支持文件预览与属性面板联动，返回对应的 PageId；
 * 不支持的页面（如整理页 /organize、导出页 /virtual-directory/export、插件中心覆盖层、独立队列窗口）返回 null。
 */
export function resolveInspectablePageId(options?: {
  mode?: 'split' | 'window' | 'modal'
  pathname?: string
  isPluginCenterOpen?: boolean
  isGlobalSearchOpen?: boolean
}): PageId | null {
  if (options?.mode === 'window') return null

  const pluginOpen = options?.isPluginCenterOpen ?? usePluginCenterStore.getState().isOverlayOpen
  if (pluginOpen) return null

  const searchOpen =
    options?.isGlobalSearchOpen ?? Boolean(useSearchStore.getState().globalSearchKeyword.trim())
  if (searchOpen) return PAGE_IDS.SEARCH_OVERLAY

  const rawPath =
    (
      options?.pathname ??
      useExternalInspectStore.getState().currentRoutePath ??
      resolveCurrentRoutePath()
    ).replace(/\/+$/, '') || '/'
  if (rawPath === '/' || rawPath === '/real-directory') {
    return PAGE_IDS.REAL_DIRECTORY
  }
  if (rawPath === '/analyzed-directory') {
    return PAGE_IDS.ANALYZED_DIRECTORY
  }
  if (rawPath === '/virtual-directory') {
    return PAGE_IDS.VIRTUAL_DIRECTORY
  }
  return null
}

function extractFileNameFromPath(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, '')
  const parts = normalized.split(/[\\/]/)
  return parts[parts.length - 1] || normalized
}

export interface QueueInspectFileInput {
  path: string
  name?: string | null
  smartName?: string | null
  id?: string | number
  workspaceDirectoryPath?: string
  mode?: 'split' | 'window' | 'modal'
  pathname?: string
  /** 双击等显式预览意图时展开被折叠的预览面板（单击不强弹，与 FileList 保持一致） */
  openPreviewPanel?: boolean
}

export function buildQueueInspectFileItem(
  input: Pick<QueueInspectFileInput, 'path' | 'name' | 'smartName' | 'id'>
): FileItem {
  const filePath = input.path.trim()
  const fileName = (input.name || '').trim() || extractFileNameFromPath(filePath)
  const smartName = (input.smartName || '').trim() || undefined
  const ext = resolvePreviewExtension({
    filePath,
    fileName: smartName || fileName
  })

  return {
    id: input.id !== undefined ? String(input.id) : filePath,
    name: fileName,
    smartName,
    path: filePath,
    extension: ext,
    size: 0,
    isDirectory: false,
    isFile: true
  } as unknown as FileItem
}

/**
 * 从分析队列点击文件行，联动当前支持预览与属性面板的宿主页面（可穿越当前工作目录）。
 * 返回成功联动的 PageId；若当前页面不支持或路径无效则返回 null。
 */
export function inspectFileFromQueue(input: QueueInspectFileInput): PageId | null {
  const filePath = input.path?.trim()
  if (!filePath) return null

  const targetPageId = resolveInspectablePageId({
    mode: input.mode,
    pathname: input.pathname
  })
  if (!targetPageId) return null

  const fileItem = buildQueueInspectFileItem(input)
  useExternalInspectStore
    .getState()
    .inspectFileOnPage(targetPageId, fileItem, input.workspaceDirectoryPath)

  const displayName = fileItem.smartName || fileItem.name || extractFileNameFromPath(filePath)
  const ext = resolvePreviewExtension({
    filePath,
    extension: fileItem.extension,
    fileName: displayName
  })
  const routeType = getPreviewRouteType(ext)
  const splitState = usePreviewOverlayStore.getState()
  const pageMode = splitState.pageStates[targetPageId]?.mode ?? 'split'

  if (input.openPreviewPanel) {
    if (routeType !== 'unsupported') {
      splitState.openPreview(filePath, displayName, ext, targetPageId)
      if (usePreviewOverlayStore.getState().previewMode !== 'fullscreen') {
        ensurePreviewPanelOpen(targetPageId)
      }
    } else {
      splitState.clearPreview(targetPageId)
    }
  } else if (pageMode === 'split' || pageMode === 'fullscreen') {
    if (routeType !== 'unsupported') {
      splitState.openPreview(filePath, displayName, ext, targetPageId)
    } else {
      splitState.clearPreview(targetPageId)
    }
  }

  return targetPageId
}
