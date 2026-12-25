import { useState, useCallback, useEffect, useRef } from 'react'
import { FileCategory, getFileCategory } from '@firefly/shared'
import { PreviewRouter } from '../../../lib/preview-router'
import {
  getPreviewRouteType,
  resolvePreviewExtension,
  SELF_MANAGED_SOURCE_TOGGLE_EXTENSIONS,
  TEXT_SOURCE_RICH_PREVIEW_EXTENSIONS
} from '../../../lib/preview-utils'

interface UsePreviewContentProps {
  filePath: string
  fileName: string
  extension: string
  /** 是否处于活跃展示态（用于挂起 KeepAlive 隐藏面板或关闭态 Overlay 的文本预读 I/O），默认 true */
  enabled?: boolean
}

interface UsePreviewContentReturn {
  showRawText: boolean
  setShowRawText: (show: boolean) => void
  rawTextContent: string | null
  isTextLoading: boolean
  isTextCapable: boolean
  showSwitch: boolean
  needsFallbackRawText: boolean
  category: FileCategory
}

export interface PreviewContentCapabilities {
  resolvedExt: string
  category: FileCategory
  routeType: ReturnType<typeof getPreviewRouteType>
  isTextCapable: boolean
  showSwitch: boolean
  needsFallbackRawText: boolean
  /** 是否应在预览/原文双态均自动加载原文（为工具栏常驻 TTS 朗读与快速切换原文提供文本源） */
  shouldAutoLoadRawText: boolean
}

/**
 * 纯函数计算预览内容能力矩阵（扩展名、分类、路由、原文能力、外层切换开关、兜底原文自动加载）
 */
export function resolvePreviewContentCapabilities(params: {
  filePath: string
  fileName: string
  extension: string
  isTextFile?: boolean | null
}): PreviewContentCapabilities {
  const { filePath, fileName, extension, isTextFile = null } = params
  const resolvedExt = resolvePreviewExtension({ filePath, extension, fileName })
  const category = resolvedExt ? getFileCategory('file.' + resolvedExt) : getFileCategory(fileName)
  const routeType = getPreviewRouteType(resolvedExt)
  const topCandidateKind = resolvedExt
    ? PreviewRouter.getInstance().peekTopCandidate(resolvedExt)?.kind
    : undefined

  // 注意：不纳入 FileCategory.EBOOK（epub/umd/mobi/azw3 等均为二进制容器，不可直接按纯文本解码）
  const isTextCapable =
    category === FileCategory.TEXT ||
    category === FileCategory.CODE ||
    TEXT_SOURCE_RICH_PREVIEW_EXTENSIONS.has(resolvedExt) ||
    (category === FileCategory.UNKNOWN && isTextFile === true)

  // 仅当预览态具备富渲染（Flyfish、第三方 external_iframe 插件、或原生 SVG 图像）
  // 且非渲染器内置切换格式（如 html/htm）时才展示外层「原文 | 预览」开关
  const hasRichVisualPreview =
    routeType === 'flyfish' ||
    topCandidateKind === 'external_iframe' ||
    (routeType === 'native' && resolvedExt === 'svg')

  const showSwitch =
    isTextCapable && hasRichVisualPreview && !SELF_MANAGED_SOURCE_TOGGLE_EXTENSIONS.has(resolvedExt)

  // 无专用/Flyfish/外部插件渲染器而落入纯文本兜底分支时，默认挂载即自动加载原文，避免预览态空白报错；与富预览严格互斥
  const needsFallbackRawText = isTextCapable && routeType === 'unsupported' && !hasRichVisualPreview

  // 只要属于纯文本能力范围（isTextCapable），无论当前处于预览态还是原文态均自动加载文本，供工具栏常驻 TTS 朗读使用
  const shouldAutoLoadRawText = isTextCapable

  return {
    resolvedExt,
    category,
    routeType,
    isTextCapable,
    showSwitch,
    needsFallbackRawText,
    shouldAutoLoadRawText
  }
}

interface RawTextFileState {
  filePath: string
  showRawText: boolean
  content: string | null
  isLoading: boolean
  hasAttempted: boolean
  isTextFile: boolean | null
}

const MAX_PREVIEW_RAW_TEXT_CHARS = 100_000

const createInitialFileState = (filePath: string): RawTextFileState => ({
  filePath,
  showRawText: false,
  content: null,
  isLoading: false,
  hasAttempted: false,
  isTextFile: null
})

/**
 * 预览内容逻辑 hook
 * 用于分栏模式、全屏模式、新窗口模式共享预览内容逻辑
 */
