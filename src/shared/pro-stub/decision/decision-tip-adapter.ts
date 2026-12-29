/**
 * Decision Tip-Adapter Sidecar CE 存根（`@pro/decision/decision-tip-adapter`）
 *
 * 【存根对称性（D-07）】与 Pro 版保持完全相同的导出符号、类与方法签名；
 * 开源社区版不执行 kNN / Tip-Adapter 个性化侧车计算，统一返回中性 0 偏置。
 */

import path from 'node:path'
import { DECISION_ESCAPE_OPTION_KEY } from '@runtime/ai/decision-runtime-port'
import type { VirtualDirectoryAssignedBy } from '@runtime/ai/decision-trace-and-feedback'

export const SUPPORTED_TIP_ADAPTER_DIMS = Object.freeze([256, 384, 512, 768] as const)
export type TipAdapterActiveDim = (typeof SUPPORTED_TIP_ADAPTER_DIMS)[number]

export const MAX_TIP_ADAPTER_SAMPLES_PER_DIR = 64 as const
export const TIP_ADAPTER_SCHEMA_VERSION = 1 as const
export const DEFAULT_TIP_ADAPTER_BETA = 4.0
export const DEFAULT_TIP_ADAPTER_SHRINKAGE_K = 2.0
export const MAX_TIP_ADAPTER_PRIOR_TAU = 1.0
export const DEFAULT_REJECTED_FOLDER_PENALTY = -0.75

export type PersonalizationAdapterStrategy = 'knn_tip_adapter' | 'ridge_woodbury'

export interface RidgeWoodburyPlaceholderSlot {
  readonly strategy: 'ridge_woodbury'
  readonly enabled: false
  readonly unlockCondition: 'offline_decision_trace_replay_gap_ge_2pp_at_n_ge_8'
}

export const RIDGE_WOODBURY_STRATEGY_PLACEHOLDER: RidgeWoodburyPlaceholderSlot = Object.freeze({
  strategy: 'ridge_woodbury',
  enabled: false,
  unlockCondition: 'offline_decision_trace_replay_gap_ge_2pp_at_n_ge_8'
})

export function resolveActivePersonalizationStrategy(
  _requested?: PersonalizationAdapterStrategy
): 'knn_tip_adapter' {
  return 'knn_tip_adapter'
}

export interface TipAdapterUserSample {
  fileId: number | string
  folderId: string
  vector: readonly number[]
  assignedBy: VirtualDirectoryAssignedBy
  updatedAt: string
}

export interface TipAdapterCachedEntry {
  fileId: number | string
  vector: number[]
  updatedAt: string
}

export interface TipAdapterSidecarMeta {
  schemaVersion: 1
  workspaceId: string
  embeddingModelId: string
  embeddingDim: TipAdapterActiveDim
  embeddingEpoch: string
  sidecarSeq: number
  strategy: 'knn_tip_adapter'
  updatedAt: string
}

export interface TipAdapterSidecarSnapshot {
  meta: TipAdapterSidecarMeta
  folders: Record<string, TipAdapterCachedEntry[]>
}

export interface TipAdapterScoreOptions {
  expectedModelId?: string
  expectedEpoch?: string
  beta?: number
  shrinkageK?: number
  tauPrior?: number
  rejectedFolderIds?: readonly string[]
  strategy?: PersonalizationAdapterStrategy
}

export interface TipAdapterScoreResult {
  skipped: boolean
  skipReason?: 'dim_mismatch' | 'model_mismatch' | 'epoch_mismatch' | 'invalid_query_vector'
  rawScores: Record<string, number>
  tipAdapterRanks: Record<string, number>
  optionPriorLogits: Record<string, number>
}

export function isSupportedTipAdapterDim(dim: number): dim is TipAdapterActiveDim {
  return (SUPPORTED_TIP_ADAPTER_DIMS as readonly number[]).includes(dim)
}

export function compareTipAdapterEvictionOrder(
  a: Pick<TipAdapterCachedEntry, 'updatedAt' | 'fileId'>,
  b: Pick<TipAdapterCachedEntry, 'updatedAt' | 'fileId'>
): number {
  if (a.updatedAt !== b.updatedAt) {
    return b.updatedAt > a.updatedAt ? 1 : -1
  }
  return String(a.fileId).localeCompare(String(b.fileId))
}

