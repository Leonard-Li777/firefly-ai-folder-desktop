import { VirtualDirectoryNode } from '@firefly/types'
import { SENTINEL_NAMES, normalizeLogicalPath } from '@firefly/shared'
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

export interface ReshapeDirectoryCountsResult {
  /** 各规范化目录路径的聚合文件数（含子目录汇总，与 VirtualDirectoryNode.fileCount 同口径） */
  dirCounts: Record<string, number>
  /** 未归类文件数 */
  unclassifiedCount: number
}

interface SingleFileRoutingContext {
  clampedY: number
  clampedN: number
  effectiveMargin: number
  ambiguityConfidenceCeiling: number
  fallbackToTop1IfEmpty: boolean
  hasLivePath: (normalizedPath: string) => boolean
  userPinnedFileMap?: Map<number | string, string[]>
  rescuePinnedFileMap?: Map<string, string[]>
  rawMatches: Record<number | string, FilePathMatchItem[]>
}

const MARGIN_EPSILON = 1e-9

/**
 * 单文件归属判定单一事实源：
 * `reshapeDirectoryTree` 与 `computeReshapeDirectoryCounts` 共用同一函数，
 * 确保大工作区滑块拖动期计数与松手终态重塑树 100% 同口径、零分叉。
 */
function resolveSingleFileRouting(
  fileKey: string,
  ctx: SingleFileRoutingContext
): { matchedPaths: string[]; unclassifiedHits: number } {
  const fileIdNum = Number(fileKey)
  const fileIdStr = String(fileKey)

  // 1. 检查是否被用户在 UI 上手动微调过（Pinned 锁定保护）
  const pinnedPaths =
    ctx.userPinnedFileMap?.get(fileKey) ||
    (Number.isFinite(fileIdNum) ? ctx.userPinnedFileMap?.get(fileIdNum) : undefined) ||
    ctx.userPinnedFileMap?.get(fileIdStr)

  if (pinnedPaths && pinnedPaths.length > 0) {
    const matchedPaths: string[] = []
    let unclassifiedHits = 0
    for (const p of pinnedPaths) {
      const norm = normalizePathKey(p)
      if (ctx.hasLivePath(norm)) {
        matchedPaths.push(norm)
      } else {
        unclassifiedHits++
      }
    }
    return { matchedPaths, unclassifiedHits }
  }

  // 2. 检查是否被 AI 找补归类保护（次优；若目标目录已被用户删除，自动回落至 rawMatches）
  const rescuePaths =
    ctx.rescuePinnedFileMap?.get(fileIdStr) ||
    (Number.isFinite(fileIdNum) ? ctx.rescuePinnedFileMap?.get(String(fileIdNum)) : undefined)

  if (rescuePaths && rescuePaths.length > 0) {
    const matchedPaths: string[] = []
    for (const p of rescuePaths) {
      const norm = normalizePathKey(p)
      if (ctx.hasLivePath(norm)) {
        matchedPaths.push(norm)
      }
    }
    if (matchedPaths.length > 0) {
      return { matchedPaths, unclassifiedHits: 0 }
    }
  }

  // 3. 获取该文件的候选路径余弦匹配得分
  const matches: FilePathMatchItem[] =
    ctx.rawMatches[fileKey] ||
    (Number.isFinite(fileIdNum) ? ctx.rawMatches[fileIdNum] : undefined) ||
    ctx.rawMatches[fileIdStr] ||
    []

  // 4. 在实时滑块阈值 clampedY 上执行叶子优先两阶段路由 + Smooth Margin Guard
  const hasLeafMetadata = matches.some(m => m.isLeaf !== undefined)
  const isAliveCandidate = (m: FilePathMatchItem): boolean =>
    m.score > 0 && ctx.hasLivePath(normalizePathKey(m.path))

  const isLowConfidenceAmbiguous = (
    passedInStage: FilePathMatchItem[],
    stageAliveCompetitors: FilePathMatchItem[]
  ): boolean => {
    if (ctx.clampedN !== 1 || ctx.fallbackToTop1IfEmpty || ctx.effectiveMargin <= 0) return false
    if (passedInStage.length === 0) return false
    if (stageAliveCompetitors.length < 2) return false
    const sortedCompetitors = stageAliveCompetitors.slice().sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      const depthA = normalizePathKey(a.path).split('/').length
      const depthB = normalizePathKey(b.path).split('/').length
      return depthB - depthA
    })
    const top1 = sortedCompetitors[0]
    if (top1.score >= ctx.ambiguityConfidenceCeiling) return false
    const norm1 = normalizePathKey(top1.path)
    const top2 = sortedCompetitors.find(item => {
      const norm2 = normalizePathKey(item.path)
      return norm2 !== '' && !isAncestorOrDescendant(norm1, norm2)
    })
    if (!top2) return false
    return top1.score - top2.score < ctx.effectiveMargin - MARGIN_EPSILON
  }

  let passed: FilePathMatchItem[]
  let blockedByMarginGuard = false
  if (hasLeafMetadata) {
    const aliveLeaves = matches.filter(m => m.isLeaf !== false && isAliveCandidate(m))
    const leafPassed = aliveLeaves.filter(m => m.score >= ctx.clampedY)
    if (leafPassed.length > 0) {
      if (isLowConfidenceAmbiguous(leafPassed, aliveLeaves)) {
        passed = []
        blockedByMarginGuard = true
      } else {
        passed = leafPassed
      }
    } else {
      const aliveParents = matches.filter(m => m.isLeaf === false && isAliveCandidate(m))
      const parentPassed = aliveParents.filter(m => m.score >= ctx.clampedY)
      if (parentPassed.length > 0 && isLowConfidenceAmbiguous(parentPassed, aliveParents)) {
        passed = []
        blockedByMarginGuard = true
      } else {
        passed = parentPassed
      }
    }
  } else {
    const aliveAll = matches.filter(isAliveCandidate)
    const allPassed = aliveAll.filter(m => m.score >= ctx.clampedY)
    if (allPassed.length > 0 && isLowConfidenceAmbiguous(allPassed, aliveAll)) {
      passed = []
      blockedByMarginGuard = true
    } else {
      passed = allPassed
    }
  }

  // 4.1 保底防御机制
  if (
    !blockedByMarginGuard &&
    passed.length === 0 &&
    ctx.fallbackToTop1IfEmpty &&
    matches.length > 0
  ) {
    const sortedMatches = matches.slice().sort((a, b) => b.score - a.score)
    if (sortedMatches[0] && sortedMatches[0].score >= 0.05) {
      passed = [sortedMatches[0]]
    }
  }

  if (passed.length === 0) {
    return { matchedPaths: [], unclassifiedHits: 1 }
  }

  // 5. 祖先/子孙互斥去重后截取最多 n 个多归属候选路径
  const dedupedPassed = deduplicateAncestorPaths(passed)
  const topCandidates = dedupedPassed.slice(0, ctx.clampedN)

  const matchedPaths: string[] = []
  let unclassifiedHits = 0
  for (const cp of topCandidates) {
    const norm = normalizePathKey(cp.path)
    if (ctx.hasLivePath(norm)) {
      matchedPaths.push(norm)
    } else {
      unclassifiedHits++
    }
  }
  return { matchedPaths, unclassifiedHits }
}

