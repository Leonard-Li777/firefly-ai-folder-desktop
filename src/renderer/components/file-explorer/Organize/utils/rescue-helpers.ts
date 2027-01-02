import type { RescueAssignmentDelta, VirtualDirectoryNode } from '@firefly/types'
import { SENTINEL_NAMES, isValidAIDirectoryName } from '@firefly/shared'
import {
  getAllFileKeys,
  isUnclassifiedNodeName,
  recalculateNodeFileCounts,
  sanitizeDirectoryName
} from './helpers'

const UNCLASSIFIED_NAME = SENTINEL_NAMES.UNCLASSIFIED

export const RESCUE_MAX_BUSINESS_DIRS = 100
export const RESCUE_MAX_DIR_DEPTH = 10

/**
 * 目录树结构指纹（忽略内部文件变动，仅编码目录路径组合）。
 * 由 VDirTree 与找补冷却池共用。
 */
export function getDirectoryStructureFingerprint(
  nodes: VirtualDirectoryNode[],
  options?: { excludeUnclassified?: boolean }
): string {
  const excludeUnclassified = options?.excludeUnclassified ?? false
  const paths: string[] = []
  const walk = (list: VirtualDirectoryNode[], parentKey: string) => {
    for (const node of list || []) {
      if (!node) continue
      if (excludeUnclassified && isUnclassifiedNodeName(node.name)) continue
      const seg = sanitizeDirectoryName(node.name || '')
      if (!seg) continue
      const fullKey = parentKey ? `${parentKey}/${seg}` : seg
      paths.push(fullKey)
      if (Array.isArray(node.subdirectories) && node.subdirectories.length > 0) {
        walk(node.subdirectories, fullKey)
      }
    }
  }
  walk(nodes || [], '')
  return paths.join('|')
}

/**
 * 统计树内业务目录总数（不含未归类哨兵）。
 */
export function countBusinessDirectories(nodes: VirtualDirectoryNode[]): number {
  let count = 0
  const walk = (list: VirtualDirectoryNode[]) => {
    for (const node of list || []) {
      if (!node || isUnclassifiedNodeName(node.name)) continue
      count++
      if (Array.isArray(node.subdirectories) && node.subdirectories.length > 0) {
        walk(node.subdirectories)
      }
    }
  }
  walk(nodes || [])
  return count
}

/**
 * 统一提取干净的未归类文件列表（DoneView 与 use-organize-rescue 共用）：
 * 1. 排除已在实体分类目录树中归类的文件；
 * 2. 基于 getAllFileKeys 全维度去重。
 */
