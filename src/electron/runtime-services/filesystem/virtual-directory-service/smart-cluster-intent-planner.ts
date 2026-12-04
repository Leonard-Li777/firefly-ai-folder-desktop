import path from 'node:path'
import { getFileCategory, getFileCategoryDisplayName, SENTINEL_NAMES } from '@firefly/shared'
import { t } from '@app/languages'
import { parseCreatedYear } from '../../database/dao/canonical-dao'

/**
 * 智能聚类显式组织轴类型（V3 §4.3 8 轴注册表）。
 * - `file_type`：按文件类型/媒体类别分组
 * - `year`：按年份分组
 * - `year_month`：按年月分组
 * - `project`：按项目/所属业务主题分组
 * - `author`：按作者/创作者分组
 * - `location`：按地点/地理位置分组（需显式引导前置词）
 * - `color`：按颜色/主色调分组（需显式引导前置词）
 * - `language`：按语言/语种分组（需显式引导前置词）
 */
export type ClusterIntentAxis =
  'file_type' | 'year' | 'year_month' | 'project' | 'author' | 'location' | 'color' | 'language'

export type ClusterFilterCategory = 'document' | 'image' | 'video' | 'audio' | 'code'

/** V3 §4.3：三元组意图中的前置过滤条件 */
export interface ClusterIntentFilters {
  yearMin?: number
  yearMax?: number
  fileCategory?: ClusterFilterCategory
}

/** 解析后的智能聚类意图结构（三元组：{ filters, axes, residualTopic }） */
export interface ParsedClusterIntent {
  /** 前置过滤条件（如 2025 年后、仅文档） */
  filters: ClusterIntentFilters
  /** 是否包含至少一个前置过滤条件 */
  hasFilters: boolean
  /** 按提示词中出现先后顺序排列的显式组织轴（已去重） */
  axes: ClusterIntentAxis[]
  /** 剥离组织轴词与“按…归档/归类/整理”指令壳后的纯净语义主题词（透传给 Omni 编码） */
  residualTopic: string
  /** 是否命中至少一个显式组织轴 */
  hasExplicitAxes: boolean
}

/** 参与轴分组的文件基础信息 */
export interface IntentFileRecord {
  id: number
  fileFingerprint: string
  name: string
  rawName: string
  path: string
  createdAt?: string | number | null
  modifiedAt?: string | number | null
  author?: string | null
  fileGroup?: string | null
  language?: string | null
  location?: string | null
  color?: string | null
}

/**
 * 泛化停用父目录名（不可作为“项目名”直接分组，与文档感知短名父目录过滤保持一致口径）
 */
const GENERIC_PARENT_DIR_NAMES = new Set([
  'desktop',
  'downloads',
  'documents',
  'pictures',
  'photos',
  'images',
  'videos',
  'music',
  'audio',
  'files',
  'temp',
  'tmp',
  'misc',
  'other',
  'others',
  'new folder',
  'untitled',
  '桌面',
  '下载',
  '文档',
  '图片',
  '照片',
  '视频',
  '音乐',
  '新建文件夹',
  '未命名文件夹',
  '临时',
  '其他',
  '默认'
])

interface AxisPatternRule {
  axis: ClusterIntentAxis
  /** 按优先级匹配的词组正则（全局匹配以便提取最早出现位置） */
  regex: RegExp
  /** 仅在整句存在显式维度引导词（按/根据/依据/以/by）时生效的并列连词匹配正则 */
  chainedRegex?: RegExp
}

