import path from 'node:path'
import { getFileCategoryDisplayName, SENTINEL_NAMES } from '@firefly/shared'
import { parseCreatedYear } from '../../database/dao/canonical-dao'

/**
 * 智能聚类显式组织轴类型（由自然语言整理意图解析得到）。
 * - `file_type`：按文件类型/媒体类别分组（如图片、文档、音频、视频、代码等）
 * - `year`：按年份分组（`created_at` / `modified_at` / 文件名日期）
 * - `project`：按项目/所属业务主题分组（优先取有意义的归属子目录名，平铺文件时交由端侧 HAC 聚类）
 * - `author`：按作者/创作者分组
 */
export type ClusterIntentAxis = 'file_type' | 'year' | 'project' | 'author'

/** 解析后的智能聚类意图结构 */
export interface ParsedClusterIntent {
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
  }
]

/** 指令壳与连接虚词（用于清洗残余语义主题，避免“按…归档”稀释 Omni 文本向量） */
const INSTRUCTION_SHELL_REGEX =
  /(?:按照|根据|依据|按|以|进行|自动|智能|重新|快速|归档|归类|整理|分类|分组|划分|梳理|汇总|组织|目录|文件夹|以及|并且|还有|或者|然后|再|和|与|及|的|organize\s+by|group\s+by|sort\s+by|archive\s+by|categorize\s+by|by|and|then|with|into|files?|folders?)/gi

/**
 * 解析智能聚类自然语言提示词中的显式组织轴与残余语义主题。
 *
 * 示例：
 * - `"按项目与文件类型归档"` -> `{ axes: ['project', 'file_type'], residualTopic: '', hasExplicitAxes: true }`
 * - `"按年份与财务类型归类"` -> `{ axes: ['year'], residualTopic: '财务类型', hasExplicitAxes: true }`
 * - `"个人学习与技术笔记"` -> `{ axes: [], residualTopic: '个人学习 技术笔记', hasExplicitAxes: false }`
 */
export function parseSmartClusterIntent(prompt?: string): ParsedClusterIntent {
  const raw = (prompt || '').trim()
  if (!raw) {
    return { axes: [], residualTopic: '', hasExplicitAxes: false }
  }

  const hits: Array<{ axis: ClusterIntentAxis; index: number }> = []
  let stripped = raw

  for (const rule of AXIS_PATTERN_RULES) {
    rule.regex.lastIndex = 0
    const firstMatch = rule.regex.exec(raw)
    if (firstMatch) {
      hits.push({ axis: rule.axis, index: firstMatch.index })
      stripped = stripped.replace(rule.regex, ' ')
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

/**
 * 解析单份文件在显式硬轴（`file_type` / `year` / `author`）上的分组目录名。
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
    const year =
      parseCreatedYear(file.createdAt) ??
      extractYearFromFilename(file.rawName || file.name) ??
      parseCreatedYear(file.modifiedAt)
    return year ? `${year}年` : '未知年份'
  }
  if (axis === 'author') {
    const author = (file.author || '').trim()
    return author || '未知作者'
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
    const bucketKey = uniqueValid.has(pName) ? pName : '其他项目'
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
  overflowLabel = '其他'
): Array<[string, T[]]> {
  const entries = Array.from(buckets.entries()).sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])
  )
  if (maxBuckets < 2 || entries.length <= maxBuckets) {
    return entries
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
export async function buildIntentAxisDirectoryTree(
  params: BuildIntentAxisTreeParams
): Promise<{ directories: IntentTreeNode[]; clusterCount: number; durationMs: number }> {
  const startMs = Date.now()
  const { intent, files, runHacOnFingerprints } = params
  const effectiveMaxDepth = Math.max(1, Math.min(params.maxDepth || 3, 6))
  const maxRoots = Math.max(2, params.maxRootDirectories || 20)
  const maxSubdirs = Math.max(2, params.maxSubdirectories || 12)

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
    const subdirs: IntentTreeNode[] = []
    const seenNames = new Set<string>()

    for (const cluster of hacRes.clusters) {
      const rawName =
        (cluster.path && cluster.path.filter(Boolean)[0]) ||
        cluster.folderName ||
        '其他'
      let dirName = rawName
      let ordinal = 2
      while (seenNames.has(dirName)) {
        dirName = `${rawName} (${ordinal})`
        ordinal += 1
      }
      seenNames.add(dirName)

      const matchedFiles: IntentFileRecord[] = []
      for (const fp of cluster.fingerprints) {
        if (usedFps.has(fp)) continue
        usedFps.add(fp)
        const list = byFp.get(fp)
        if (list) matchedFiles.push(...list)
      }
      if (matchedFiles.length === 0) continue

      const nodeId = parentId ? `${parentId}/${dirName}` : dirName
      leafDirectoryCount += 1
      subdirs.push({
        id: nodeId,
        name: dirName,
        parent: parentId,
        subdirectories: [],
        files: toNodeFiles(matchedFiles),
        fileCount: matchedFiles.length
      })
    }

    // 剩余未归入任何簇的文件收拢至本层“未归类”或直接挂回
    const leftoverFiles = bucketFiles.filter(f => !usedFps.has(f.fileFingerprint))
    if (leftoverFiles.length > 0) {
      if (subdirs.length > 0) {
        const unclassId = parentId
          ? `${parentId}/${SENTINEL_NAMES.UNCLASSIFIED}`
          : '__unclassified__'
        subdirs.push({
          id: unclassId,
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: parentId,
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
              '其他项目'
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
          rawBuckets.set('默认项目', [...levelFiles])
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

  const directories = await buildLevel(files, intent.axes, 0, '')
  return {
    directories,
    clusterCount: Math.max(leafDirectoryCount, directories.length),
    durationMs: Date.now() - startMs
  }
}
