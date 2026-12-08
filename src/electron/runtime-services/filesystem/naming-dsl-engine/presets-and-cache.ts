/**
 * 文件命名 DSL 引擎 — 预设模板清单、上下文类型与 LRU 元数据水合缓存
 */

import { t } from '@app/languages'

// #624：彻底删除 DEFAULT_DIMENSION_TYPE_RESTRICTIONS 本地化限制字典
// 标签有效性完全信任前置已入库的 file_tag_relations（仲裁阶段已保证符合 file_groups）
// 模板占位符 {TAG:xxx} 直接与标准化 tag_code 或维度名绑定，跨语言无缝移植

export interface FileRenameContext {
  id: number
  path: string
  name: string
  smartName?: string
  rawSmartName?: string
  size?: number
  extension?: string
  isAnalyzed?: boolean
  is_analyzed?: number
  modifiedAt?: string | Date
  createdAt?: string | Date
  qualityScore?: number
  tags?: any[]
  dimensionTags?: Record<string, string> | any[]
  metadata?: Record<string, any>
  author?: string
  language?: string
}

export interface HydratedFileCacheItem {
  hydrated?: boolean
  qualityScore?: number
  metadata: Record<string, any>
}

// 内存 LRU 缓存，最多保留 2000 个文件的轻量更名标量元数据
const MAX_NAMING_CACHE_SIZE = 2000
const namingHydrationCache = new Map<string, HydratedFileCacheItem>()

export function makeNamingCacheKey(f: FileRenameContext): string {
  const mtime = f.modifiedAt ? new Date(f.modifiedAt).getTime() : 0
  return `${f.id}_${f.size ?? 0}_${mtime}`
}

export function getHydrationFromCache(cacheKey: string): HydratedFileCacheItem | undefined {
  const item = namingHydrationCache.get(cacheKey)
  if (item) {
    namingHydrationCache.delete(cacheKey)
    namingHydrationCache.set(cacheKey, item)
  }
  return item
}

export function setHydrationToCache(cacheKey: string, data: HydratedFileCacheItem): void {
  if (namingHydrationCache.size >= MAX_NAMING_CACHE_SIZE) {
    const firstKey = namingHydrationCache.keys().next().value
    if (firstKey !== undefined) {
      namingHydrationCache.delete(firstKey)
    }
  }
  namingHydrationCache.set(cacheKey, data)
}

/**
 * 提取批量更名 DSL 模板所需的轻量级元数据标量字段
 * 严格防范大对象常驻内存，只保留分辨率、时长、页数、编码等渲染所需键
 */