/**
 * 轻量纯计数重塑函数（不深拷贝目录树、不分配 files 数组）：
 * 供 DoneView 在 > 3,000 文件拖动滑块期间实时预览各目录文件数与未归类数量。
 * 与 `reshapeDirectoryTree` 共用 `resolveSingleFileRouting` 单一事实源。
 */
export function computeReshapeDirectoryCounts(
  options: ReshapeOptions
): ReshapeDirectoryCountsResult {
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

  const clampedY = Math.max(0.05, Math.min(0.9, y))
  const clampedN = Math.max(1, Math.min(5, Math.floor(n)))
  const marginRamp = Math.max(0, Math.min(1, (clampedY - 0.2) / 0.2))
  const effectiveMargin = ambiguityMargin > 0 ? ambiguityMargin * marginRamp : 0

  const validPaths = new Set<string>()
  const directCounts = new Map<string, number>()
  const postOrderPaths: Array<{ path: string; parentPath: string }> = []

  const indexOutline = (nodes: VirtualDirectoryNode[], parentPath = '') => {
    if (!Array.isArray(nodes)) return
    for (const node of nodes) {
      if (!node || isUnclassifiedNodeName(node.name)) continue
      const currentPath = parentPath ? `${parentPath}/${node.name}` : node.name
      const norm = normalizePathKey(currentPath)
      validPaths.add(norm)
      directCounts.set(norm, 0)
      if (node.subdirectories && node.subdirectories.length > 0) {
        indexOutline(node.subdirectories, currentPath)
      }
      postOrderPaths.push({
        path: norm,
        parentPath: parentPath ? normalizePathKey(parentPath) : ''
      })
    }
  }
  indexOutline(baseTreeOutline)

  const seenKeysByPath = preservedExistingFilesByPath ? new Map<string, Set<string>>() : null
  const addFileCount = (normPath: string, file: any) => {
    if (seenKeysByPath) {
      let seen = seenKeysByPath.get(normPath)
      if (!seen) {
        seen = new Set()
        seenKeysByPath.set(normPath, seen)
      }
      const dedupKey = getFileDedupKey(file)
      if (dedupKey && seen.has(dedupKey)) return
      if (dedupKey) seen.add(dedupKey)
    }
    directCounts.set(normPath, (directCounts.get(normPath) || 0) + 1)
  }

  if (preservedExistingFilesByPath) {
    for (const [rawDirPath, existingFiles] of Object.entries(preservedExistingFilesByPath)) {
      if (!Array.isArray(existingFiles) || existingFiles.length === 0) continue
      const norm = normalizePathKey(rawDirPath)
      if (!validPaths.has(norm)) continue
      for (const ef of existingFiles) {
        addFileCount(norm, ef)
      }
    }
  }

  const routingCtx: SingleFileRoutingContext = {
    clampedY,
    clampedN,
    effectiveMargin,
    ambiguityConfidenceCeiling,
    fallbackToTop1IfEmpty,
    hasLivePath: norm => validPaths.has(norm),
    userPinnedFileMap,
    rescuePinnedFileMap,
    rawMatches
  }

  let unclassifiedCount = 0
  const allFileKeys = Object.keys(filesMap)
  for (const fileKey of allFileKeys) {
    const file = filesMap[fileKey]
    if (!file) continue
    const { matchedPaths, unclassifiedHits } = resolveSingleFileRouting(fileKey, routingCtx)
    for (const norm of matchedPaths) {
      addFileCount(norm, file)
    }
    unclassifiedCount += unclassifiedHits
  }

  // 自底向上汇总子目录计数，与 reshapeDirectoryTree 的 node.fileCount 完全一致
  const dirCounts: Record<string, number> = {}
  for (const { path: norm } of postOrderPaths) {
    dirCounts[norm] = directCounts.get(norm) || 0
  }
  for (const { path: norm, parentPath } of postOrderPaths) {
    if (parentPath && parentPath in dirCounts) {
      dirCounts[parentPath] += dirCounts[norm]
    }
  }

  return {
    dirCounts,
    unclassifiedCount
  }
}