export function extractCleanUnclassifiedFiles(tree: VirtualDirectoryNode[]): any[] {
  if (!Array.isArray(tree) || tree.length === 0) return []

  const classifiedKeys = new Set<string>()
  const collectClassified = (nodes: VirtualDirectoryNode[]) => {
    for (const node of nodes || []) {
      if (!node || Boolean((node as any).isUnclassified) || isUnclassifiedNodeName(node.name))
        continue
      if (Array.isArray(node.files)) {
        for (const f of node.files) {
          if (!f) continue
          for (const k of getAllFileKeys(f)) {
            classifiedKeys.add(k)
          }
        }
      }
      if (Array.isArray(node.subdirectories) && node.subdirectories.length > 0) {
        collectClassified(node.subdirectories)
      }
    }
  }
  collectClassified(tree)

  const rawUnclassified: any[] = []
  const collectUnclassified = (nodes: VirtualDirectoryNode[], inUnclass: boolean) => {
    for (const node of nodes || []) {
      if (!node) continue
      const isUnclassNode =
        inUnclass || Boolean((node as any).isUnclassified) || isUnclassifiedNodeName(node.name)
      if (Array.isArray(node.files)) {
        for (const f of node.files) {
          if (!f) continue
          if (
            isUnclassNode ||
            (f as any).isUnclassified ||
            (f as any).unclassified ||
            (Boolean((f as any).name) && isUnclassifiedNodeName((f as any).name)) ||
            (Boolean((f as any).smartName) && isUnclassifiedNodeName((f as any).smartName))
          ) {
            rawUnclassified.push(f)
          }
        }
      }
      if (Array.isArray(node.subdirectories) && node.subdirectories.length > 0) {
        collectUnclassified(node.subdirectories, isUnclassNode)
      }
    }
  }
  collectUnclassified(tree, false)

  const seenKeys = new Set<string>()
  const result: any[] = []
  for (const f of rawUnclassified) {
    const fKeys = getAllFileKeys(f)
    if (fKeys.length === 0) continue
    if (fKeys.some(k => classifiedKeys.has(k))) continue
    if (fKeys.some(k => seenKeys.has(k))) continue
    fKeys.forEach(k => seenKeys.add(k))
    const isValidRawId = (v: unknown): v is string | number =>
      v !== undefined && v !== null && String(v).trim() !== ''
    const rawId = isValidRawId((f as any).fileId)
      ? (f as any).fileId
      : isValidRawId((f as any).id)
        ? (f as any).id
        : undefined
    const fileName =
      (f as any).name ||
      (f as any).smartName ||
      (f as any).originalPath ||
      (rawId !== undefined ? String(rawId) : '')
    const normalized: any = {
      ...f,
      name: fileName
    }
    if (rawId !== undefined) {
      normalized.id = rawId
      normalized.fileId = rawId
    } else {
      delete normalized.id
      delete normalized.fileId
    }
    result.push(normalized)
  }
  return result
}

/**
 * 规范化并校验目标目录全路径分段（深度 <= 10、名称合法、非哨兵名）。
 */
export function normalizeAndValidateDirPath(
  rawPath: string,
  maxDepth = RESCUE_MAX_DIR_DEPTH
): string[] | null {
  if (!rawPath) return null
  const segments = rawPath
    .replace(/\\/g, '/')
    .split('/')
    .map(s => sanitizeDirectoryName(s.trim()))
    .filter(Boolean)

  if (segments.length === 0 || segments.length > maxDepth) return null
  for (const seg of segments) {
    if (isUnclassifiedNodeName(seg) || !isValidAIDirectoryName(seg, { allowSpaces: true })) {
      return null
    }
  }
  return segments
}

export interface ApplyRescueDeltaResult {
  tree: VirtualDirectoryNode[]
  appliedFileMap: Map<string, string>
  createdDirPaths: string[]
}

/**
 * Delta-First 并发安全增量合入器：
 * 1. 基于最新状态树深拷贝，绝不覆盖找补期间用户手动拖拽/重命名/删除；
 * 2. 仅迁出当前仍在【未归类】节点中的文件（已被用户手动移走则跳过）；
 * 3. 对 isNew=false 且目标目录已被用户删除的条目自动跳过；
 * 4. 对 isNew=true 严格执行业务目录总数 <= 100 与深度 <= 10 硬门禁。
 */