const AXIS_PATTERN_RULES: AxisPatternRule[] = [
  {
    axis: 'file_type',
    // 注意：仅匹配“文件类型/媒体类型/格式/扩展名”或独立出现的“类型”，
    // 不把“财务类型”这类「业务域+类型」复合词误判为 file_type（保留给残余主题词）
    regex:
      /(?:文件类型|媒体类型|文档类型|文件格式|文件类别|扩展名|拓展名|后缀名|后缀|格式|file\s*types?|media\s*types?|file\s*formats?|formats?|extensions?|categories?|category)/gi
  },
  {
    axis: 'year_month',
    regex: /(?:按年月|按月份|按月|年月|月份|by\s*month|year[\s_-]*month)/gi
  },
  {
    axis: 'year',
    regex: /(?:创建年份|拍摄年份|按年份|按年|年份|年代|时间|日期|years?|dates?|chronological)/gi
  },
  {
    axis: 'project',
    regex: /(?:所属项目|按项目|项目名|项目|工程|课题|projects?)/gi
  },
  {
    axis: 'author',
    regex: /(?:创作者|摄影师|演讲者|作者|艺人|歌手|authors?|creators?|artists?)/gi
  },
  // V3 §4.3 防误触门禁：color / language / location 必须带显式维度引导前置词
  // （或在整句已有显式维度引导词时通过并列连词挂载，如「按颜色和语言整理」），
  // 杜绝「Python 语言教程」「黑白照片」「北京旅游」被误判为显式轴
  {
    axis: 'color',
    regex:
      /(?:(?:按照|根据|依据|按|以)\s*(?:主色调|色调|颜色|色彩)|(?:by|sort\s+by|group\s+by|organize\s+by)\s+(?:main\s+)?(?:color|tone|palette)s?)/gi,
    chainedRegex:
      /(?:和|与|及|、|and|,)\s*(?:主色调|色调|颜色|色彩|(?:main\s+)?(?:color|tone|palette)s?)/gi
  },
  {
    axis: 'language',
    regex:
      /(?:(?:按照|根据|依据|按|以)\s*(?:语言|语种)|(?:by|sort\s+by|group\s+by|organize\s+by)\s+languages?)/gi,
    chainedRegex: /(?:和|与|及|、|and|,)\s*(?:语言|语种|languages?)/gi
  },
  {
    axis: 'location',
    regex:
      /(?:(?:按照|根据|依据|按|以)\s*(?:地理位置|地点|城市|地区|位置)|(?:by|sort\s+by|group\s+by|organize\s+by)\s+(?:location|city|place|region)s?)/gi,
    chainedRegex:
      /(?:和|与|及|、|and|,)\s*(?:地理位置|地点|城市|地区|位置|(?:location|city|place|region)s?)/gi
  }
]

/** 指令壳与连接虚词（用于清洗残余语义主题，避免“按…归档”稀释 Omni 文本向量） */
const INSTRUCTION_SHELL_REGEX =
  /(?:按照|根据|依据|把|只整理|仅整理|只要|仅看|按|以|进行|自动|智能|重新|快速|归档|归类|整理|分类|分组|划分|梳理|汇总|组织|目录|文件夹|以及|并且|还有|或者|然后|再|和|与|及|的|organize\s+by|group\s+by|sort\s+by|archive\s+by|categorize\s+by|only|by|and|then|with|into|files?|folders?)/gi

function extractIntentFilters(raw: string): { filters: ClusterIntentFilters; cleaned: string } {
  const filters: ClusterIntentFilters = {}
  let cleaned = raw

  // 1. 年份范围过滤：如 "2023-2025年" / "2025年后" / "2024年前" / "after 2025"
  const rangeMatch = cleaned.match(
    /(19[7-9]\d|20[0-3]\d)\s*(?:年)?\s*[-~至到]\s*(19[7-9]\d|20[0-3]\d)\s*(?:年)?/
  )
  if (rangeMatch) {
    const a = Number(rangeMatch[1])
    const b = Number(rangeMatch[2])
    filters.yearMin = Math.min(a, b)
    filters.yearMax = Math.max(a, b)
    cleaned = cleaned.replace(rangeMatch[0], ' ')
  } else {
    const afterMatch = cleaned.match(
      /(?:(19[7-9]\d|20[0-3]\d)\s*年?\s*(?:及以后|及以上|以后|之后|以来|后|起)|(?:after|since|from)\s+(19[7-9]\d|20[0-3]\d))/i
    )
    if (afterMatch) {
      filters.yearMin = Number(afterMatch[1] || afterMatch[2])
      cleaned = cleaned.replace(afterMatch[0], ' ')
    }
    const beforeMatch = cleaned.match(
      /(?:(19[7-9]\d|20[0-3]\d)\s*年?\s*(?:及以前|以前|之前|前)|(?:before|until)\s+(19[7-9]\d|20[0-3]\d))/i
    )
    if (beforeMatch) {
      filters.yearMax = Number(beforeMatch[1] || beforeMatch[2])
      cleaned = cleaned.replace(beforeMatch[0], ' ')
    }
  }

  // 2. 文件大类前置过滤（仅在带明确范围限定上下文或年份过滤时触发，避免把普通主题词误当作过滤条件）
  const hasScopeCue =
    filters.yearMin !== undefined ||
    filters.yearMax !== undefined ||
    /(?:把|只|仅|筛选|过滤|only\s+)/i.test(raw)
  if (hasScopeCue) {
    const categoryMatchers: Array<{ cat: ClusterFilterCategory; regex: RegExp }> = [
      { cat: 'document', regex: /(?:文档|documents?)(?!类型)/i },
      { cat: 'image', regex: /(?:图片|照片|images?|photos?)/i },
      { cat: 'video', regex: /(?:视频|videos?)/i },
      { cat: 'audio', regex: /(?:音频|音乐|audio|music)/i },
      { cat: 'code', regex: /(?:源代码|代码|source\s*code|code\s*files?)/i }
    ]
    for (const m of categoryMatchers) {
      if (m.regex.test(cleaned)) {
        filters.fileCategory = m.cat
        cleaned = cleaned.replace(m.regex, ' ')
        break
      }
    }
  }

  return { filters, cleaned }
}

