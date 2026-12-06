import { VirtualDirectoryNode } from '@firefly/types'
import { SENTINEL_NAMES } from '@firefly/shared'
import { t } from '@app/languages'
import { isUnclassifiedNodeName } from '../../utils/helpers'
import { UserMovedFileItem } from '../../utils/reconcile-clustering'

export type ClusteringMode = 'precise' | 'balanced' | 'complete'

/**
 * 根据文件数量 N 动态平滑推导推荐聚类参数 (Spec v2.1 §3.3)
 */
export function computeAdaptiveClusteringParams(fileCount: number): {
  maxDepth: number
  maxRootDirectories: number
  maxSubdirectories: number
} {
  const n = Math.max(1, fileCount || 0)
  const maxRoots = Math.max(3, Math.min(20, Math.round(Math.sqrt(n) * 0.8)))
  const maxSubdirs = Math.max(2, Math.min(12, Math.round(Math.sqrt(n) * 0.6)))
  const maxDepth = n > 500 ? 4 : n > 100 ? 3 : 2
  return { maxDepth, maxRootDirectories: maxRoots, maxSubdirectories: maxSubdirs }
}

/**
 * 6 组精选场景示例词。
 * 必须通过函数动态返回，确保切换语言后示例词实时刷新（静态字面量中的 t() 不会响应语言变更）。
 */
export function getPresetExamplePrompts(): string[] {
  return [
    t('按年份与财务类型归类'),
    t('按项目与设计稿归档'),
    t('个人学习与技术笔记'),
    t('合同与商务往来凭据'),
    t('媒体素材与拍摄产出'),
    t('会议纪要与周报总结')
  ]
}

export function getSimilarityLabel(percent: number): string {
  if (percent > 75) return `${percent}% (${t('精细匹配')})`
  if (percent < 40) return `${percent}% (${t('松散匹配')})`
  return `${percent}% (${t('标准匹配')})`
}

export function getSubdirectoryLabel(count: number): string {
  if (count <= 1) return t('仅一级')
  return t('≤ {count} 个', { count })
}

export function getRootDirectoryLabel(count: number): string {
  return t('≤ {count} 个', { count })
}

export function getMaxDepthLabel(depth: number): string {
  return t('{depth} 级', { depth })
}

/** 本地日期戳 YYYYMMDD（避免 toLocaleDateString 产生斜杠污染目录名） */
export function formatDateStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

/**
 * 虚拟目录默认命名策略（ADR-0056 §5）：
 * 用户提示词 → 最大簇 Top-1 主题词 + “整理” → “智能聚类整理_YYYYMMDD”。
 */
export function pickDefaultVirtualDirectoryName(
  prompt: string,
  tree: VirtualDirectoryNode[]
): string {
  const trimmed = prompt.trim()
  if (trimmed) return trimmed

  const candidates: Array<{ name: string; fileCount: number }> = []
  const collect = (nodes: VirtualDirectoryNode[]) => {
    for (const node of nodes) {
      if (node?.name) {
        candidates.push({ name: node.name, fileCount: node.fileCount || 0 })
      }
      if (node?.subdirectories?.length) collect(node.subdirectories)
    }
  }
  collect(tree)

  candidates.sort((a, b) => b.fileCount - a.fileCount || a.name.localeCompare(b.name))
  const largest = candidates.find(
    item =>
      item.fileCount > 0 &&
      item.name !== '其他' && // locale-invariant-ok: Omni 聚类兜底目录名哨兵
      item.name !== SENTINEL_NAMES.UNCLASSIFIED
  )
  if (largest) {
    return t('{name} 整理', { name: largest.name })
  }
  return t('智能聚类整理_{date}', { date: formatDateStamp() })
}

export interface PolishDirectorySkeletonItem {
  id: string
  parentId: string
  currentName: string
  fileCount: number
  topKeywords?: string[]
  sampleFileNames: string[]
}

/**
 * 收集用于 AI 润色目录名的轻量目录骨架与原名快照（V3 §4.2）
 */
export function collectPolishDirectorySkeleton(tree: VirtualDirectoryNode[]): {
  skeleton: PolishDirectorySkeletonItem[]
  originalNames: Map<string, string>
} {
  const skeleton: PolishDirectorySkeletonItem[] = []
  const originalNames = new Map<string, string>()

  const walk = (nodes: VirtualDirectoryNode[], parentId: string) => {
    for (const node of nodes) {
      const key = String((node as any).id || node.name)
      originalNames.set(key, node.name)
      const topReasons = Array.isArray((node as any).topReasons)
        ? (node as any).topReasons
            .map((r: unknown) => String(r))
            .filter(Boolean)
            .slice(0, 5)
        : undefined
      skeleton.push({
        id: key,
        parentId,
        currentName: node.name,
        fileCount: node.fileCount ?? (node.files?.length || 0),
        topKeywords: topReasons && topReasons.length > 0 ? topReasons : undefined,
        sampleFileNames: (node.files || [])
          .slice(0, 3)
          .map((f: any) => String(f.smartName || f.name || ''))
          .filter(Boolean)
      })
      if (node.subdirectories && node.subdirectories.length > 0) {
        walk(node.subdirectories, key)
      }
    }
  }
  walk(tree, '')
  return { skeleton, originalNames }
}