export function applyRescueDelta(
  latestTree: VirtualDirectoryNode[],
  deltas: RescueAssignmentDelta[],
  limits?: { maxDirs?: number; maxDepth?: number }
): ApplyRescueDeltaResult {
  const maxDirs = limits?.maxDirs ?? RESCUE_MAX_BUSINESS_DIRS
  const maxDepth = limits?.maxDepth ?? RESCUE_MAX_DIR_DEPTH
  const appliedFileMap = new Map<string, string>()
  const createdDirPaths: string[] = []

  if (!Array.isArray(deltas) || deltas.length === 0) {
    return { tree: latestTree, appliedFileMap, createdDirPaths }
  }

  const cloneNode = (node: VirtualDirectoryNode): VirtualDirectoryNode => ({
    ...node,
    files: [...(node.files || [])],
    subdirectories: (node.subdirectories || []).map(cloneNode)
  })
  const nextTree = (latestTree || []).map(cloneNode)

  const unclassNode = nextTree.find(n => isUnclassifiedNodeName(n.name))
  if (!unclassNode || !Array.isArray(unclassNode.files) || unclassNode.files.length === 0) {
    return { tree: nextTree, appliedFileMap, createdDirPaths }
  }

  // 索引当前仍在未归类中的文件（按 String(fileId ?? id) 映射）
  const unclassFileById = new Map<string, any>()
  for (const f of unclassNode.files) {
    const fid = String((f as any).fileId ?? (f as any).id ?? '')
    if (fid) unclassFileById.set(fid, f)
  }

  let currentBusinessDirCount = countBusinessDirectories(nextTree)

  const matchesSegment = (nodeName: string, seg: string): boolean => {
    const trimmedNode = (nodeName || '').trim()
    const trimmedSeg = (seg || '').trim()
    if (!trimmedNode || !trimmedSeg) return false
    if (trimmedNode.toLowerCase() === trimmedSeg.toLowerCase()) return true
    const sn = sanitizeDirectoryName(trimmedNode)
    const ss = sanitizeDirectoryName(trimmedSeg)
    // 严禁两个超长目录名同时回退为「未归类」哨兵后发生误碰撞
    if (isUnclassifiedNodeName(sn) || isUnclassifiedNodeName(ss)) return false
    return sn.toLowerCase() === ss.toLowerCase()
  }

  /**
   * 仅校验新增尾段，已有祖先节点（含超 40 字符或含空格/& 的既有目录）直接原样复用，
   * 杜绝在超长已有父目录下新建子目录时被 sanitizeDirectoryName 洗成「未归类」而误拦截。
   */
  const resolveValidatedSegmentsForCreate = (
    roots: VirtualDirectoryNode[],
    rawSegments: string[]
  ): string[] | null => {
    let level = roots
    const resolved: string[] = []
    let matchedPrefixEnd = 0
    for (let i = 0; i < rawSegments.length; i++) {
      const found = level.find(
        n => !isUnclassifiedNodeName(n.name) && matchesSegment(n.name, rawSegments[i])
      )
      if (!found) break
      resolved.push(found.name)
      matchedPrefixEnd = i + 1
      level = found.subdirectories || []
    }

    const tail = rawSegments.slice(matchedPrefixEnd)
    if (tail.length === 0) return resolved
    const validatedTail = normalizeAndValidateDirPath(tail.join('/'), maxDepth - resolved.length)
    if (!validatedTail || validatedTail.length !== tail.length) return null
    return [...resolved, ...validatedTail]
  }

  const findNodeBySegments = (
    roots: VirtualDirectoryNode[],
    segments: string[]
  ): { node: VirtualDirectoryNode; canonicalPath: string } | null => {
    let level = roots
    let current: VirtualDirectoryNode | null = null
    const matchedNames: string[] = []
    for (const seg of segments) {
      const found = level.find(n => !isUnclassifiedNodeName(n.name) && matchesSegment(n.name, seg))
      if (!found) return null
      current = found
      matchedNames.push(found.name)
      level = found.subdirectories || []
    }
    return current ? { node: current, canonicalPath: matchedNames.join('/') } : null
  }

  const findOrCreateNodeBySegments = (
    roots: VirtualDirectoryNode[],
    segments: string[]
  ): { node: VirtualDirectoryNode | null; created: boolean; canonicalPath: string } => {
    // 先计算需要新增的节点数量，避免超 100 目录硬上限
    let checkLevel = roots
    let missingCount = 0
    for (const seg of segments) {
      const found = checkLevel.find(
        n => !isUnclassifiedNodeName(n.name) && matchesSegment(n.name, seg)
      )
      if (found) {
        checkLevel = found.subdirectories || []
      } else {
        missingCount++
        checkLevel = []
      }
    }

    if (missingCount > 0 && currentBusinessDirCount + missingCount > maxDirs) {
      return { node: null, created: false, canonicalPath: '' }
    }

    let level = roots
    let parent: VirtualDirectoryNode | null = null
    let createdAny = false
    const matchedNames: string[] = []
    for (const seg of segments) {
      let found = level.find(n => !isUnclassifiedNodeName(n.name) && matchesSegment(n.name, seg))
      if (!found) {
        found = {
          name: seg,
          parent: parent ? parent.name : null,
          subdirectories: [],
          files: [],
          fileCount: 0,
          totalSize: 0
        }
        // 新目录插在未归类节点之前，保持未归类沉底
        if (level === roots) {
          const unclassIdx = roots.findIndex(n => isUnclassifiedNodeName(n.name))
          if (unclassIdx >= 0) {
            roots.splice(unclassIdx, 0, found)
          } else {
            roots.push(found)
          }
        } else {
          level.push(found)
        }
        currentBusinessDirCount++
        createdAny = true
      }
      matchedNames.push(found.name)
      parent = found
      level = found.subdirectories
    }

    return { node: parent, created: createdAny, canonicalPath: matchedNames.join('/') }
  }

  const movedFileIds = new Set<string>()

  for (const delta of deltas) {
    const fid = String(delta.fileId)
    if (movedFileIds.has(fid)) continue
    const fileObj = unclassFileById.get(fid)
    // 若该文件在找补耗时期间已被用户手动拖走，跳过自动迁出
    if (!fileObj) continue

    const rawSegments = String(delta.dirPath || '')
      .replace(/\\/g, '/')
      .split('/')
      .map(s => s.trim())
      .filter(Boolean)
    if (
      rawSegments.length === 0 ||
      rawSegments.length > maxDepth ||
      rawSegments.some(seg => isUnclassifiedNodeName(seg))
    ) {
      continue
    }

    let targetNode: VirtualDirectoryNode | null = null
    let canonicalPath = rawSegments.join('/')

    // 优先直连已有目录节点（保留原始空格与 & 等合法字符，不被新建目录规则误杀）
    const existingHit = findNodeBySegments(nextTree, rawSegments)
    if (existingHit) {
      targetNode = existingHit.node
      canonicalPath = existingHit.canonicalPath
    } else if (delta.isNew) {
      const segments = resolveValidatedSegmentsForCreate(nextTree, rawSegments)
      if (!segments) continue
      const res = findOrCreateNodeBySegments(nextTree, segments)
      targetNode = res.node
      if (!targetNode) continue
      canonicalPath = res.canonicalPath || segments.join('/')
      if (res.created) {
        createdDirPaths.push(canonicalPath)
      }
    } else {
      continue
    }

    const existsInTarget = (targetNode.files || []).some(
      (f: any) => String(f.fileId ?? f.id ?? '') === fid
    )
    if (!existsInTarget) {
      targetNode.files.push(fileObj)
    }
    movedFileIds.add(fid)
    appliedFileMap.set(fid, canonicalPath)
  }

  if (movedFileIds.size > 0) {
    unclassNode.files = unclassNode.files.filter(
      (f: any) => !movedFileIds.has(String(f.fileId ?? f.id ?? ''))
    )
    unclassNode.fileCount = unclassNode.files.length
  }

  return {
    tree: recalculateNodeFileCounts(nextTree),
    appliedFileMap,
    createdDirPaths: Array.from(new Set(createdDirPaths))
  }
}