export function usePreviewContent({
  filePath,
  fileName,
  extension,
  enabled = true
}: UsePreviewContentProps): UsePreviewContentReturn {
  // 按 filePath 绑定状态快照：切换文件首帧即自动归零，彻底消除跨文件旧文本闪烁、isTextLoading 死锁与同 commit 陈旧闭包竞态
  const [fileState, setFileState] = useState<RawTextFileState>(() =>
    createInitialFileState(filePath)
  )
  const requestIdRef = useRef(0)

  const isCurrentFile = fileState.filePath === filePath
  const rawShowRawText = isCurrentFile ? fileState.showRawText : false
  const rawTextContent = isCurrentFile ? fileState.content : null
  const isTextLoading = isCurrentFile ? fileState.isLoading : false
  const hasAttempted = isCurrentFile ? fileState.hasAttempted : false
  const isTextFile = isCurrentFile ? fileState.isTextFile : null

  const { category, isTextCapable, showSwitch, needsFallbackRawText, shouldAutoLoadRawText } =
    resolvePreviewContentCapabilities({
      filePath,
      fileName,
      extension,
      isTextFile
    })

  // 当格式隐藏外层切换开关（如 html/htm）时，强制隔离外层 showRawText，防止原文态死锁
  const showRawText = showSwitch && rawShowRawText

  const setShowRawText = useCallback(
    (show: boolean) => {
      setFileState(prev => {
        const base = prev.filePath === filePath ? prev : createInitialFileState(filePath)
        // 用户主动切到「原文」且此前加载失败（content 为 null）时重置 hasAttempted，允许重试读盘
        return {
          ...base,
          showRawText: show,
          hasAttempted: show && base.content === null ? false : base.hasAttempted
        }
      })
    },
    [filePath]
  )

  useEffect(() => {
    requestIdRef.current += 1
    setFileState(createInitialFileState(filePath))
    return () => {
      requestIdRef.current += 1
    }
  }, [filePath])

  // 当宿主面板切为非活跃态（如 KeepAlive 隐藏或 Overlay 关闭）时，中止在途预读并复位未完成状态，避免切回活跃态后卡死或漏重发
  useEffect(() => {
    if (enabled) return
    requestIdRef.current += 1
    setFileState(prev => {
      if (!prev.isLoading) return prev
      return { ...prev, isLoading: false, hasAttempted: false }
    })
  }, [enabled])

  useEffect(() => {
    if (!enabled || !filePath || category !== FileCategory.UNKNOWN) {
      return
    }
    let cancelled = false
    window.electronAPI
      ?.getFileAnalysisResult?.(filePath)
      ?.then(result => {
        if (cancelled) return
        setFileState(prev => {
          const base = prev.filePath === filePath ? prev : createInitialFileState(filePath)
          return { ...base, isTextFile: result?.category?.is_text ?? false }
        })
      })
      ?.catch(() => {
        if (cancelled) return
        setFileState(prev => {
          const base = prev.filePath === filePath ? prev : createInitialFileState(filePath)
          return { ...base, isTextFile: false }
        })
      })
    return () => {
      cancelled = true
    }
  }, [enabled, filePath, category])

  const loadRawText = useCallback(async () => {
    if (!filePath) return
    const reqId = ++requestIdRef.current
    setFileState(prev => {
      const base = prev.filePath === filePath ? prev : createInitialFileState(filePath)
      return { ...base, isLoading: true, hasAttempted: true }
    })
    try {
      let targetPath = filePath
      if (window.electronAPI?.utils?.preprocessTextFile) {
        try {
          targetPath = await window.electronAPI.utils.preprocessTextFile(filePath)
        } catch {
          // 预处理失败，使用原路径
        }
      }
      let decodedText: string | null = null
      const readTextLimit = window.electronAPI?.preview?.readTextLimit
      if (typeof readTextLimit === 'function') {
        const readResult = (await readTextLimit(targetPath, MAX_PREVIEW_RAW_TEXT_CHARS)) as {
          success?: boolean
          text?: string
          content?: string
          error?: string
        } | null
        const resolvedText =
          typeof readResult?.text === 'string'
            ? readResult.text
            : typeof readResult?.content === 'string'
              ? readResult.content
              : null
        if (!readResult?.success || resolvedText === null) {
          throw new Error(readResult?.error || 'readTextLimit failed')
        }
        decodedText = resolvedText
      } else {
        const base64Data = await window.electronAPI.utils.readFileBase64(targetPath)
        const base64Content = base64Data?.includes(',') ? base64Data.split(',')[1] : base64Data
        if (!base64Content) {
          decodedText = ''
        } else {
          const decoded = atob(base64Content)
          const decoder = new TextDecoder('utf-8')
          const bytes = new Uint8Array(decoded.length)
          for (let i = 0; i < decoded.length; i++) {
            bytes[i] = decoded.charCodeAt(i)
          }
          decodedText = decoder.decode(bytes).slice(0, MAX_PREVIEW_RAW_TEXT_CHARS)
        }
      }
      if (requestIdRef.current !== reqId) return
      setFileState(prev => {
        const base = prev.filePath === filePath ? prev : createInitialFileState(filePath)
        return { ...base, content: decodedText, isLoading: false, hasAttempted: true }
      })
    } catch {
      if (requestIdRef.current !== reqId) return
      setFileState(prev => {
        const base = prev.filePath === filePath ? prev : createInitialFileState(filePath)
        return { ...base, content: null, isLoading: false, hasAttempted: true }
      })
    }
  }, [filePath])

  useEffect(() => {
    if (
      enabled &&
      Boolean(filePath) &&
      shouldAutoLoadRawText &&
      rawTextContent === null &&
      !isTextLoading &&
      !hasAttempted
    ) {
      void loadRawText()
    }
  }, [
    enabled,
    filePath,
    shouldAutoLoadRawText,
    rawTextContent,
    isTextLoading,
    hasAttempted,
    loadRawText
  ])

  return {
    showRawText,
    setShowRawText,
    rawTextContent,
    isTextLoading,
    isTextCapable,
    showSwitch,
    needsFallbackRawText,
    category
  }
}