/**
 * 解析智能聚类自然语言提示词中的三元组：{ filters, axes, residualTopic }。
 *
 * 示例：
 * - `"按项目与文件类型归档"` -> `{ filters: {}, axes: ['project', 'file_type'], residualTopic: '' }`
 * - `"把 2025 年后的文档按作者整理"` -> `{ filters: { yearMin: 2025, fileCategory: 'document' }, axes: ['author'], residualTopic: '' }`
 * - `"Python 语言教程"` -> `{ filters: {}, axes: [], residualTopic: 'Python 语言教程' }`
 */
export function parseSmartClusterIntent(prompt?: string): ParsedClusterIntent {
  const raw = (prompt || '').trim()
  if (!raw) {
    return { filters: {}, hasFilters: false, axes: [], residualTopic: '', hasExplicitAxes: false }
  }

  const { filters, cleaned: afterFilter } = extractIntentFilters(raw)
  const hasFilters =
    filters.yearMin !== undefined ||
    filters.yearMax !== undefined ||
    filters.fileCategory !== undefined

  const hasLeadingDimensionCue =
    /(?:按照|根据|依据|按|以|\bby\b|\bsort\s+by\b|\bgroup\s+by\b|\borganize\s+by\b)/i.test(
      afterFilter
    )
  const hits: Array<{ axis: ClusterIntentAxis; index: number }> = []
  let stripped = afterFilter

  for (const rule of AXIS_PATTERN_RULES) {
    rule.regex.lastIndex = 0
    const firstMatch = rule.regex.exec(stripped)
    if (firstMatch) {
      hits.push({ axis: rule.axis, index: firstMatch.index })
      stripped = stripped.replace(rule.regex, ' ')
      continue
    }
    if (hasLeadingDimensionCue && rule.chainedRegex) {
      rule.chainedRegex.lastIndex = 0
      const chainedMatch = rule.chainedRegex.exec(stripped)
      if (chainedMatch) {
        hits.push({ axis: rule.axis, index: chainedMatch.index })
        stripped = stripped.replace(rule.chainedRegex, ' ')
      }
    }
  }

  hits.sort((a, b) => a.index - b.index)
  const axes = hits.map(h => h.axis)

  const residualTopic = stripped
    .replace(INSTRUCTION_SHELL_REGEX, ' ')
    .replace(/[，,、。；;：:/\\|()（）\[\]【】\-—_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  return {
    filters,
    hasFilters,
    axes,
    residualTopic,
    hasExplicitAxes: axes.length > 0
  }
}

/** 从文件名中兜底提取 4 位合法年份（兼容 YYYY-MM-DD 与 YYYYMMDD，如 IMG_20141213_160659.jpg -> 2014） */
function extractYearFromFilename(name: string): number | null {
  const match = (name || '').match(
    /(?:^|[^0-9])(19[7-9]\d|20[0-3]\d)(?:(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?=[^0-9]|$)|[^0-9]|$)/
  )
  if (!match) return null
  const y = Number(match[1])
  return y >= 1970 && y <= 2039 ? y : null
}

function extractYearMonth(file: IntentFileRecord): string | null {
  const candidates = [file.createdAt, file.modifiedAt]
  for (const raw of candidates) {
    if (!raw) continue
    const d = typeof raw === 'number' ? new Date(raw) : new Date(String(raw))
    if (!Number.isNaN(d.getTime())) {
      const y = d.getFullYear()
      if (y >= 1970 && y <= 2039) {
        const m = String(d.getMonth() + 1).padStart(2, '0')
        return `${y}-${m}`
      }
    }
  }
  const fnMatch = (file.rawName || file.name || '').match(
    /(?:^|[^0-9])(19[7-9]\d|20[0-3]\d)[-._]?(0[1-9]|1[0-2])(?:[^0-9]|$)/
  )
  if (fnMatch) {
    return `${fnMatch[1]}-${fnMatch[2]}`
  }
  return null
}

function resolveFileYear(file: IntentFileRecord): number | null {
  return (
    parseCreatedYear(file.createdAt) ??
    extractYearFromFilename(file.rawName || file.name) ??
    parseCreatedYear(file.modifiedAt)
  )
}

function normalizeFilterCategory(file: IntentFileRecord): ClusterFilterCategory | 'other' {
  const raw = (
    file.fileGroup ||
    getFileCategory(file.rawName || file.name || file.path) ||
    ''
  ).toLowerCase()
  if (['document', 'text', 'ebook', 'pdf', 'office'].includes(raw)) return 'document'
  if (['image', 'photo', 'picture', 'comic'].includes(raw)) return 'image'
  if (['video', 'movie'].includes(raw)) return 'video'
  if (['audio', 'music'].includes(raw)) return 'audio'
  if (['code', 'source_code', 'script'].includes(raw)) return 'code'
  return 'other'
}

export function matchesIntentFilters(
  file: IntentFileRecord,
  filters: ClusterIntentFilters
): boolean {
  if (filters.yearMin !== undefined || filters.yearMax !== undefined) {
    const y = resolveFileYear(file)
    if (y === null) return false
    if (filters.yearMin !== undefined && y < filters.yearMin) return false
    if (filters.yearMax !== undefined && y > filters.yearMax) return false
  }
  if (filters.fileCategory) {
    if (normalizeFilterCategory(file) !== filters.fileCategory) return false
  }
  return true
}

/**
 * 解析单份文件在显式硬轴上的分组目录名（全量动态 t(...) 本地化，零硬编码中文桶名）。
 */
export function resolveHardAxisBucket(
  axis: Exclude<ClusterIntentAxis, 'project'>,
  file: IntentFileRecord
): string {
  if (axis === 'file_type') {
    const label = getFileCategoryDisplayName(file.rawName || file.name || file.path)
    return label || SENTINEL_NAMES.UNCLASSIFIED
  }
  if (axis === 'year') {
    const year = resolveFileYear(file)
    return year ? t('{year}年', { year }) : t('未知年份')
  }
  if (axis === 'year_month') {
    return extractYearMonth(file) || t('未知月份')
  }
  if (axis === 'author') {
    const author = (file.author || '').trim()
    return author || t('未知作者')
  }
  if (axis === 'location') {
    const loc = (file.location || '').trim()
    return loc || t('未知地点')
  }
  if (axis === 'color') {
    const color = (file.color || '').trim()
    return color || t('未知色调')
  }
  if (axis === 'language') {
    const lang = (file.language || '').trim()
    return lang || t('未知语言')
  }
  return SENTINEL_NAMES.UNCLASSIFIED
}

/**
 * 尝试从文件物理路径提取有意义的“项目/所属子目录”分组。
 * 仅当存在至少 2 个不同且非泛化的有效父目录名时才返回分组映射；
 * 若所有文件平铺在同一个目录下（或目录名均属泛化停用词），返回 `null` 交由 Omni HAC 语义聚类切分项目簇。
 */
export function tryResolveProjectBucketsFromPaths(
  files: IntentFileRecord[]
): Map<string, IntentFileRecord[]> | null {
  if (files.length < 2) return null

  const parentNames = files.map(f => {
    const dir = path.dirname(f.path || '')
    const base = path.basename(dir).trim()
    return base
  })

  const uniqueValid = new Set(
    parentNames.filter(name => {
      if (!name || name.length < 2) return false
      return !GENERIC_PARENT_DIR_NAMES.has(name.toLowerCase())
    })
  )

  if (uniqueValid.size < 2) {
    return null
  }

  const buckets = new Map<string, IntentFileRecord[]>()
  for (let i = 0; i < files.length; i++) {
    const pName = parentNames[i]
    const bucketKey = uniqueValid.has(pName) ? pName : t('其他项目')
    const list = buckets.get(bucketKey) || []
    list.push(files[i])
    buckets.set(bucketKey, list)
  }
  return buckets
}

/**
 * 将按显式轴切分出的分组收敛在配额内（按文件数降序保留前 maxBuckets-1 组，长尾并入“其他”）。
 */
export function enforceAxisBucketQuota<T>(
  buckets: Map<string, T[]>,
  maxBuckets: number,
  overflowLabel = t('其他')
): Array<[string, T[]]> {
  const entries = Array.from(buckets.entries()).sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])
  )
  if (maxBuckets <= 0 || entries.length <= maxBuckets) {
    return entries
  }
  if (maxBuckets === 1) {
    const merged: T[] = []
    for (const [, items] of entries) {
      merged.push(...items)
    }
    return [[entries[0][0], merged]]
  }
  const keepCount = Math.max(1, maxBuckets - 1)
  const kept = entries.slice(0, keepCount)
  const overflowItems: T[] = []
  for (const [, items] of entries.slice(keepCount)) {
    overflowItems.push(...items)
  }
  if (overflowItems.length > 0) {
    const existingOverflow = kept.find(([k]) => k === overflowLabel)
    if (existingOverflow) {
      existingOverflow[1].push(...overflowItems)
    } else {
      kept.push([overflowLabel, overflowItems])
    }
  }
  return kept
}