/**
 * 仅将找补新建目录的空骨架（files: []）增量合入 draftTree，绝不向 draftTree 写入文件。
 */
export function mergeNewDirOutlinesToDraft(
  draftTree: VirtualDirectoryNode[],
  newDirPaths: string[]
): VirtualDirectoryNode[] {
  if (!Array.isArray(newDirPaths) || newDirPaths.length === 0) return draftTree

  const cloneOutline = (node: VirtualDirectoryNode): VirtualDirectoryNode => ({
    name: node.name,
    parent: node.parent,
    files: [],
    fileCount: 0,
    totalSize: 0,
    subdirectories: (node.subdirectories || []).map(cloneOutline)
  })
  const next = (draftTree || []).filter(n => !isUnclassifiedNodeName(n.name)).map(cloneOutline)

  const matchesOutlineSegment = (nodeName: string, seg: string): boolean => {
    const trimmedNode = (nodeName || '').trim()
    const trimmedSeg = (seg || '').trim()
    if (!trimmedNode || !trimmedSeg) return false
    if (trimmedNode.toLowerCase() === trimmedSeg.toLowerCase()) return true
    const sn = sanitizeDirectoryName(trimmedNode)
    const ss = sanitizeDirectoryName(trimmedSeg)
    if (isUnclassifiedNodeName(sn) || isUnclassifiedNodeName(ss)) return false
    return sn.toLowerCase() === ss.toLowerCase()
  }

  for (const dirPath of newDirPaths) {
    const rawSegments = String(dirPath || '')
      .replace(/\\/g, '/')
      .split('/')
      .map(s => s.trim())
      .filter(Boolean)
    if (
      rawSegments.length === 0 ||
      rawSegments.length > RESCUE_MAX_DIR_DEPTH ||
      rawSegments.some(seg => isUnclassifiedNodeName(seg))
    ) {
      continue
    }
    let level = next
    let parent: VirtualDirectoryNode | null = null
    let failed = false
    const pendingNodes: Array<{ targetLevel: VirtualDirectoryNode[]; node: VirtualDirectoryNode }> =
      []
    for (const seg of rawSegments) {
      let found = level.find(n => matchesOutlineSegment(n.name, seg))
      if (!found) {
        const validated = normalizeAndValidateDirPath(seg, 1)
        if (!validated || validated.length !== 1) {
          failed = true
          break
        }
        found = {
          name: validated[0],
          parent: parent ? parent.name : null,
          files: [],
          fileCount: 0,
          totalSize: 0,
          subdirectories: []
        }
        pendingNodes.push({ targetLevel: level, node: found })
      }
      parent = found
      level = found.subdirectories
    }
    if (!failed) {
      for (const item of pendingNodes) {
        item.targetLevel.push(item.node)
      }
    }
  }
  return next
}