export function pickNamingMetadata(
  rawMeta: Record<string, any> = {},
  rawExif: Record<string, any> = {}
): Record<string, any> {
  const merged = { ...rawMeta, ...rawExif }
  const result: Record<string, any> = {}

  const isValidValue = (v: any) => {
    if (v === undefined || v === null) return false
    if (typeof v === 'string' && v.trim() === '') return false
    return true
  }

  // 1. 分辨率 / 宽高相关
  const resKeys = [
    'ImageWidth',
    'imageWidth',
    'image_width',
    'SourceImageWidth',
    'ExifImageWidth',
    'VideoWidth',
    'videoWidth',
    'video_width',
    'width',
    'Width',
    '宽度',
    'ImageHeight',
    'imageHeight',
    'image_height',
    'SourceImageHeight',
    'ExifImageHeight',
    'VideoHeight',
    'videoHeight',
    'video_height',
    'height',
    'Height',
    '高度',
    'ImageSize',
    'imageSize',
    'image_size',
    'Resolution',
    'resolution',
    '分辨率'
  ]
  for (const k of resKeys) {
    if (isValidValue(merged[k])) {
      result[k] = merged[k]
    }
  }

  // 2. 时长相关
  const durKeys = [
    'Duration',
    'duration',
    'durationText',
    'duration_seconds',
    'durationSeconds',
    'duration_ms',
    'durationMs',
    'Duration_ms',
    'DurationMs',
    'TrackDuration',
    'track_duration',
    'MediaDuration',
    'media_duration',
    'PlayTime',
    'play_time',
    'AudioDuration',
    'VideoDuration',
    'Length',
    'length',
    '时长'
  ]
  for (const k of durKeys) {
    if (isValidValue(merged[k])) {
      result[k] = merged[k]
    }
  }

  // 3. 页数相关
  const pageKeys = [
    'PageCount',
    'pageCount',
    'Pages',
    'pages',
    'page_count',
    'pages_count',
    'NumberOfPages',
    'number_of_pages',
    'SlideCount',
    'slide_count',
    'SheetCount',
    'sheet_count',
    '页数'
  ]
  for (const k of pageKeys) {
    if (isValidValue(merged[k])) {
      result[k] = merged[k]
    }
  }

  // 4. 编码格式相关
  const codecKeys = [
    'CompressorID',
    'CompressorName',
    'VideoCodec',
    'videoCodec',
    'video_codec',
    'AudioCodec',
    'audioCodec',
    'audio_codec',
    'AudioFormat',
    'audio_format',
    'CodecID',
    'codecID',
    'codec_id',
    'Codec',
    'codec',
    'FourCC',
    'fourcc',
    'VideoFormat',
    'video_format',
    'Compressor',
    'Format',
    'format',
    'Compression',
    'compression',
    '编码',
    '编码格式'
  ]
  for (const k of codecKeys) {
    if (isValidValue(merged[k])) {
      result[k] = merged[k]
    }
  }

  // 5. 常见标量（作者、修改/创建时间等）
  const commonKeys = [
    'author',
    'Author',
    '作者',
    'artist',
    'Artist',
    '创作者',
    'title',
    'Title',
    'make',
    'Make',
    'model',
    'Model',
    'date_taken',
    'shooting_time',
    'create_date',
    'creation_time',
    'modify_date'
  ]
  for (const k of commonKeys) {
    if (isValidValue(merged[k])) {
      result[k] = merged[k]
    }
  }

  return result
}

const getPresetList = (): Array<{
  name: string
  template: string
  description: string
}> => [
  {
    name: `${t('文件类型')} + ${t('智能文件名')} + ${t('日期')}`,
    template: `[{TAG:${t('文件类型')}}]{SMART_NAME}_{MOD:YYYY-MM-DD}`,
    description: t('文件类型前置，后接智能文件名与修改日期')
  },
  {
    name: `${t('修改日期')} + ${t('智能文件名')}`,
    template: '{MOD:YYYY-MM-DD}_{SMART_NAME}',
    description: t('日期前缀，便于按时间排序')
  },
  {
    name: `${t('题材维度')} + ${t('智能文件名')}`,
    template: `[{TAG:${t('题材')}}]_{SMART_NAME}`,
    description: t('题材标签前置，强化分类属性')
  },
  {
    name: `${t('作者')} + ${t('智能文件名')}`,
    template: '[{AUTHOR}]_{SMART_NAME}',
    description: t('作者或创作者前置')
  },
  {
    name: `${t('智能文件名')} + ${t('分辨率')} + ${t('序号')}`,
    template: `{SMART_NAME}_<{META:${t('分辨率')}}>_({SEQ:01})`,
    description: t('多模态媒体专用命名')
  },
  {
    name: `${t('创建日期')} + ${t('原文件名')} + ${t('序号')}`,
    template: '{CRE:YYYY-MM-DD}_{ORIG_NAME}_({SEQ:001})',
    description: t('保留原文件名与三位序号')
  },
  {
    name: `${t('智能文件名')} + ${t('质量分')}`,
    template: '{SMART_NAME}_[Q{QUALITY_SCORE}]',
    description: t('标记 AI 质量评分')
  },
  {
    name: t('全维度属性组合'),
    template: `[{TAG:${t('题材')}}]_{SMART_NAME}_{MOD:YYYY-MM-DD}_({SEQ:01})`,
    description: t('题材、名称、日期与序号复合命名')
  }
]

export const PRESET_NAMING_TEMPLATES: any = new Proxy(getPresetList as any, {
  get(target, prop, receiver) {
    const list = getPresetList()
    if (prop in list) {
      const val = (list as any)[prop]
      return typeof val === 'function' ? val.bind(list) : val
    }
    return Reflect.get(target, prop, receiver)
  },
  apply(_target, _thisArg, _argArray) {
    return getPresetList()
  }
})
