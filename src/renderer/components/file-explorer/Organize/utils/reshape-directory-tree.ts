import { VirtualDirectoryNode } from '@firefly/types'
import { SENTINEL_NAMES } from '@firefly/shared'
import { isUnclassifiedNodeName } from './helpers'

export interface FilePathMatchItem {
  path: string
  score: number
  /** 是否为叶子目录（供前端在实时阈值 y 上执行叶子优先两阶段路由） */
  isLeaf?: boolean
}

export interface ReshapeOptions {
  baseTreeOutline: VirtualDirectoryNode[]
  rawMatches: Record<number | string, FilePathMatchItem[]>
  filesMap: Record<number | string, any>
  y: number // 及格线阈值 [0.05, 0.90]，默认 0.40
  n: number // 多目录归属上限 [1, 5]，默认 1
  userPinnedFileMap?: Map<number | string, string[]> // 用户手动微调指定路径映射（锁定保护，最高优）
  rescuePinnedFileMap?: Map<string, string[]> // AI 找补归类受保护映射（次优，低于用户手拖、高于余弦得分）
  /** 增量整理场景：各规范化目录路径下需无损保留的历史已归类文件 */
  preservedExistingFilesByPath?: Record<string, any[]>
  fallbackToTop1IfEmpty?: boolean // 当全量或单文件按 y 过滤不及格时，是否将具备物理底限（>=0.05）的 Top-1 作为保底归类（默认 false）
  /** 低置信区歧义拒识上限（默认 0.58；仅 clampedN === 1 且 top1 < 上限时生效） */
  ambiguityConfidenceCeiling?: number
  /** 低置信区 Top1 与同阶段有效 Top2 的最小领先差值（默认 0.03；设为 0 可关闭） */
  ambiguityMargin?: number
}

export interface ReshapeResult {
  tree: VirtualDirectoryNode[]
  unclassifiedCount: number
}

/** 路径规范化函数：统一转为斜杠并去除首尾空斜杠（仅用于虚拟目录逻辑路径 relative_path） */
export function normalizePathKey(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim()
}

/** 提取文件唯一标识（严格包含原生物理路径，防跨目录同名文件蒸发） */
function getFileDedupKey(file: any): string {
  if (!file) return ''
  const rawPath = file.originalPath || file.filePath || file.path || file.relativePath || ''
  const idPart = file.id != null ? String(file.id) : file.fileId != null ? String(file.fileId) : ''
  if (idPart && rawPath) return `${idPart}::${rawPath}`
  if (idPart) return `id::${idPart}`
  if (rawPath) return `path::${rawPath}`
  return `name::${file.name || ''}`
}

/** 从目录树递归抽取所有非未归类节点的历史已归类文件快照（供增量整理无损保留） */
export function extractExistingFilesByPath(
  nodes: VirtualDirectoryNode[],
  parentPath = ''
): Record<string, any[]> {
  const result: Record<string, any[]> = {}
  const walk = (list: VirtualDirectoryNode[], prefix: string) => {
    if (!Array.isArray(list)) return
    for (const node of list) {
      if (!node || isUnclassifiedNodeName(node.name)) continue
      const currentPath = prefix ? `${prefix}/${node.name}` : node.name
      const key = normalizePathKey(currentPath)
      if (Array.isArray(node.files) && node.files.length > 0) {
        result[key] = [...node.files]
      }
      if (Array.isArray(node.subdirectories) && node.subdirectories.length > 0) {
        walk(node.subdirectories, currentPath)
      }
    }
  }
  walk(nodes, parentPath)
  return result
}

