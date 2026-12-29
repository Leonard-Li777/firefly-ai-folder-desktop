/**
 * 开源构建最小降级存根（`@pro/clustering/pan-cluster-persistence`，真实实现位于 `apps/desktop/pro/src/clustering/`）
 */
export type UserClusterOverrideType = 'rename' | 'pin' | 'split' | 'move_member'

export interface PanClusterSnapshotRecord {
  workspaceId: string
  rootGroupCode: string
  mediaDomain: string
  clusterId: string
  conceptCode?: string
  displayName: string
  path?: string[]
  namingTier: 'ontology' | 'sememe' | 'medoid' | 'consensus'
  centroidEmbedding?: number[]
  memberTagKeys: string[]
  embeddingProfile: string
  updatedAt: number
}

export interface UserClusterOverrideRecord {
  workspaceId: string
  rootGroupCode: string
  overrideId: string
  overrideType: UserClusterOverrideType
  targetClusterId: string
  payload: {
    newName?: string
    pinnedMemberKeys?: string[]
    pinnedDisplayName?: string
    pinnedMediaDomain?: string
    releasedMemberKeys?: string[]
    memberKey?: string
    destinationClusterId?: string
    destinationDisplayName?: string
  }
  updatedAt: number
}

export interface PersistentClusterPlanItem {
  clusterId?: string
  folderName: string
  path?: string[]
  conceptCode?: string
  namingTier?: 'ontology' | 'sememe' | 'medoid' | 'consensus'
  isMedoidFallback?: boolean
  centroidEmbedding?: number[]
  isPinned?: boolean
  isUserRenamed?: boolean
  fingerprints: string[]
}

export const RECLUSTER_MIN_UNMATCHED_COUNT = 10
export const RECLUSTER_MAX_UNMATCHED_RATIO = 0.2
export const DEFAULT_CENTROID_ABSORB_THRESHOLD = 0.64
export const PAN_CLUSTER_SNAPSHOT_PROFILE_SUFFIX = '::raw_v2'

export function resolvePanClusterSnapshotProfileKey(embeddingProfile: string): string {
  const base = String(embeddingProfile || '').trim()
  if (!base) return PAN_CLUSTER_SNAPSHOT_PROFILE_SUFFIX
  return base.endsWith(PAN_CLUSTER_SNAPSHOT_PROFILE_SUFFIX)
    ? base
    : `${base}${PAN_CLUSTER_SNAPSHOT_PROFILE_SUFFIX}`
}

export function computeOntologyPrototypeEmbedding(
  _parentVec: number[] | undefined,
  _childVecs: number[][]
): number[] | undefined {
  return undefined
}

export function encodeFloat32Blob(_vec?: number[]): Buffer | null {
  return null
}

export function decodeFloat32Blob(_blob: unknown): number[] | undefined {
  return undefined
}

export function cosineSimilarityDense(_a: number[], _b: number[]): number {
  return -1
}

export function computeNormalizedCentroid(_vectors: number[][]): number[] | undefined {
  return undefined
}

export interface TagEmbeddingCandidate {
  tagKey: string
  text: string
}

export interface EmbedMissingTagsResult {
  saved: number
  vectors: Map<string, number[]>
  failedKeys: string[]
  skippedClosedDb: boolean
}

export function extractBatchEmbedVectors(_embedRes: unknown): number[][] | undefined {
  return undefined
}

export function saveTagEmbeddings(
  _db: any,
  _entries: Array<{ tagKey: string; vector: number[] }>,
  _embeddingProfile: string,
  _embeddingDim: number
): number {
  return 0
}

export async function embedAndCacheMissingTags(_params: {
  db: any
  candidates: TagEmbeddingCandidate[]
  existingCache?: Map<string, number[]>
  embeddingProfile: string
  embeddingDim: number
  embedFn:
    | ((
        texts: string[],
        options: { profile: string; dim: number; timeoutMs: number; skipAutoStart?: boolean }
      ) => Promise<unknown>)
    | undefined
  logLabel?: string
  chunkSize?: number
  skipAutoStart?: boolean
}): Promise<EmbedMissingTagsResult> {
  return {
    saved: 0,
    vectors: new Map<string, number[]>(),
    failedKeys: [],
    skippedClosedDb: false
  }
}

export function normalizeClusterPath(path?: string[], fallbackName?: string): string[] {
  const raw = Array.isArray(path) ? path : []
  const cleaned: string[] = []
  for (const seg of raw) {
    const trimmed = String(seg || '').trim()
    if (!trimmed) continue
    if (cleaned.length > 0 && cleaned[cleaned.length - 1] === trimmed) continue
    cleaned.push(trimmed)
    if (cleaned.length >= 2) break
  }
  if (cleaned.length > 0) return cleaned
  const fb = String(fallbackName || '').trim()
  return fb ? [fb] : []
}

export function buildStableClusterId(
  rootGroupCode: string,
  mediaDomain: string,
  folderName: string,
  _conceptCode?: string,
  _path?: string[]
): string {
  return `${rootGroupCode}:${mediaDomain}:${folderName}`
}

export function loadPanClusterSnapshots(
  _db: any,
  _workspaceId: string,
  _rootGroupCode: string,
  _mediaDomain: string,
  _embeddingProfile: string
): PanClusterSnapshotRecord[] {
  return []
}

export function savePanClusterSnapshots(
  _db: any,
  _workspaceId: string,
  _rootGroupCode: string,
  _mediaDomain: string,
  _embeddingProfile: string,
  _clusters: PersistentClusterPlanItem[]
): void {}

export function loadUserClusterOverrides(
  _db: any,
  _workspaceId: string,
  _rootGroupCode: string
): UserClusterOverrideRecord[] {
  return []
}

export function upsertUserClusterOverride(
  _db: any,
  _override: Omit<UserClusterOverrideRecord, 'updatedAt'> & { updatedAt?: number }
): boolean {
  return false
}

export function deleteUserClusterOverride(
  _db: any,
  _workspaceId: string,
  _rootGroupCode: string,
  _overrideId: string
): boolean {
  return false
}

export function incrementalAbsorbNewTagsOnWritePath(
  _db: any,
  _workspaceId: string,
  _rootGroupCode: string,
  _mediaDomain: string,
  newTagKeys: string[],
  _embeddingProfile: string,
  _embeddingDim: number,
  _threshold: number = DEFAULT_CENTROID_ABSORB_THRESHOLD
): { absorbedCount: number; unmatchedCount: number; needsRecluster: boolean } {
  return {
    absorbedCount: 0,
    unmatchedCount: newTagKeys.length,
    needsRecluster: false
  }
}

export function tryIncrementalCentroidAbsorb(
  _snapshots: PanClusterSnapshotRecord[],
  activeTagKeys: string[],
  _tagEmbeddings: Map<string, number[]>,
  _threshold: number = DEFAULT_CENTROID_ABSORB_THRESHOLD
): {
  planClusters: PersistentClusterPlanItem[]
  absorbedCount: number
  unmatchedNewKeys: string[]
} {
  return {
    planClusters: [],
    absorbedCount: 0,
    unmatchedNewKeys: [...activeTagKeys]
  }
}

export function shouldTriggerFullRecluster(
  _unmatchedNewCount: number,
  _totalActiveCount: number
): boolean {
  return false
}

export function applyUserClusterOverrides(
  clusters: PersistentClusterPlanItem[],
  _overrides: UserClusterOverrideRecord[],
  _rootGroupCode: string,
  _mediaDomain: string,
  _activeTagKeySet?: Set<string>
): PersistentClusterPlanItem[] {
  return clusters
}