/**
 * 剥离树中所有文件与未归类哨兵，得到纯空目录大纲（用于维护 draftTree 纯洁性）。
 */
export function stripFilesToOutline(nodes: VirtualDirectoryNode[]): VirtualDirectoryNode[] {
  if (!Array.isArray(nodes)) return []
  return nodes
    .filter(n => !isUnclassifiedNodeName(n.name))
    .map(n => ({
      name: n.name,
      parent: n.parent,
      files: [],
      fileCount: 0,
      totalSize: 0,
      subdirectories: stripFilesToOutline(n.subdirectories || [])
    }))
}

/**
 * 级联更新 Map<string, string[]> 中匹配重命名前缀的目录路径。
 */
export function cascadeRenamePinnedPaths(
  pinnedMap: Map<string, string[]>,
  oldPrefix: string,
  newPrefix: string
): Map<string, string[]> {
  if (!pinnedMap || pinnedMap.size === 0 || oldPrefix === newPrefix) return pinnedMap
  const next = new Map<string, string[]>()
  for (const [fid, paths] of pinnedMap.entries()) {
    const updated = paths.map(p => {
      if (p === oldPrefix) return newPrefix
      if (p.startsWith(`${oldPrefix}/`)) return `${newPrefix}${p.slice(oldPrefix.length)}`
      return p
    })
    next.set(fid, updated)
  }
  return next
}

/**
 * 级联清理 Map<string, string[]> 中指向被删除目录子树的路径。
 */
export function cascadeDeletePinnedPaths(
  pinnedMap: Map<string, string[]>,
  deletedPrefix: string
): Map<string, string[]> {
  if (!pinnedMap || pinnedMap.size === 0) return pinnedMap
  const next = new Map<string, string[]>()
  for (const [fid, paths] of pinnedMap.entries()) {
    const remaining = paths.filter(p => p !== deletedPrefix && !p.startsWith(`${deletedPrefix}/`))
    if (remaining.length > 0) {
      next.set(fid, remaining)
    }
  }
  return next
}
