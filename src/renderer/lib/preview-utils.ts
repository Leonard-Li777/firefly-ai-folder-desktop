import { PreviewRouter } from './preview-router'
import type { PreviewRouteType } from './preview-types'
export type { PreviewRouteType } from './preview-types'

/**
 * 从文件名或智能文件名中提取扩展名，无扩展名时返回空字符串
 */
export function getExtFromSmartName(name: string): string {
  if (!name) return ''
  const base = name.split(/[\\/]/).pop() || ''
  const dot = base.lastIndexOf('.')
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : ''
}

/**
 * 解析文件预览路由使用的规范化扩展名（小写、无前导点）。
 * 优先级：物理路径扩展名（最可信，避免脏库或 Magika 低置信度误判污染） > 显式 extension > fileName 后缀。
 * 若物理文件本身无扩展名（如无后缀文件），则回退至数据库 extension（Magika 推导值）或 fileName 后缀。
 */
export function resolvePreviewExtension(params: {
  filePath?: string
  extension?: string
  fileName?: string
}): string {
  const fromPath = getExtFromSmartName(params.filePath || '')
  if (fromPath) return fromPath

  const fromExplicit = (params.extension || '').trim().toLowerCase().replace(/^\./, '')
  if (fromExplicit) return fromExplicit

  return getExtFromSmartName(params.fileName || '')
}

/**
 * 专业设计 / 相机 RAW / 游戏纹理与像素画扩展名集合（25 种新支持格式）。
 * 依托 Omni Tier 0（内嵌预览提取）与 Tier 1（纯 Rust 原生解码）经 GET /api/cover 生成高清代表图，
 * 无需安装 Tier 2 插件包即可由内置 DesignCoverPreviewSection 开箱预览；
 * 当用户启用 pack-pro-design 插件时，PreviewRouter 会优先使用插件交互预览并保留内置降级链。
 */
export const DESIGN_COVER_EXTENSIONS = new Set([
  // 平面 / UI / 矢量设计工程
  'psb',
  'cdr',
  'indd',
  'idml',
  'sketch',
  'fig',
  'xd',
  'afdesign',
  'afphoto',
  'afpub',
  'af',
  // 相机 RAW
  'cr2',
  'cr3',
  'dng',
  'arw',
  'nef',
  'raf',
  'rw2',
  'orf',
  // 游戏 TA / HDR / 像素画
  'dds',
  'ktx2',
  'exr',
  'hdr',
  'ase',
  'aseprite'
])

export const NATIVE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'svg',
  'bmp',
  'ico',
  // 音频
  'mp3',
  'wav',
  'ogg',
  'oga',
  'opus',
  'm4a',
  'aac',
  'flac',
  'weba',
  'mpeg',
  'midi',
  'mid',
  // 视频
  'mp4',
  'webm',
  'm3u8',
  'avi',
  'mkv',
  'mov',
  'wmv',
  'flv',
  'm4v',
  'mpg',
  '3gp',
  'ogv',
  'rm',
  'rmvb',
  'asf',
  'm2ts',
  'mts',
  // 文本脚本（Flyfish 原生支持更优的 txt/log/lrc 已移交 FLYFISH_EXTENSIONS）
  'bat',
  'cmd',
  'ps1',
  'ahk',
  'bib',
  'sty',
  'rdf',
  'rst',
  'sgml',
  'vtt',
  'webvtt',
  'gitignore',
  // 3D 工程文件（内置头部/DNA 块摘要与 TEST 缩略图预览）
  'blend',
  'blend1',
  // EPS 设计文件（内置 Photoshop %ImageData 位图与 XMP 缩略图解码）
  'eps',
  // Live2D Cubism 模型（内置 MOC3 ArtMesh 网格与轮廓交互预览）
  'moc3',
  // Spine 纹理图集 & dotLottie 矢量动画
  'atlas',
  'lottie'
])