/** Omni HAC 单次调用返回的子集簇契约（解耦 planner 与 omniService 具体实现，便于单测） */
export interface IntentHacClusterGroup {
  fingerprints: string[]
  folderName?: string
  path?: string[]
}

export interface IntentHacResult {
  clusters: IntentHacClusterGroup[]
  unclassifiedFiles?: string[]
  otherFiles?: string[]
  durationMs?: number
}

export interface BuildIntentAxisTreeParams {
  intent: ParsedClusterIntent
  files: IntentFileRecord[]
  maxDepth: number
  maxRootDirectories: number
  maxSubdirectories: number
  runHacOnFingerprints: (
    fingerprints: string[],
    hacPrompt: string | undefined,
    hacMaxDepth: number,
    hacMaxRoots: number
  ) => Promise<IntentHacResult | null>
}

export interface IntentTreeNode {
  id: string
  name: string
  parent: string
  subdirectories: IntentTreeNode[]
  files: Array<{
    id: number
    fileId: number
    name: string
    smartName: string
    path: string
    originalPath: string
  }>
  fileCount: number
}

function toNodeFiles(files: IntentFileRecord[]): IntentTreeNode['files'] {
  return files.map(f => ({
    id: f.id,
    fileId: f.id,
    name: f.name,
    smartName: f.name,
    path: f.path,
    originalPath: f.path
  }))
}

