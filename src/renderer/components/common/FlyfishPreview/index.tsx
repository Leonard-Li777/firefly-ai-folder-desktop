import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import FileViewer, { type FileViewerHandle } from '@file-viewer/react'
import standardPreset from '@file-viewer/preset-standard'
import { Loading } from '../Loading'
import { ErrorBoundary } from '../ErrorBoundary'
import { t } from '@app/languages'
import { MaterialIcon, cn } from '../../../lib/utils'
import { resolvePreviewExtension } from '../../../lib/preview-utils'
import type { IgesCurveParseResult } from '../../../lib/iges-curve-parser'
import type { IfcParseResult } from '../../../lib/ifc-parser'
import { useConfigStore } from '../../../stores/config-store'
import { logger, LogCategory } from '@firefly/shared'
import { markThumbnailSnapshotStatus } from '../../../lib/renderer-thumbnail-capture'
import { captureFontThumbnail, isFontThumbnailExtension } from '../../../lib/font-thumbnail-capture'
import {
  formatWebGLRenderErrorReason,
  type WebGLRenderErrorInfo
} from '../../../lib/webgl-error-utils'
import './styles.css'

// 3 类重型冷门 3D / 线框视口按需懒加载，避免打开普通图片/文档时拖入 Three.js 与解析器模块
const IgesWireframeViewport = React.lazy(() =>
  import('./IgesWireframeViewport').then(m => ({ default: m.IgesWireframeViewport }))
)
const GlbThreeViewport = React.lazy(() =>
  import('./GlbThreeViewport').then(m => ({ default: m.GlbThreeViewport }))
)
const IfcThreeViewport = React.lazy(() =>
  import('./IfcThreeViewport').then(m => ({ default: m.IfcThreeViewport }))
)

