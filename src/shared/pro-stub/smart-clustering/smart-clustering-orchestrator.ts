/**
 * SmartClusteringOrchestrator CE 存根（`@pro/smart-clustering/smart-clustering-orchestrator`）
 *
 * 【存根对称性（D-07）】与 Pro 版导出完全一致的运行时符号集合与类型签名；
 * 当构建环境不含 `apps/desktop/pro/src` 时由 `@pro/*` 自动回退至此存根，安全降级返回 null。
 */
import type Database from 'better-sqlite3'
import type { AIDirectoryStructure } from '@firefly/types'
import { t } from '@app/languages'
import type { ClusteringMode, OmniClusterModality } from '@runtime/system/omni-service'
import type { FileSemanticRepresentationService } from '@runtime/filesystem/file-semantic-representation-service'
import type { EnqueueInput } from '@runtime/analysis-queue-service/types'

let globalWorkspaceMutationEpoch = 0

export function notifySmartClusterWorkspaceMutated(): void {
  globalWorkspaceMutationEpoch += 1
}

export function getSmartClusterWorkspaceMutationEpoch(): number {
  return globalWorkspaceMutationEpoch
}

export function resolveFallbackCategoryLabel(category?: OmniClusterModality): string {
  switch (category) {
    case 'image':
      return t('图片合集')
    case 'audio':
      return t('音频合集')
    case 'video':
      return t('视频合集')
    case 'document':
      return t('文档合集')
    case 'code':
      return t('代码合集')
    case 'application':
      return t('应用合集')
    case 'mixed':
    default:
      return t('综合文件')
  }
}

export function detectIncludeAttributeKeywords(_userPrompt?: string): boolean {
  return false
}

export interface SmartClusteringOptions {
  distanceThreshold?: number
  maxLeafSize?: number
  maxDepth?: number
  maxRootDirectories?: number
  maxSubdirectories?: number
  similarityThreshold?: number
  embeddingProfile?: string
  embeddingDim?: number
  clusteringMode?: ClusteringMode
  includeAttributeKeywords?: boolean
  bypassSessionCache?: boolean
  constraints?: {
    mustLink: Array<[string, string]>
    cannotLink: Array<[string, string]>
  }
}

export interface SmartClusteringOrchestratorDeps {
  db: Database.Database
  analysisQueueEnqueuer?: (inputs: EnqueueInput[], forceReanalyze: boolean) => Promise<void>
  jitVectorBudgetMs?: number
  jitVectorMaxSyncCount?: number
  semanticRepresentationService?: FileSemanticRepresentationService
}

export class SmartClusteringOrchestrator {
  constructor(private readonly _deps: SmartClusteringOrchestratorDeps) {}

  public invalidateSessionCache(): void {
    // CE stub no-op
  }

  public bumpWorkspaceMutationEpoch(): void {
    // CE stub no-op
  }

  async generateScheme(
    _workspaceId: number,
    _selectedFileIds?: number[],
    _userPrompt?: string,
    _options?: SmartClusteringOptions
  ): Promise<AIDirectoryStructure | null> {
    return null
  }
}