function rollupNodeCounts(node: IntentTreeNode): number {
  let count = node.files.length
  for (const sub of node.subdirectories) {
    count += rollupNodeCounts(sub)
  }
  node.fileCount = count
  return count
}

/**
 * 基于已解析的显式组织轴 + 簇内 Omni HAC 混合编排多级目录树。
 *
 * 编排规则：
 * - 硬轴（`file_type` / `year` / `author`）：直接按文件事实元数据稳定分组；
 * - 项目轴（`project`）：优先取有效物理父目录名（≥2 个非泛化目录），平铺目录则委托 Omni HAC 切分语义项目簇；
 * - 显式轴耗尽后若仍有剩余深度且存在残余语义主题词（如“按年份与财务类型归类”中的“财务类型”），
 *   在各分支内以纯净主题词调用 Omni HAC 细分下级目录。
 */
export async function buildIntentAxisDirectoryTree(params: BuildIntentAxisTreeParams): Promise<{
  directories: IntentTreeNode[]
  clusterCount: number
  durationMs: number
  filterZeroHit?: boolean
  summaryOverride?: string
}> {
  const startMs = Date.now()
  const { intent, files, runHacOnFingerprints } = params
  // 子目录数上限 <= 1（含 0）代表「仅一级」平铺，必须与 Rust 引擎一致将有效深度压平至 1，
  // 禁止使用 `|| 12` 把合法的 0 误判为缺省值。
  const rawMaxSubdirs =
    typeof params.maxSubdirectories === 'number' && Number.isFinite(params.maxSubdirectories)
      ? Math.max(0, Math.floor(params.maxSubdirectories))
      : 12
  const isFlatBySubdir = rawMaxSubdirs <= 1
  const rawMaxDepth =
    typeof params.maxDepth === 'number' && Number.isFinite(params.maxDepth)
      ? Math.max(1, Math.min(Math.floor(params.maxDepth), 10))
      : 3
  const effectiveMaxDepth = isFlatBySubdir ? 1 : rawMaxDepth
  const maxRoots =
    typeof params.maxRootDirectories === 'number' && Number.isFinite(params.maxRootDirectories)
      ? Math.max(1, Math.floor(params.maxRootDirectories))
      : 20
  const maxSubdirs = isFlatBySubdir ? 0 : rawMaxSubdirs

  let leafDirectoryCount = 0

  const mountHacSubtree = async (
    bucketFiles: IntentFileRecord[],
    parentId: string,
    remainingDepth: number,
    quota: number
  ): Promise<{ subdirs: IntentTreeNode[]; directFiles: IntentTreeNode['files'] }> => {
    const fps = Array.from(new Set(bucketFiles.map(f => f.fileFingerprint).filter(Boolean)))
    if (fps.length < 2 || remainingDepth < 1) {
      return { subdirs: [], directFiles: toNodeFiles(bucketFiles) }
    }

    const hacRes = await runHacOnFingerprints(
      fps,
      intent.residualTopic || undefined,
      remainingDepth,
      quota
    )
    if (!hacRes || !hacRes.clusters || hacRes.clusters.length === 0) {
      return { subdirs: [], directFiles: toNodeFiles(bucketFiles) }
    }

    const byFp = new Map<string, IntentFileRecord[]>()
    for (const f of bucketFiles) {
      const arr = byFp.get(f.fileFingerprint) || []
      arr.push(f)
      byFp.set(f.fileFingerprint, arr)
    }

    const usedFps = new Set<string>()
    const rootChildrenMap = new Map<string, IntentTreeNode>()

    const cleanSeg = (v: unknown) =>
      typeof v === 'string'
        ? v
            .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, '')
            .replace(/[\\/]+/g, ' ')
            .trim()
        : ''

    const normalizeSeg = (raw: string) =>
      !raw || raw === '__UNCLASSIFIED__' || raw.startsWith('__fallback_') ? t('其他') : raw

    for (const cluster of hacRes.clusters) {
      const matchedFiles: IntentFileRecord[] = []
      for (const fp of cluster.fingerprints) {
        if (usedFps.has(fp)) continue
        usedFps.add(fp)
        const list = byFp.get(fp)
        if (list) matchedFiles.push(...list)
      }
      if (matchedFiles.length === 0) continue

      // 保留 Omni 返回的多级路径（截断至 remainingDepth），避免把 3+ 级结果强行压平为单级
      const rawSegs = (cluster.path || [])
        .map(cleanSeg)
        .filter(Boolean)
        .map(normalizeSeg)
        .slice(0, Math.max(1, remainingDepth))
      const segs = rawSegs.length > 0 ? rawSegs : [normalizeSeg(cleanSeg(cluster.folderName) || '')]

      let currentMap = rootChildrenMap
      let currentParentId = parentId
      let targetNode: IntentTreeNode | null = null

      for (let i = 0; i < segs.length; i++) {
        const segName = segs[i]
        const nodeId = currentParentId ? `${currentParentId}/${segName}` : segName
        let node = currentMap.get(segName)
        if (!node) {
          node = {
            id: nodeId,
            name: segName,
            parent: currentParentId,
            subdirectories: [],
            files: [],
            fileCount: 0
          }
          currentMap.set(segName, node)
        }
        targetNode = node
        currentParentId = nodeId
        if (i < segs.length - 1) {
          // 为下一层建立临时查找表
          const nextMap = new Map<string, IntentTreeNode>()
          for (const child of node.subdirectories) {
            nextMap.set(child.name, child)
          }
          // 若新建子节点需同步回 node.subdirectories
          const nextSeg = segs[i + 1]
          if (!nextMap.has(nextSeg)) {
            const childNode: IntentTreeNode = {
              id: `${nodeId}/${nextSeg}`,
              name: nextSeg,
              parent: nodeId,
              subdirectories: [],
              files: [],
              fileCount: 0
            }
            node.subdirectories.push(childNode)
            nextMap.set(nextSeg, childNode)
          }
          currentMap = nextMap
        }
      }

      if (targetNode) {
        targetNode.files.push(...toNodeFiles(matchedFiles))
      }
    }

    const collectAllFiles = (node: IntentTreeNode): IntentTreeNode['files'] => {
      const acc = [...node.files]
      for (const child of node.subdirectories) {
        acc.push(...collectAllFiles(child))
      }
      return acc
    }

    const enforceTreeSubdirQuota = (
      nodes: IntentTreeNode[],
      limit: number,
      pId: string
    ): IntentTreeNode[] => {
      for (const n of nodes) {
        if (n.subdirectories.length > 0) {
          n.subdirectories = enforceTreeSubdirQuota(n.subdirectories, maxSubdirs, n.id)
        }
        rollupNodeCounts(n)
      }
      if (limit <= 0 || nodes.length <= limit) {
        return nodes
      }
      const sorted = [...nodes].sort(
        (a, b) => b.fileCount - a.fileCount || a.name.localeCompare(b.name)
      )
      if (limit === 1) {
        const mergedFiles = sorted.flatMap(collectAllFiles)
        const primary = sorted[0]
        return [
          {
            id: primary.id,
            name: primary.name,
            parent: pId,
            subdirectories: [],
            files: mergedFiles,
            fileCount: mergedFiles.length
          }
        ]
      }
      const kept = sorted.slice(0, limit - 1)
      const overflowFiles = sorted.slice(limit - 1).flatMap(collectAllFiles)
      if (overflowFiles.length > 0) {
        const otherLabel = t('其他')
        const existingOther = kept.find(n => n.name === otherLabel)
        if (existingOther) {
          existingOther.files.push(...overflowFiles)
          rollupNodeCounts(existingOther)
        } else {
          kept.push({
            id: pId ? `${pId}/${otherLabel}` : otherLabel,
            name: otherLabel,
            parent: pId,
            subdirectories: [],
            files: overflowFiles,
            fileCount: overflowFiles.length
          })
        }
      }
      return kept
    }

    const subdirs = enforceTreeSubdirQuota(Array.from(rootChildrenMap.values()), quota, parentId)
    const countLeaves = (nodes: IntentTreeNode[]): number => {
      let c = 0
      for (const n of nodes) {
        if (n.subdirectories.length === 0) c += 1
        else c += countLeaves(n.subdirectories)
      }
      return c
    }
    leafDirectoryCount += countLeaves(subdirs)

    // 剩余未归入任何簇的文件：非根层级直接挂在当前父目录下（严禁派生嵌套「未归类」子目录）；仅根目录允许生成唯一「未归类」
    const leftoverFiles = bucketFiles.filter(f => !usedFps.has(f.fileFingerprint))
    if (leftoverFiles.length > 0) {
      if (subdirs.length > 0) {
        if (parentId) {
          return { subdirs, directFiles: toNodeFiles(leftoverFiles) }
        }
        subdirs.push({
          id: '__unclassified__',
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: '',
          subdirectories: [],
          files: toNodeFiles(leftoverFiles),
          fileCount: leftoverFiles.length
        })
      } else {
        return { subdirs: [], directFiles: toNodeFiles(bucketFiles) }
      }
    }

    return { subdirs, directFiles: [] }
  }

  const buildLevel = async (
    levelFiles: IntentFileRecord[],
    remainingAxes: ClusterIntentAxis[],
    depth: number,
    parentId: string
  ): Promise<IntentTreeNode[]> => {
    if (levelFiles.length === 0 || remainingAxes.length === 0) {
      return []
    }

    const [axis, ...restAxes] = remainingAxes
    const quota = depth === 0 ? maxRoots : maxSubdirs

    let rawBuckets: Map<string, IntentFileRecord[]> | null = null
    if (axis === 'project') {
      rawBuckets = tryResolveProjectBucketsFromPaths(levelFiles)
      if (!rawBuckets) {
        // 文件平铺在同一目录，委托 Omni HAC 按语义主题切分项目簇
        const fps = Array.from(new Set(levelFiles.map(f => f.fileFingerprint).filter(Boolean)))
        const hacRes =
          fps.length >= 2
            ? await runHacOnFingerprints(fps, intent.residualTopic || undefined, 1, quota)
            : null
        rawBuckets = new Map<string, IntentFileRecord[]>()
        if (hacRes && hacRes.clusters && hacRes.clusters.length > 0) {
          const byFp = new Map<string, IntentFileRecord[]>()
          for (const f of levelFiles) {
            const arr = byFp.get(f.fileFingerprint) || []
            arr.push(f)
            byFp.set(f.fileFingerprint, arr)
          }
          const assigned = new Set<string>()
          for (const cluster of hacRes.clusters) {
            const name =
              (cluster.path && cluster.path.filter(Boolean)[0]) ||
              cluster.folderName ||
              t('其他项目')
            const bucket = rawBuckets.get(name) || []
            for (const fp of cluster.fingerprints) {
              if (assigned.has(fp)) continue
              assigned.add(fp)
              const list = byFp.get(fp)
              if (list) bucket.push(...list)
            }
            if (bucket.length > 0) rawBuckets.set(name, bucket)
          }
          const leftovers = levelFiles.filter(f => !assigned.has(f.fileFingerprint))
          if (leftovers.length > 0) {
            const existing = rawBuckets.get(SENTINEL_NAMES.UNCLASSIFIED) || []
            existing.push(...leftovers)
            rawBuckets.set(SENTINEL_NAMES.UNCLASSIFIED, existing)
          }
        } else {
          rawBuckets.set(t('默认项目'), [...levelFiles])
        }
      }
    } else {
      rawBuckets = new Map<string, IntentFileRecord[]>()
      for (const f of levelFiles) {
        const key = resolveHardAxisBucket(axis, f)
        const arr = rawBuckets.get(key) || []
        arr.push(f)
        rawBuckets.set(key, arr)
      }
    }

    const bounded = enforceAxisBucketQuota(rawBuckets, quota)
    const nodes: IntentTreeNode[] = []

    for (const [bucketName, bucketFiles] of bounded) {
      const nodeId = parentId ? `${parentId}/${bucketName}` : bucketName
      const node: IntentTreeNode = {
        id: nodeId,
        name: bucketName,
        parent: parentId,
        subdirectories: [],
        files: [],
        fileCount: 0
      }

      if (restAxes.length > 0 && depth + 1 < effectiveMaxDepth) {
        node.subdirectories = await buildLevel(bucketFiles, restAxes, depth + 1, nodeId)
        if (node.subdirectories.length === 0) {
          node.files = toNodeFiles(bucketFiles)
          leafDirectoryCount += 1
        }
      } else if (
        restAxes.length === 0 &&
        depth + 1 < effectiveMaxDepth &&
        Boolean(intent.residualTopic) &&
        bucketFiles.length >= 4
      ) {
        const { subdirs, directFiles } = await mountHacSubtree(
          bucketFiles,
          nodeId,
          effectiveMaxDepth - depth - 1,
          maxSubdirs
        )
        node.subdirectories = subdirs
        node.files = directFiles
        if (subdirs.length === 0) {
          leafDirectoryCount += 1
        }
      } else {
        node.files = toNodeFiles(bucketFiles)
        leafDirectoryCount += 1
      }

      rollupNodeCounts(node)
      nodes.push(node)
    }

    return nodes
  }

  // V3 §4.3：前置过滤器（聚焦分区置顶 + 其余文件同级保留，100% 守恒；0 命中返回明确大白话提示）
  if (intent.hasFilters) {
    const matchedFiles = files.filter(f => matchesIntentFilters(f, intent.filters))
    const unmatchedFiles = files.filter(f => !matchesIntentFilters(f, intent.filters))

    if (matchedFiles.length === 0) {
      const allNode: IntentTreeNode = {
        id: '__all_files__',
        name: t('全部文件'),
        parent: '',
        subdirectories: [],
        files: toNodeFiles(files),
        fileCount: files.length
      }
      return {
        directories: [allNode],
        clusterCount: 1,
        durationMs: Date.now() - startMs,
        filterZeroHit: true,
        summaryOverride: t('未找到符合条件的文件，已保留全部 {count} 个文件供查看', {
          count: files.length
        })
      }
    }

    let focusedDirs: IntentTreeNode[]
    if (intent.axes.length > 0) {
      focusedDirs = await buildLevel(matchedFiles, intent.axes, 0, '')
    } else {
      const { subdirs, directFiles } = await mountHacSubtree(
        matchedFiles,
        '',
        effectiveMaxDepth,
        maxRoots
      )
      focusedDirs =
        subdirs.length > 0
          ? subdirs
          : [
              {
                id: '__focused_scope__',
                name: t('筛选结果'),
                parent: '',
                subdirectories: [],
                files: directFiles,
                fileCount: directFiles.length
              }
            ]
    }

    if (unmatchedFiles.length > 0) {
      focusedDirs.push({
        id: '__other_scope__',
        name: t('其余文件'),
        parent: '',
        subdirectories: [],
        files: toNodeFiles(unmatchedFiles),
        fileCount: unmatchedFiles.length
      })
    }

    return {
      directories: focusedDirs,
      clusterCount: Math.max(leafDirectoryCount, focusedDirs.length),
      durationMs: Date.now() - startMs
    }
  }

  const directories = await buildLevel(files, intent.axes, 0, '')
  return {
    directories,
    clusterCount: Math.max(leafDirectoryCount, directories.length),
    durationMs: Date.now() - startMs
  }
}