/**
 * 路径规范化函数（单一事实源收敛自 @firefly/shared::normalizeLogicalPath）。
 * 统一转为正斜杠并去除首尾空斜杠，仅用于虚拟目录逻辑路径 relative_path。
 */
export const normalizePathKey = normalizeLogicalPath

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

  // 5. 遍历待整理文件集合，共用 resolveSingleFileRouting 单一事实源分派
  const routingCtx: SingleFileRoutingContext = {
    clampedY,
    clampedN,
    effectiveMargin,
    ambiguityConfidenceCeiling,
    fallbackToTop1IfEmpty,
    hasLivePath: norm => nodePathMap.has(norm),
    userPinnedFileMap,
    rescuePinnedFileMap,
    rawMatches
  }
  const allFileKeys = Object.keys(filesMap)

  for (const fileKey of allFileKeys) {
    const file = filesMap[fileKey]
    if (!file) continue
    const { matchedPaths, unclassifiedHits } = resolveSingleFileRouting(fileKey, routingCtx)
    for (const norm of matchedPaths) {
      const targetNode = nodePathMap.get(norm)
      if (targetNode) {
        pushUniqueFile(targetNode, file)
      }
    }
    for (let i = 0; i < unclassifiedHits; i++) {
      unclassifiedNode.files.push(file)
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