export class TipAdapterSidecar {
  public readonly meta: TipAdapterSidecarMeta

  constructor(
    meta: TipAdapterSidecarMeta,
    _initialFolders?: Record<string, TipAdapterCachedEntry[]>
  ) {
    this.meta = { ...meta, strategy: 'knn_tip_adapter' }
  }

  public static fromSnapshot(snapshot: TipAdapterSidecarSnapshot): TipAdapterSidecar {
    return new TipAdapterSidecar(snapshot.meta)
  }

  public static fromUserSamples(
    meta: Omit<TipAdapterSidecarMeta, 'schemaVersion' | 'strategy' | 'updatedAt'> & {
      updatedAt?: string
    },
    _samples: readonly TipAdapterUserSample[]
  ): TipAdapterSidecar {
    return new TipAdapterSidecar({
      schemaVersion: TIP_ADAPTER_SCHEMA_VERSION,
      workspaceId: meta.workspaceId,
      embeddingModelId: meta.embeddingModelId,
      embeddingDim: meta.embeddingDim,
      embeddingEpoch: meta.embeddingEpoch,
      sidecarSeq: meta.sidecarSeq,
      strategy: 'knn_tip_adapter',
      updatedAt: meta.updatedAt ?? new Date().toISOString()
    })
  }

  public getFolderSampleCount(_folderId: string): number {
    return 0
  }

  public getFolderEntries(_folderId: string): readonly TipAdapterCachedEntry[] {
    return []
  }

  public toSnapshot(): TipAdapterSidecarSnapshot {
    return {
      meta: { ...this.meta },
      folders: {}
    }
  }

  public scoreFile(
    _queryVector: readonly number[],
    candidateFolderIds: readonly string[],
    _options?: TipAdapterScoreOptions
  ): TipAdapterScoreResult {
    const rawScores: Record<string, number> = {}
    const optionPriorLogits: Record<string, number> = {}
    for (const fid of candidateFolderIds) {
      if (fid === DECISION_ESCAPE_OPTION_KEY) continue
      rawScores[fid] = 0
      optionPriorLogits[fid] = 0
    }
    return {
      skipped: true,
      rawScores,
      tipAdapterRanks: {},
      optionPriorLogits
    }
  }
}

export type SidecarLoadOutcome =
  | { status: 'missing'; sidecarSeq: 0; snapshot: null }
  | { status: 'loaded'; sidecarSeq: number; snapshot: TipAdapterSidecarSnapshot }
  | { status: 'corrupted'; sidecarSeq: null; snapshot: null; quarantinedPath?: string }

export class TipAdapterSidecarStore {
  private readonly sidecarDir: string

  constructor(sidecarDir: string) {
    this.sidecarDir = sidecarDir
  }

  public getSnapshotPath(workspaceId: number | string): string {
    const slug = String(workspaceId).replace(/[^a-zA-Z0-9_-]/g, '_')
    return path.join(this.sidecarDir, `sidecar-${slug}.json`)
  }

  public async load(_workspaceId: number | string): Promise<SidecarLoadOutcome> {
    return { status: 'missing', sidecarSeq: 0, snapshot: null }
  }

  public async saveSamples(
    workspaceId: number | string,
    binding: {
      embeddingModelId: string
      embeddingDim: TipAdapterActiveDim
      embeddingEpoch: string
    },
    _samples: readonly TipAdapterUserSample[],
    _options?: { recoveryBaseSeq?: number }
  ): Promise<{
    sidecarSeq: number
    snapshot: TipAdapterSidecarSnapshot
    recoveredFromCorruption: boolean
  }> {
    const snapshot: TipAdapterSidecarSnapshot = {
      meta: {
        schemaVersion: TIP_ADAPTER_SCHEMA_VERSION,
        workspaceId: String(workspaceId),
        embeddingModelId: binding.embeddingModelId,
        embeddingDim: binding.embeddingDim,
        embeddingEpoch: binding.embeddingEpoch,
        sidecarSeq: 1,
        strategy: 'knn_tip_adapter',
        updatedAt: new Date().toISOString()
      },
      folders: {}
    }
    return { sidecarSeq: 1, snapshot, recoveredFromCorruption: false }
  }
}