export const FLYFISH_EXTENSIONS = new Set([
  // Word
  'docx',
  'docm',
  'dotx',
  'dotm',
  'doc',
  'dot',
  'rtf',
  'odt',
  // Excel
  'xlsx',
  'xltx',
  'xlsm',
  'xlsb',
  'xls',
  'xlt',
  'xla',
  'xlam',
  'xltm',
  'csv',
  'tsv',
  'dbf',
  'ods',
  'fods',
  'numbers',
  // PowerPoint
  'pptx',
  'pptm',
  'potx',
  'potm',
  'ppsx',
  'ppsm',
  'odp',
  // PDF / OFD / Typst
  'pdf',
  'ofd',
  'typ',
  'typst',
  // Archives
  'zip',
  'zipx',
  '7z',
  'rar',
  'tar',
  'gz',
  'gzip',
  'tgz',
  'bz2',
  'bzip2',
  'tbz',
  'tbz2',
  'xz',
  'txz',
  'lzma',
  'zst',
  'tzst',
  'cab',
  'ar',
  'cpio',
  'iso',
  'xar',
  'lha',
  'lzh',
  'jar',
  'war',
  'ear',
  'apk',
  'cbz',
  'cbr',
  // Mail
  'eml',
  'msg',
  'mbox',
  // EDA
  'olb',
  'dra',
  'gds',
  'oas',
  'oasis',
  // CAD
  'dwg',
  'dxf',
  'dwf',
  'dwfx',
  'xps',
  // 3D
  'glb',
  'gltf',
  'obj',
  'stl',
  'ply',
  'fbx',
  'dae',
  '3ds',
  '3mf',
  'amf',
  'usd',
  'usda',
  'usdc',
  'usdz',
  'kmz',
  'pcd',
  'wrl',
  'vrml',
  'xyz',
  'vtk',
  'vtp',
  'step',
  'stp',
  'iges',
  'igs',
  'ifc',
  '3dm',
  // Geo
  'geojson',
  'kml',
  'gpx',
  'shp',
  // DICOM (Medical)
  'dcm',
  'dicom',
  // Digital Signature / Evidence Container
  'p7m',
  'p7s',
  'asics',
  'asice',
  'jws',
  'asc',
  'sig',
  // XMind
  'xmind',
  // Drawing
  'excalidraw',
  'drawio',
  'dio',
  'mermaid',
  'mmd',
  'plantuml',
  'puml',
  // Ebook
  'epub',
  'umd',
  // Markdown
  'md',
  'markdown',
  // Image
  'tiff',
  'tif',
  'heic',
  'heif',
  'avif',
  'jxl',
  // Code / Text
  'txt',
  'log',
  'lrc',
  'json',
  'jsonc',
  'json5',
  'ipynb',
  'js',
  'mjs',
  'cjs',
  'css',
  'java',
  'py',
  'html',
  'htm',
  'jsx',
  'ts',
  'tsx',
  'xml',
  'vue',
  'yaml',
  'yml',
  'ini',
  'proto',
  'hcl',
  'tex',
  'gv',
  'http',
  'sh',
  'bash',
  'sql',
  'go',
  'rs',
  'php',
  'c',
  'cpp',
  'cc',
  'h',
  'hpp',
  'cs',
  'diff',
  'patch',
  'bundle',
  'bdl',
  'swift',
  'kt',
  'rb',
  'react',
  'toml',
  // Font / Design / Data
  'ttf',
  'otf',
  'woff',
  'woff2',
  'psd',
  'ai',
  'sqlite',
  'wasm',
  'parquet',
  'avro',
  'webarchive'
])

/**
 * 本质为纯文本/标记/图表源码，但在预览器中具备富可视化渲染效果的扩展名集合。
 * 这些格式在全局分类中可能归属 DOCUMENT / IMAGE / UNKNOWN，需显式纳入原文切换能力。
 */
export const TEXT_SOURCE_RICH_PREVIEW_EXTENSIONS = new Set([
  // Markdown
  'md',
  'markdown',
  // 表格文本
  'csv',
  'tsv',
  // 矢量图源码
  'svg',
  // 图表与排版源码
  'mermaid',
  'mmd',
  'plantuml',
  'puml',
  'typ',
  'typst',
  'drawio',
  'dio',
  'excalidraw',
  // 地理信息文本
  'geojson',
  'kml',
  'gpx',
  // Flyfish renderer-text 支持但未归属 TEXT/CODE 分类的文本与配置格式
  'ipynb',
  'log',
  'ini',
  'jsonc',
  'json5',
  'proto',
  'hcl',
  'gv',
  'http',
  'react'
])

/**
 * 渲染器内部已自带「预览 / 源码」切换工具栏的格式集合。
 * 对这些格式隐藏外层工具栏的「原文 | 预览」开关，避免出现双套切换栏冲突。
 */
export const SELF_MANAGED_SOURCE_TOGGLE_EXTENSIONS = new Set(['html', 'htm'])

export function getPreviewRouteType(extension?: string): PreviewRouteType {
  const ext = (extension || '').toLowerCase().replace(/^\./, '')
  if (!ext) return 'unsupported'

  // 优先委托 PreviewRouter 探测最高优先级候选者
  const topCandidate = PreviewRouter.getInstance().peekTopCandidate(ext)
  if (topCandidate) {
    if (topCandidate.kind === 'builtin_react') return 'native'
    if (topCandidate.kind === 'flyfish') return 'flyfish'
    if (topCandidate.kind === 'external_iframe') return 'native'
    if (topCandidate.kind === 'system_icon') return 'unsupported'
  }

  // 兜底回退静态集合判定
  if (NATIVE_EXTENSIONS.has(ext) || DESIGN_COVER_EXTENSIONS.has(ext)) return 'native'
  if (FLYFISH_EXTENSIONS.has(ext)) return 'flyfish'
  return 'unsupported'
}