// 定义非常见/专业格式的动态按需 import 映射表（Vite 会自动代码分割为独立异步 Chunk）
const SPECIALIST_RENDERER_LOADERS: Record<string, () => Promise<any>> = {
  // CAD 工程图纸
  dwg: () => import('@file-viewer/renderer-cad').then(m => m.cadRenderer),
  dxf: () => import('@file-viewer/renderer-cad').then(m => m.cadRenderer),
  dwf: () => import('@file-viewer/renderer-cad').then(m => m.cadRenderer),
  dwfx: () => import('@file-viewer/renderer-cad').then(m => m.cadRenderer),
  xps: () => import('@file-viewer/renderer-cad').then(m => m.cadRenderer),

  // 3D 工业模型与网格
  step: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  stp: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  iges: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  igs: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  gltf: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  glb: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  obj: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  stl: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  ply: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  fbx: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  dae: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  '3ds': () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  '3mf': () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  amf: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  usd: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  usda: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  usdc: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  usdz: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  ifc: () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),
  '3dm': () => import('@file-viewer/renderer-3d').then(m => m.modelRenderer),

  // DICOM 医疗影像 (3.0 新特性)
  dcm: () => import('@file-viewer/renderer-dicom').then(m => m.dicomRenderer),
  dicom: () => import('@file-viewer/renderer-dicom').then(m => m.dicomRenderer),

  // 电子签名与存证容器 (3.0 新特性)
  p7m: () => import('@file-viewer/renderer-signature').then(m => m.signatureRenderer),
  p7s: () => import('@file-viewer/renderer-signature').then(m => m.signatureRenderer),
  asics: () => import('@file-viewer/renderer-signature').then(m => m.signatureRenderer),
  asice: () => import('@file-viewer/renderer-signature').then(m => m.signatureRenderer),
  jws: () => import('@file-viewer/renderer-signature').then(m => m.signatureRenderer),
  asc: () => import('@file-viewer/renderer-signature').then(m => m.signatureRenderer),
  sig: () => import('@file-viewer/renderer-signature').then(m => m.signatureRenderer),

  // 地理信息 GIS
  geojson: () => import('@file-viewer/renderer-geo').then(m => m.geoRenderer),
  kml: () => import('@file-viewer/renderer-geo').then(m => m.geoRenderer),
  gpx: () => import('@file-viewer/renderer-geo').then(m => m.geoRenderer),
  shp: () => import('@file-viewer/renderer-geo').then(m => m.geoRenderer),

  // 思维导图
  xmind: () => import('@file-viewer/renderer-mindmap').then(m => m.mindmapRenderer),

  // 流程图与专业绘图
  excalidraw: () => import('@file-viewer/renderer-drawing').then(m => m.drawingRenderer),
  drawio: () => import('@file-viewer/renderer-drawing').then(m => m.drawingRenderer),
  dio: () => import('@file-viewer/renderer-drawing').then(m => m.drawingRenderer),
  mermaid: () => import('@file-viewer/renderer-drawing').then(m => m.drawingRenderer),
  mmd: () => import('@file-viewer/renderer-drawing').then(m => m.drawingRenderer),
  plantuml: () => import('@file-viewer/renderer-drawing').then(m => m.drawingRenderer),
  puml: () => import('@file-viewer/renderer-drawing').then(m => m.drawingRenderer),

  // Typst 现代排版
  typ: () => import('@file-viewer/renderer-typst').then(m => m.typstRenderer),
  typst: () => import('@file-viewer/renderer-typst').then(m => m.typstRenderer),

  // EDA 电子电路
  olb: () => import('@file-viewer/renderer-eda').then(m => m.edaRenderer),
  dra: () => import('@file-viewer/renderer-eda').then(m => m.edaRenderer),
  gds: () => import('@file-viewer/renderer-eda').then(m => m.edaRenderer),
  oas: () => import('@file-viewer/renderer-eda').then(m => m.edaRenderer),
  oasis: () => import('@file-viewer/renderer-eda').then(m => m.edaRenderer),

  // 数据 / 设计文件 / 字体 / 电子书
  ai: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  psd: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  ttf: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  otf: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  woff: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  woff2: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  sqlite: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  sqlite3: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  db: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  parquet: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  avro: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  wasm: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  webarchive: () => import('@file-viewer/renderer-data').then(m => m.dataRenderer),
  epub: () => import('@file-viewer/renderer-epub').then(m => m.ebookRenderer),
  umd: () => import('@file-viewer/renderer-epub').then(m => m.ebookRenderer)
}

import { setDefaultFileViewerAssetBaseUrl } from '@file-viewer/core/assets'

// 缓存已加载的动态渲染器实例，避免重复加载
const loadedSpecialistRenderersCache = new Map<string, any>()

// 解析 file-viewer 静态资源根路径：资源目录与渲染进程入口（index.html/preview.html）同级，
// 即 <root>/file-viewer/。必须返回绝对 URL 且指向非版本化路径（wasm/cad/），
// 否则 cad 渲染器会按 core 默认的版本化路径（wasm/cad/0.8.0/）以及不含 file-viewer/ 前缀的
// 基础路径解析，导致 DWG worker 加载 404 而报 "DWG worker failed"。
function resolveFileViewerAssetBaseUrl(): string {
  const url =
    typeof document === 'undefined'
      ? '/file-viewer/'
      : new URL('file-viewer/', document.baseURI).href
  try {
    setDefaultFileViewerAssetBaseUrl(url)
  } catch {
    // 忽略非浏览器环境
  }
  return url
}

function resolveViewerLocale(language: string | undefined): string {
  if (!language || language.startsWith('zh')) {
    return 'zh-CN'
  }
  return 'en-US'
}

/**
 * 解析 Flyfish 渲染器所需的规范化扩展名（小写、无前导点）。
 * 统一复用 resolvePreviewExtension（优先级：物理 filePath 后缀 > 显式 extension > fileName 后缀），
 * 避免数据库或 Magika 脏扩展名覆盖真实文件后缀（例如把 .md 误判为 txt 导致退化为纯文本）。
 */