/** 判定两条规范化路径是否互为祖先/子孙关系（严格斜杠边界） */
function isAncestorOrDescendant(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

/**
 * 祖先/子孙互斥去重（已按得分降序排列；同分优先更深层路径）
 */
function deduplicateAncestorPaths(sortedCandidates: FilePathMatchItem[]): FilePathMatchItem[] {
  const ordered = sortedCandidates.slice().sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const depthA = normalizePathKey(a.path).split('/').length
    const depthB = normalizePathKey(b.path).split('/').length
    return depthB - depthA
  })
  const selected: FilePathMatchItem[] = []
  const selectedNorms: string[] = []
  for (const item of ordered) {
    const norm = normalizePathKey(item.path)
    if (!norm) continue
    if (selectedNorms.some(existing => isAncestorOrDescendant(existing, norm))) {
      continue
    }
    selected.push(item)
    selectedNorms.push(norm)
  }
  return selected
}

/** 纯前端内存重塑算法：毫秒级根据及格线 y 与归属上限 n 重新组织目录树 */
export function reshapeDirectoryTree(options: ReshapeOptions): ReshapeResult {
  const {
    baseTreeOutline,
    rawMatches = {},
    filesMap = {},
    y = 0.4,
    n = 1,
    userPinnedFileMap,
    rescuePinnedFileMap,
    preservedExistingFilesByPath,
    fallbackToTop1IfEmpty = false,
    ambiguityConfidenceCeiling = 0.58,
    ambiguityMargin = 0.03
  } = options

  // 1. 约束 y 与 n 在合法区间，并计算低置信平滑 Margin 门禁间隔
  const clampedY = Math.max(0.05, Math.min(0.9, y))
  const clampedN = Math.max(1, Math.min(5, Math.floor(n)))
  const marginRamp = Math.max(0, Math.min(1, (clampedY - 0.2) / 0.2))
  const effectiveMargin = ambiguityMargin > 0 ? ambiguityMargin * marginRamp : 0
  const MARGIN_EPSILON = 1e-9

  // 2. 深拷贝结构树（排除原有的未归类节点，清空所有 files）
  const cloneOutline = (nodes: VirtualDirectoryNode[], parentKey = ''): VirtualDirectoryNode[] => {
    if (!Array.isArray(nodes)) return []
    return nodes
      .filter(node => !isUnclassifiedNodeName(node.name))
      .map(node => {
        const currentPath = parentKey ? `${parentKey}/${node.name}` : node.name
        return {
          ...node,
          files: [],
          fileCount: 0,
          totalSize: 0,
          subdirectories: cloneOutline(node.subdirectories || [], currentPath)
        }
      })
  }

  const tree = cloneOutline(baseTreeOutline)

  // 3. 构建规范化全路径到节点的精确查找索引表（严禁单级 node.name 模糊回退，防同名子目录串台）
  const nodePathMap = new Map<string, VirtualDirectoryNode>()
  const nodeSeenFileKeys = new Map<VirtualDirectoryNode, Set<string>>()

  const indexNodes = (nodes: VirtualDirectoryNode[], parentPath = '') => {
    for (const node of nodes) {
      const currentPath = parentPath ? `${parentPath}/${node.name}` : node.name
      const normalizedKey = normalizePathKey(currentPath)
      nodePathMap.set(normalizedKey, node)
      nodeSeenFileKeys.set(node, new Set())

      if (node.subdirectories && node.subdirectories.length > 0) {
        indexNodes(node.subdirectories, currentPath)
      }
    }
  }
  indexNodes(tree)

  const pushUniqueFile = (targetNode: VirtualDirectoryNode, file: any) => {
    let seen = nodeSeenFileKeys.get(targetNode)
    if (!seen) {
      seen = new Set()
      nodeSeenFileKeys.set(targetNode, seen)
    }
    const key = getFileDedupKey(file)
    if (key && seen.has(key)) return
    if (key) seen.add(key)
    targetNode.files.push(file)
  }

  // 3.1 增量整理历史文件保护：优先无损恢复 preservedExistingFilesByPath
  if (preservedExistingFilesByPath) {
    for (const [rawDirPath, existingFiles] of Object.entries(preservedExistingFilesByPath)) {
      if (!Array.isArray(existingFiles) || existingFiles.length === 0) continue
      const targetNode = nodePathMap.get(normalizePathKey(rawDirPath))
      if (!targetNode) continue
      for (const ef of existingFiles) {
        pushUniqueFile(targetNode, ef)
      }
    }
  }

  // 4. 初始化未归类节点
  const unclassifiedNode: VirtualDirectoryNode = {
    name: SENTINEL_NAMES.UNCLASSIFIED,
    parent: null,
    subdirectories: [],
    files: [],
    fileCount: 0,
    totalSize: 0
  }

  // 5. 遍历待整理文件集合，根据打分与保护策略分派
  const allFileKeys = Object.keys(filesMap)

  for (const fileKey of allFileKeys) {
    const file = filesMap[fileKey]
    if (!file) continue

    const fileIdNum = Number(fileKey)
    const fileIdStr = String(fileKey)

    // 5.1 检查是否被用户在 UI 上手动微调过（Pinned 锁定保护）
    const pinnedPaths =
      userPinnedFileMap?.get(fileKey) ||
      (Number.isFinite(fileIdNum) ? userPinnedFileMap?.get(fileIdNum) : undefined) ||
      userPinnedFileMap?.get(fileIdStr)

    if (pinnedPaths && pinnedPaths.length > 0) {
      for (const p of pinnedPaths) {
        const targetNode = nodePathMap.get(normalizePathKey(p))
        if (targetNode) {
          pushUniqueFile(targetNode, file)
        } else {
          unclassifiedNode.files.push(file)
        }
      }
      continue
    }

    // 5.1.5 检查是否被 AI 找补归类保护（次优；若目标目录已被用户删除，自动回落至 rawMatches）
    const rescuePaths =
      rescuePinnedFileMap?.get(fileIdStr) ||
      (Number.isFinite(fileIdNum) ? rescuePinnedFileMap?.get(String(fileIdNum)) : undefined)

    if (rescuePaths && rescuePaths.length > 0) {
      let placed = false
      for (const p of rescuePaths) {
        const targetNode = nodePathMap.get(normalizePathKey(p))
        if (targetNode) {
          pushUniqueFile(targetNode, file)
          placed = true
        }
      }
      if (placed) {
        continue
      }
    }

    // 5.2 获取该文件的候选路径余弦匹配得分
    const matches: FilePathMatchItem[] =
      rawMatches[fileKey] ||
      (Number.isFinite(fileIdNum) ? rawMatches[fileIdNum] : undefined) ||
      rawMatches[fileIdStr] ||
      []

    // 5.3 在实时滑块阈值 clampedY 上执行叶子优先两阶段路由 + Smooth Margin Guard
    const hasLeafMetadata = matches.some(m => m.isLeaf !== undefined)
    const isAliveCandidate = (m: FilePathMatchItem): boolean =>
      m.score > 0 && nodePathMap.has(normalizePathKey(m.path))

    /**
     * 低置信单归属平滑歧义判定：
     * - 仅在 clampedN === 1 && !fallbackToTop1IfEmpty && effectiveMargin > 0 时生效；
     * - 竞争集限定于同阶段存活目录（防已删目录作幽灵 top2），并排除与 top1 互为祖先/子孙的项。
     */
    const isLowConfidenceAmbiguous = (
      passedInStage: FilePathMatchItem[],
      stageAliveCompetitors: FilePathMatchItem[]
    ): boolean => {
      if (clampedN !== 1 || fallbackToTop1IfEmpty || effectiveMargin <= 0) return false
      if (passedInStage.length === 0) return false
      if (stageAliveCompetitors.length < 2) return false
      // 与 deduplicateAncestorPaths 同口径排序：高分优先，同分时更深路径优先（防父节点抢占 top1 掩盖子目录间歧义）
      const sortedCompetitors = stageAliveCompetitors.slice().sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score
        const depthA = normalizePathKey(a.path).split('/').length
        const depthB = normalizePathKey(b.path).split('/').length
        return depthB - depthA
      })
      const top1 = sortedCompetitors[0]
      if (top1.score >= ambiguityConfidenceCeiling) return false
      const norm1 = normalizePathKey(top1.path)
      const top2 = sortedCompetitors.find(item => {
        const norm2 = normalizePathKey(item.path)
        return norm2 !== '' && !isAncestorOrDescendant(norm1, norm2)
      })
      if (!top2) return false
      return top1.score - top2.score < effectiveMargin - MARGIN_EPSILON
    }

    let passed: FilePathMatchItem[]
    let blockedByMarginGuard = false
    if (hasLeafMetadata) {
      const aliveLeaves = matches.filter(m => m.isLeaf !== false && isAliveCandidate(m))
      const leafPassed = aliveLeaves.filter(m => m.score >= clampedY)
      if (leafPassed.length > 0) {
        if (isLowConfidenceAmbiguous(leafPassed, aliveLeaves)) {
          // Phase A 触发歧义拒识：直接短路落入未归类，严禁回退至 Phase B 父目录
          passed = []
          blockedByMarginGuard = true
        } else {
          passed = leafPassed
        }
      } else {
        const aliveParents = matches.filter(m => m.isLeaf === false && isAliveCandidate(m))
        const parentPassed = aliveParents.filter(m => m.score >= clampedY)
        if (parentPassed.length > 0 && isLowConfidenceAmbiguous(parentPassed, aliveParents)) {
          passed = []
          blockedByMarginGuard = true
        } else {
          passed = parentPassed
        }
      }
    } else {
      const aliveAll = matches.filter(isAliveCandidate)
      const allPassed = aliveAll.filter(m => m.score >= clampedY)
      if (allPassed.length > 0 && isLowConfidenceAmbiguous(allPassed, aliveAll)) {
        passed = []
        blockedByMarginGuard = true
      } else {
        passed = allPassed
      }
    }

    // 5.3.1 保底防御机制
    if (
      !blockedByMarginGuard &&
      passed.length === 0 &&
      fallbackToTop1IfEmpty &&
      matches.length > 0
    ) {
      const sortedMatches = matches.slice().sort((a, b) => b.score - a.score)
      if (sortedMatches[0] && sortedMatches[0].score >= 0.05) {
        passed = [sortedMatches[0]]
      }
    }

    if (passed.length === 0) {
      unclassifiedNode.files.push(file)
      continue
    }

    // 5.4 祖先/子孙互斥去重后截取最多 n 个多归属候选路径
    const dedupedPassed = deduplicateAncestorPaths(passed)
    const topCandidates = dedupedPassed.slice(0, clampedN)

    // 5.5 精确规范化全路径挂载（绝不按单级目录名模糊回退）
    for (const cp of topCandidates) {
      const targetNode = nodePathMap.get(normalizePathKey(cp.path))
      if (targetNode) {
        pushUniqueFile(targetNode, file)
      } else {
        unclassifiedNode.files.push(file)
      }
    }
  }

  // 6. 递归重算整棵分类树节点的 fileCount 与 totalSize
  const computeCounts = (node: VirtualDirectoryNode): { count: number; size: number } => {
    let count = node.files.length
    let size = node.files.reduce((acc, f) => acc + (f.size || 0), 0)

    for (const sub of node.subdirectories || []) {
      const subResult = computeCounts(sub)
      count += subResult.count
      size += subResult.size
    }

    node.fileCount = count
    node.totalSize = size
    return { count, size }
  }

  for (const root of tree) {
    computeCounts(root)
  }

  // 7. 处理未归类节点
  unclassifiedNode.fileCount = unclassifiedNode.files.length
  unclassifiedNode.totalSize = unclassifiedNode.files.reduce((acc, f) => acc + (f.size || 0), 0)

  if (unclassifiedNode.files.length > 0) {
    tree.push(unclassifiedNode)
  }

  return {
    tree,
    unclassifiedCount: unclassifiedNode.files.length
  }
}