/**
 * 将目录重命名映射应用到目录树（用于 AI 润色生效与一键撤销还原）
 */
export function applyDirectoryNameLookup(
  nodes: VirtualDirectoryNode[],
  lookup: (key: string) => string | undefined
): VirtualDirectoryNode[] {
  return nodes.map(node => {
    const key = String((node as any).id || node.name)
    const nextName = lookup(key)
    return {
      ...node,
      name: nextName ?? node.name,
      subdirectories: node.subdirectories ? applyDirectoryNameLookup(node.subdirectories, lookup) : []
    }
  })
}

/**
 * V3 §5.2：按用户拖拽偏好采样 Must-Link / Cannot-Link 半监督约束（每条固定文件最多采样 3 个代表种子）
 */
export function buildPreferenceConstraints(
  tree: VirtualDirectoryNode[],
  userMovedFiles: Map<string, UserMovedFileItem>,
  userMovedSource: Map<string, string>
): {
  mustLink: Array<[string, string]>
  cannotLink: Array<[string, string]>
} {
  const mustLink: Array<[string, string]> = []
  const cannotLink: Array<[string, string]> = []
  const pinnedEntries = Array.from(userMovedFiles.entries())
  if (pinnedEntries.length === 0 || tree.length === 0) {
    return { mustLink, cannotLink }
  }

  const nodeByKey = new Map<string, VirtualDirectoryNode>()
  const collectNodes = (nodes: VirtualDirectoryNode[], prefix = '') => {
    for (const n of nodes) {
      const key = prefix ? `${prefix}/${n.name}` : n.name
      nodeByKey.set(key, n)
      if ((n as any).id) nodeByKey.set(String((n as any).id), n)
      if (n.subdirectories?.length) collectNodes(n.subdirectories, key)
    }
  }
  collectNodes(tree)

  for (const [fileId, movedItem] of pinnedEntries) {
    const targetNode = nodeByKey.get(movedItem.targetNodeKey)
    if (!targetNode?.files?.length) continue
    const movedFile = targetNode.files.find(
      (f: any) => String(f.fileId ?? f.id ?? '') === String(fileId)
    ) as any
    const movedFp = movedFile?.fileFingerprint || (movedItem.file as any)?.fileFingerprint
    if (!movedFp) continue

    let sampled = 0
    for (const peer of targetNode.files as any[]) {
      const peerFp = peer?.fileFingerprint
      if (peerFp && peerFp !== movedFp) {
        mustLink.push([movedFp, peerFp])
        sampled++
        if (sampled >= 3) break
      }
    }

    const sourceKey = userMovedSource.get(fileId)
    if (sourceKey && sourceKey !== movedItem.targetNodeKey) {
      const sourceNode = nodeByKey.get(sourceKey)
      if (sourceNode?.files?.length) {
        let srcSampled = 0
        for (const peer of sourceNode.files as any[]) {
          const peerFp = peer?.fileFingerprint
          if (peerFp && peerFp !== movedFp) {
            cannotLink.push([movedFp, peerFp])
            srcSampled++
            if (srcSampled >= 3) break
          }
        }
      }
    }
  }

  return { mustLink, cannotLink }
}

/**
 * V3 §5.3：大白话聚类质量引导（未归类占比 > 40% 或单簇占 > 50% 时温和提示）
 */
export function computeQualityGuidanceHint(tree: VirtualDirectoryNode[]): string {
  if (tree.length === 0) return ''
  let totalFiles = 0
  let unclassifiedFiles = 0
  let maxBusinessClusterFiles = 0
  const walk = (nodes: VirtualDirectoryNode[]) => {
    for (const n of nodes) {
      const count = n.files?.length || 0
      totalFiles += count
      if ((n as any).isUnclassified || isUnclassifiedNodeName(n.name)) {
        unclassifiedFiles += count
      } else if (count > maxBusinessClusterFiles) {
        maxBusinessClusterFiles = count
      }
      if (n.subdirectories?.length) walk(n.subdirectories)
    }
  }
  walk(tree)
  if (totalFiles < 6) return ''
  if (unclassifiedFiles / totalFiles > 0.4) {
    return t('部分文件特征较分散，可适当调低相似度或输入整理意图重新分组')
  }
  if (maxBusinessClusterFiles / totalFiles > 0.5 && tree.length <= 2) {
    return t('大部分文件归在同一目录，可调高相似度或增加目录层级进一步细分')
  }
  return ''
}