export function resolveFlyfishExtension(
  fileName: string,
  filePath?: string,
  extension?: string
): string {
  return resolvePreviewExtension({ filePath, extension, fileName })
}

export interface FlyfishPreviewProps {
  filePath: string
  fileName: string
  /** 可选扩展名（无后缀 smartName 场景下由外层透传，避免从无点文件名误解析） */
  extension?: string
  theme?: 'light' | 'dark' | 'system'
  /** 是否为私有工作区 */
  isPrivate?: boolean
}

export const FlyfishPreview: React.FC<FlyfishPreviewProps> = ({
  filePath,
  fileName,
  extension,
  theme = 'system',
  isPrivate
}) => {
  const [isLoading, setIsLoading] = useState(true)
  const [errorInfo, setErrorInfo] = useState<WebGLRenderErrorInfo | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  const [fileUrl, setFileUrl] = useState<string | null>(null)
  const [fileBuffer, setFileBuffer] = useState<ArrayBuffer | null>(null)
  const [loadMode, setLoadMode] = useState<'url' | 'buffer'>('url')
  const [specialistRenderers, setSpecialistRenderers] = useState<any[]>([])
  const [igesFallback, setIgesFallback] = useState<IgesCurveParseResult | null>(null)
  const [ifcFallback, setIfcFallback] = useState<IfcParseResult | null>(null)
  const [glbDracoFallback, setGlbDracoFallback] = useState<{
    buffer: ArrayBuffer
    ext: string
  } | null>(null)
  const fileBufferRef = useRef<ArrayBuffer | null>(null)
  const currentExtRef = useRef<string>('')
  const viewerRef = useRef<FileViewerHandle>(null)
  const config = useConfigStore(s => s.config)
  const viewerLocale = useMemo(() => resolveViewerLocale(config?.language), [config?.language])

  const timeRef = useRef<number>(0)

  // 1. 根据文件类型选择加载策略：归档文件通过 IPC 读取为 ArrayBuffer，其余格式使用直连 URL；并按需加载专用渲染器
  useEffect(() => {
    let isMounted = true
    setIsLoading(true)
    setErrorInfo(null)
    setIgesFallback(null)
    setIfcFallback(null)
    setGlbDracoFallback(null)
    setFileUrl(null)
    setFileBuffer(null)
    fileBufferRef.current = null
    timeRef.current = performance.now()

    const ext = resolveFlyfishExtension(fileName, filePath, extension)
    currentExtRef.current = ext
    const isArchive = ['zip', 'cbz', 'rar', 'cbr', '7z', 'tar', 'gz'].includes(ext)

    // 若该格式有缓存的专用渲染器，直接复用；否则先不重置或置空以待异步加载完成后统一提交
    const cachedRenderer = loadedSpecialistRenderersCache.get(ext)
    if (cachedRenderer) {
      setSpecialistRenderers([cachedRenderer])
    } else if (SPECIALIST_RENDERER_LOADERS[ext]) {
      setSpecialistRenderers([])
    }

    logger.info(LogCategory.RENDERER, `[FlyfishPreview] 开始准备文件预览`, {
      filePath,
      fileName,
      ext,
      isArchive
    })
    ;(async () => {
      try {
        let loadedRenderer = cachedRenderer

        // 动态加载非常见/专业格式渲染器（如 epub, psd, cad 等）
        const specialistLoader = SPECIALIST_RENDERER_LOADERS[ext]
        if (specialistLoader && !loadedRenderer) {
          logger.info(
            LogCategory.RENDERER,
            `[FlyfishPreview] ⏱️ 正在动态按需加载格式 [${ext}] 的专用渲染器模块...`
          )
          loadedRenderer = await specialistLoader()
          loadedSpecialistRenderersCache.set(ext, loadedRenderer)
          logger.info(
            LogCategory.RENDERER,
            `[FlyfishPreview] ✅ 动态按需加载格式 [${ext}] 专用渲染器成功`
          )
        }

        if (!isMounted) return

        // 在 Electron 环境下优先通过原生 IPC 读取纯净 ArrayBuffer，彻底规避 Chromium file:/// 协议沙箱限制与 URL 编码问题
        if (window.electronAPI?.utils?.readFileBuffer) {
          logger.info(
            LogCategory.RENDERER,
            `[FlyfishPreview] ⏱️ 使用 IPC Buffer 模式加载本地文件: ${fileName}`
          )
          const uint8Array = await window.electronAPI.utils.readFileBuffer(filePath)
          if (!isMounted) return
          // 关键切片：避免 Node.js Buffer Pool 内存池切片复用导致的底层 byteOffset 脏数据污染
          const cleanBuffer = uint8Array.buffer.slice(
            uint8Array.byteOffset,
            uint8Array.byteOffset + uint8Array.byteLength
          ) as ArrayBuffer

          // 纯曲线/线框 IGES 预判：无任何曲面/实体 DE 时直接走内置 3D 线框视口，
          // 避免 occt-import-js 无效解析并在控制台抛出 "IGES geometry parsing completed without any renderable meshes."
          if (ext === 'igs' || ext === 'iges') {
            try {
              const { parseIgesCurves, hasIgesSurfaceOrSolidEntities } =
                await import('../../../lib/iges-curve-parser')
              if (!isMounted) return
              const text = new TextDecoder('latin1').decode(cleanBuffer)
              const parsed = parseIgesCurves(text)
              if (
                parsed.polylines.length > 0 &&
                !hasIgesSurfaceOrSolidEntities(parsed.entityCounts)
              ) {
                logger.info(
                  LogCategory.RENDERER,
                  `[FlyfishPreview] 预判为纯曲线 IGES 文件，直接使用内置 3D 线框渲染 (${parsed.polylines.length} 条曲线)`
                )
                fileBufferRef.current = cleanBuffer
                setIsLoading(false)
                setIgesFallback(parsed)
                return
              }
            } catch (precheckErr) {
              logger.warn(
                LogCategory.RENDERER,
                '[FlyfishPreview] IGES 预判解析失败，回退常规 3D 渲染:',
                precheckErr
              )
            }
          }

          // 启用了 KHR_draco_mesh_compression 的 GLB/glTF 预判：
          // @file-viewer/renderer-3d 默认 GLTFLoader 未挂载 DRACOLoader，提前改走内置 Three.js + DRACOLoader 视口
          if (ext === 'glb' || ext === 'gltf') {
            try {
              const { inspectGlbDraco } = await import('../../../lib/glb-draco-detect')
              if (!isMounted) return
              const glbInfo = inspectGlbDraco(cleanBuffer, ext)
              if (glbInfo.usesDraco) {
                logger.info(
                  LogCategory.RENDERER,
                  `[FlyfishPreview] 检测到 Draco 压缩 ${ext.toUpperCase()} 模型，使用内置 Three.js DRACOLoader 视口渲染`
                )
                fileBufferRef.current = cleanBuffer
                setIsLoading(false)
                setGlbDracoFallback({ buffer: cleanBuffer, ext })
                return
              }
            } catch (glbErr) {
              logger.warn(
                LogCategory.RENDERER,
                '[FlyfishPreview] GLB Draco 预判检测失败，回退常规 3D 渲染:',
                glbErr
              )
            }
          }

          // IFC BIM 模型预判：@file-viewer/renderer-3d 基础入口仅输出不支持提示，直接走内置纯前端 IFC STEP 3D 解析与视口
          if (ext === 'ifc') {
            try {
              const { parseIfcModel } = await import('../../../lib/ifc-parser')
              if (!isMounted) return
              const text = new TextDecoder('utf-8').decode(cleanBuffer)
              const parsed = parseIfcModel(text)
              if (parsed.opaqueMesh.triangleCount + parsed.glassMesh.triangleCount > 0) {
                logger.info(
                  LogCategory.RENDERER,
                  `[FlyfishPreview] 内置 IFC 解析完成 (${parsed.buildingElementCount} 构件, ${parsed.opaqueMesh.triangleCount + parsed.glassMesh.triangleCount} 三角面)`
                )
                fileBufferRef.current = cleanBuffer
                setIsLoading(false)
                setIfcFallback(parsed)
                return
              }
            } catch (ifcErr) {
              logger.warn(
                LogCategory.RENDERER,
                '[FlyfishPreview] 内置 IFC 解析失败，回退默认视图:',
                ifcErr
              )
            }
          }

          // 原子化更新：如果存在专用渲染器，确保专用渲染器与文件数据同时生效，避免未配置专用渲染器先挂载触发两次初始化与销毁竞态
          if (loadedRenderer) {
            setSpecialistRenderers([loadedRenderer])
          }
          fileBufferRef.current = cleanBuffer
          setFileBuffer(cleanBuffer)
          setLoadMode('buffer')
          logger.info(
            LogCategory.RENDERER,
            `[FlyfishPreview] ⏱️ IPC 读取文件成功, 耗时: ${(performance.now() - timeRef.current).toFixed(2)}ms, byteLength=${cleanBuffer.byteLength}`
          )
        } else {
          // 纯 Web / 测试降级环境：走直连 URL 模式
          logger.info(
            LogCategory.RENDERER,
            `[FlyfishPreview] ⏱️ Web 降级模式使用直连 URL 加载: ${fileName}`
          )
          let url = filePath.replace(/\\/g, '/')
          if (!url.startsWith('file:///')) {
            url = `file:///${url}`
          }
          // 1. 手动转义 # 和 ?，防止 file:/// URL 被识别为 hash 锚点或 query 参数
          url = url.replace(/#/g, '%23').replace(/\?/g, '%3F')
          // 2. 使用 encodeURI 对其余路径字符进行 URI 编码
          let encodedUrl = encodeURI(url)
          // 3. 补充防御：如果 encodeURI 保留了 [ 和 ]，对其强制转义
          encodedUrl = encodedUrl.replace(/\[/g, '%5B').replace(/\]/g, '%5D')

          logger.info(LogCategory.RENDERER, `[FlyfishPreview] 构建预览 URL 成功`, {
            originalFilePath: filePath,
            encodedUrl
          })

          if (!isMounted) return
          if (loadedRenderer) {
            setSpecialistRenderers([loadedRenderer])
          }
          setFileUrl(encodedUrl)
          setLoadMode('url')
        }
      } catch (e) {
        logger.error(LogCategory.RENDERER, '准备预览数据或动态加载渲染器失败:', e)
        if (isMounted) {
          setIsLoading(false)
          const formatted = formatWebGLRenderErrorReason(
            e instanceof Error && e.message
              ? e.message
              : t('无法加载文件预览，请检查文件权限或格式。')
          )
          setErrorInfo(formatted)
          markThumbnailSnapshotStatus('error', formatted.reason)
        }
      }
    })()

    return () => {
      isMounted = false
    }
  }, [filePath, fileName, extension, retryNonce])

  const filePathRef = useRef(filePath)
  const fileNameRef = useRef(fileName)
  filePathRef.current = filePath
  fileNameRef.current = fileName

  // 2. 事件处理
  const handleEvent = useCallback(
    (event: { type: string; payload?: unknown }) => {
      const { type } = event
      logger.debug(LogCategory.RENDERER, `[FlyfishPreview] ⏱️ 接收到渲染器事件: ${type}`)
      if (type === 'load-complete') {
        setIsLoading(false)
        const extNow = currentExtRef.current
        if (isFontThumbnailExtension(extNow)) {
          const targetPath = filePathRef.current
          void captureFontThumbnail(targetPath, fileNameRef.current, extNow)
            .then(ok => {
              if (!ok && filePathRef.current === targetPath) {
                markThumbnailSnapshotStatus('ready')
              }
            })
            .catch(() => {
              if (filePathRef.current === targetPath) {
                markThumbnailSnapshotStatus('ready')
              }
            })
        } else {
          markThumbnailSnapshotStatus('ready')
        }
        logger.info(
          LogCategory.RENDERER,
          `[FlyfishPreview] ⏱️ 渲染总耗时 (自开始加载起): ${(performance.now() - timeRef.current).toFixed(2)}ms`
        )
      } else if (type === 'error') {
        const payload = event.payload as { message?: string } | undefined
        const ext = currentExtRef.current
        const formatted = formatWebGLRenderErrorReason(payload?.message)
        // WebGL 上下文创建失败或被浏览器内核临时限制时，直接在预览区展示原因与恢复建议，
        // 避免无意义地再次降级到同样依赖 WebGL 的备用视口导致二次失败。
        if (formatted.isWebGL) {
          logger.error(LogCategory.RENDERER, 'FileViewer WebGL preview failed:', event)
          setIsLoading(false)
          setErrorInfo(formatted)
          markThumbnailSnapshotStatus('error', formatted.reason)
          return
        }
        // 纯曲线/线框 IGES 文件无 B-Rep 三角网格，occt-import-js 报错时自动降级到 3D 线框视口
        if ((ext === 'igs' || ext === 'iges') && fileBufferRef.current) {
          const targetPath = filePathRef.current
          const buf = fileBufferRef.current
          void import('../../../lib/iges-curve-parser')
            .then(({ parseIgesCurves }) => {
              if (filePathRef.current !== targetPath) return
              const text = new TextDecoder('latin1').decode(buf)
              const parsed = parseIgesCurves(text)
              if (parsed.polylines.length > 0) {
                logger.info(
                  LogCategory.RENDERER,
                  `[FlyfishPreview] IGES 无实体网格，已切换至内置 3D 线框渲染 (${parsed.polylines.length} 条曲线)`
                )
                setIsLoading(false)
                setIgesFallback(parsed)
                return
              }
              logger.error(LogCategory.RENDERER, 'FileViewer preview failed:', event)
              setIsLoading(false)
              setErrorInfo(formatted)
              markThumbnailSnapshotStatus('error', formatted.reason)
            })
            .catch(fallbackErr => {
              if (filePathRef.current !== targetPath) return
              logger.warn(
                LogCategory.RENDERER,
                '[FlyfishPreview] IGES 线框降级解析失败:',
                fallbackErr
              )
              setIsLoading(false)
              setErrorInfo(formatted)
              markThumbnailSnapshotStatus('error', formatted.reason)
            })
          return
        }
        // GLB/glTF 若 Flyfish 渲染器报错（如 Draco 扩展），降级至内置 Three.js + DRACOLoader 视口
        if ((ext === 'glb' || ext === 'gltf') && fileBufferRef.current) {
          logger.info(
            LogCategory.RENDERER,
            `[FlyfishPreview] ${ext.toUpperCase()} 默认渲染失败，切换至内置 Three.js DRACOLoader 视口`
          )
          setIsLoading(false)
          setGlbDracoFallback({ buffer: fileBufferRef.current, ext })
          return
        }
        logger.error(LogCategory.RENDERER, 'FileViewer preview failed:', event)
        setIsLoading(false)
        setErrorInfo(formatted)
        markThumbnailSnapshotStatus('error', formatted.reason)
      }
    },
    [filePath, fileName]
  )

  // 3. memoize options 避免每次渲染创建新对象引用
  //    FileViewer 内部通过 useMemo 依赖 options 引用判断是否需要 update
  //    引用变化会触发 controller.update() → loadSource() 导致文件重新加载
  const viewerOptions = useMemo(() => {
    const assetBaseUrl = resolveFileViewerAssetBaseUrl()
    return {
      theme,
      locale: viewerLocale,
      styleIsolation: 'shadow' as const,
      ui: { density: 'compact' as const },
      toolbar: { position: 'bottom-right' as const, theme: false },
      preset: standardPreset,
      rendererMode: 'extend' as const,
      renderers: specialistRenderers,
      docx: { worker: false },
      spreadsheet: { worker: false },
      pdf: {
        workerUrl: `${assetBaseUrl}vendor/pdf/pdf.worker.mjs`,
        cMapUrl: `${assetBaseUrl}vendor/pdf/cmaps/`,
        standardFontDataUrl: `${assetBaseUrl}vendor/pdf/standard_fonts/`,
        cjkFontFallbackPath: `${assetBaseUrl}vendor/pdf/fonts/`,
        wasmUrl: `${assetBaseUrl}vendor/pdf/wasm/`
      },
      archive: {
        workerUrl: `${assetBaseUrl}vendor/libarchive/worker-bundle.js`,
        wasmUrl: `${assetBaseUrl}vendor/libarchive/libarchive.wasm`
      },
      presentation: {
        workerUrl: `${assetBaseUrl}vendor/pptx/pptx.worker.js`,
        workerType: 'classic' as const,
        pptModuleUrl: `${assetBaseUrl}vendor/ppt/index.mjs`,
        pptWorkerUrl: `${assetBaseUrl}vendor/ppt/worker.mjs`,
        pptWasmUrl: `${assetBaseUrl}vendor/ppt/ppt-native.wasm`,
        pptFontUrl: `${assetBaseUrl}vendor/ppt/ppt-font-cjk.otf`
      },
      cad: {
        useWorker: true,
        wasmPath: `${assetBaseUrl}wasm/cad`,
        workerUrl: `${assetBaseUrl}wasm/cad/dwg-worker.js`,
        dwfWasmUrl: `${assetBaseUrl}wasm/cad/dwfv-render.wasm`
      },
      typst: {
        compilerWasmUrl: `${assetBaseUrl}wasm/typst/typst_ts_web_compiler_bg.wasm`,
        rendererWasmUrl: `${assetBaseUrl}wasm/typst/typst_ts_renderer_bg.wasm`,
        fontAssetsUrl: `${assetBaseUrl}wasm/typst/fonts/`
      },
      model: {
        runtimeUrl: `${assetBaseUrl}wasm/model/occt-import-js.js`,
        wasmUrl: `${assetBaseUrl}wasm/model/occt-import-js.wasm`,
        workerUrl: `${assetBaseUrl}wasm/model/occt-worker.js`,
        dracoDecoderPath: `${assetBaseUrl}wasm/model/draco/`
      },
      data: {
        sqlWasmUrl: `${assetBaseUrl}wasm/data/sql-wasm.wasm`
      },
      drawing: {
        viewerScriptUrl: `${assetBaseUrl}vendor/drawio/viewer-static.min.js`
      }
    }
  }, [theme, viewerLocale, specialistRenderers])

  const viewportFallback = (
    <div className="flex items-center justify-center w-full h-full">
      <Loading title={t('加载预览中...')} />
    </div>
  )

  if (igesFallback) {
    return (
      <div className={cn('relative w-full h-full bg-background', isPrivate && 'ph-no-capture')}>
        <ErrorBoundary>
          <Suspense fallback={viewportFallback}>
            <IgesWireframeViewport
              data={igesFallback}
              fileName={fileName}
              filePath={filePath}
              theme={theme}
            />
          </Suspense>
        </ErrorBoundary>
      </div>
    )
  }

  if (ifcFallback) {
    return (
      <div className={cn('relative w-full h-full bg-background', isPrivate && 'ph-no-capture')}>
        <ErrorBoundary>
          <Suspense fallback={viewportFallback}>
            <IfcThreeViewport
              data={ifcFallback}
              filePath={filePath}
              fileName={fileName}
              theme={theme}
            />
          </Suspense>
        </ErrorBoundary>
      </div>
    )
  }

  if (glbDracoFallback) {
    const assetBaseUrl = resolveFileViewerAssetBaseUrl()
    return (
      <div className={cn('relative w-full h-full bg-background', isPrivate && 'ph-no-capture')}>
        <ErrorBoundary>
          <Suspense fallback={viewportFallback}>
            <GlbThreeViewport
              buffer={glbDracoFallback.buffer}
              filePath={filePath}
              fileName={fileName}
              ext={glbDracoFallback.ext}
              dracoDecoderPath={`${assetBaseUrl}wasm/model/draco/`}
              theme={theme}
            />
          </Suspense>
        </ErrorBoundary>
      </div>
    )
  }

  if (errorInfo) {
    return (
      <div className="relative w-full h-full flex flex-col items-center justify-center p-8 bg-background/50 text-center">
        <MaterialIcon icon="error_outline" className="text-4xl text-destructive/80 mb-4" />
        <h3 className="text-lg font-medium text-foreground mb-2">{errorInfo.title}</h3>
        <p className="text-sm text-muted-foreground max-w-md leading-relaxed">{errorInfo.reason}</p>
        {errorInfo.isWebGL && errorInfo.detail && (
          <p className="mt-2.5 text-xs font-mono text-muted-foreground/75 max-w-md break-all">
            {errorInfo.detail}
          </p>
        )}
        <button
          type="button"
          onClick={() => setRetryNonce(n => n + 1)}
          className="mt-5 px-4 py-1.5 rounded-md text-xs font-medium bg-primary text-primary-foreground hover:bg-primary/90 transition-colors cursor-pointer"
        >
          {t('重试渲染')}
        </button>
      </div>
    )
  }

  const currentExt = resolveFlyfishExtension(fileName, filePath, extension)
  const isSpecialistFormat = Boolean(SPECIALIST_RENDERER_LOADERS[currentExt])
  const isSpecialistReady = !isSpecialistFormat || specialistRenderers.length > 0

  return (
    <div
      tabIndex={-1}
      className={cn(
        'flyfish-preview-container relative w-full h-full bg-background outline-none',
        isPrivate && 'ph-no-capture'
      )}
    >
      <ErrorBoundary>
        {((loadMode === 'url' && !fileUrl) ||
          (loadMode === 'buffer' && !fileBuffer) ||
          !isSpecialistReady ||
          isLoading) && (
          <div className="absolute inset-0 flex items-center justify-center z-10 bg-background/80 backdrop-blur-sm">
            <Loading title={t('加载预览中...')} />
          </div>
        )}
        {loadMode === 'buffer' && fileBuffer && isSpecialistReady && (
          <FileViewer
            key={`${filePath}-${theme}-${retryNonce}`}
            ref={viewerRef}
            buffer={fileBuffer}
            name={fileName}
            filename={fileName}
            type={currentExt || undefined}
            options={viewerOptions}
            onEvent={handleEvent}
            tabIndex={-1}
            className="flyfish-preview-host w-full h-full outline-none"
          />
        )}
        {loadMode === 'url' && fileUrl && isSpecialistReady && (
          <FileViewer
            key={`${fileUrl}-${theme}-${retryNonce}`}
            ref={viewerRef}
            url={fileUrl}
            name={fileName}
            filename={fileName}
            type={currentExt || undefined}
            options={viewerOptions}
            onEvent={handleEvent}
            tabIndex={-1}
            className="flyfish-preview-host w-full h-full outline-none"
          />
        )}
      </ErrorBoundary>
    </div>
  )
}

export default FlyfishPreview
