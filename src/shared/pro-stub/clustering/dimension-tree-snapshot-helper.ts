import type Database from 'better-sqlite3'
import type {
  DimensionGroup,
  DimensionGroupsPatchEvent,
  GetDimensionGroupsOptions
} from '@firefly/types'

/**
 * 开源构建最小降级存根（`@pro/clustering/dimension-tree-snapshot-helper`，真实实现位于 `apps/desktop/pro/src/clustering/`）
 */
export const DIMENSION_TREE_SNAPSHOT_SCHEMA_SIG = 'dim_tree_snap_v4'
export const DIMENSION_TREE_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024

/**
 * 开源构建恒等桩版本号：严格固定为 1（绝不返回 0，避免与存量缺版本快照默认值 0 冲突导致无限重建）
 */
export const PAN_OPEN_TAG_FILTER_RULE_VERSION = 1

export function isDeviceModelCodeNoise(_rawName: string): boolean {
  return false
}

export function isNegatedAcousticOrVisualNoise(_rawName: string): boolean {
  return false
}

export function isOpenTagNoiseForCluster(_rawName: string, _tagCode?: string): boolean {
  return false
}

export function isClusterMedoidNameBlocked(
  _rawName: string,
  _namingTier?: string,
  _tagCode?: string
): boolean {
  return false
}

export interface EffectiveWorkspaceScope {
  workspaceId?: number
  effectiveSubDirectoryPath?: string
  normalizedDirPath: string
}

export interface SnapshotPayloadData {
  groups: DimensionGroup[]
  pathCountMap?: Record<string, number>
  analyzedFilesCount?: number
  panClusterEdges?: Record<string, string[]>
}

export function serializePanClusterEdges(
  _map?: Map<string, Set<string>> | null
): Record<string, string[]> | undefined {
  return undefined
}

export function mergePanClusterEdgesIntoMap(
  _target: Map<string, Set<string>>,
  _edges?: Record<string, string[]> | Map<string, Set<string>> | null
): void {}

export function extractPanClusterEdgesFromGroups(
  _groups: DimensionGroup[]
): Record<string, string[]> {
  return {}
}

export function resolvePanClusterMemberCodesFromDb(
  _db: Database.Database,
  _tag: {
    code?: string
    tagValue?: string
    codePath?: string
    meta?: { clusterId?: string; isClusterNode?: boolean; isPanCluster?: boolean }
  },
  _workspaceId?: number | string,
  _embeddingProfile?: string
): string[] {
  return []
}

export interface LoadedDimensionTreeSnapshot {
  scopeKey: string
  treeRev: number
  schemaSig: string
  sourceQuality: 'omni_full'
  payload: SnapshotPayloadData
  updatedAt: number
}

export function resolveShowMissingFiles(): boolean {
  return true
}

export function resolveActiveEmbeddingProfileKey(): string {
  return 'classic_light'
}

export function computeBusinessDataBaseline(_db: Database.Database): string | null {
  return null
}

export function applyPersistedPanSnapshotsReadOnly(
  _db: Database.Database,
  panDimGroups: DimensionGroup[],
  _pathCountMap: Record<string, number>,
  _wsKey: string | undefined,
  _embeddingProfile: string,
  _getGroupRootCodeFn: (g: DimensionGroup) => string,
  _scopeFilter?: { joinSql: string; whereSql: string; params: any[] }
): {
  needsBackgroundRefresh: boolean
  foldedGroupCount: number
  clusterChildrenEdges: Map<string, Set<string>>
} {
  return {
    needsBackgroundRefresh: panDimGroups.length > 0,
    foldedGroupCount: 0,
    clusterChildrenEdges: new Map()
  }
}

export function resolveEffectiveWorkspaceScope(
  _db: Database.Database,
  opts?: Pick<GetDimensionGroupsOptions, 'workspaceId' | 'workspaceDirectoryPath'>
): EffectiveWorkspaceScope {
  return {
    workspaceId:
      opts?.workspaceId !== undefined && opts?.workspaceId !== null && `${opts.workspaceId}` !== ''
        ? Number(opts.workspaceId)
        : undefined,
    normalizedDirPath: opts?.workspaceDirectoryPath?.trim() || ''
  }
}

export function buildWorkspaceFilesScopeWhere(
  db: Database.Database,
  opts: Pick<
    GetDimensionGroupsOptions,
    'workspaceId' | 'workspaceDirectoryPath' | 'virtualDirectoryId'
  >,
  _showMissing: boolean
): { joinSql: string; whereSql: string; params: any[]; scope: EffectiveWorkspaceScope } {
  return {
    joinSql: '',
    whereSql: 'wf.is_analyzed = 1 AND wf.is_ignored = 0',
    params: [],
    scope: resolveEffectiveWorkspaceScope(db, opts)
  }
}

export function queryAnalyzedFilesCountScoped(
  _db: Database.Database,
  _opts: Pick<
    GetDimensionGroupsOptions,
    'workspaceId' | 'workspaceDirectoryPath' | 'virtualDirectoryId'
  >,
  _showMissing: boolean
): number {
  return 0
}

export function canUsePersistentSnapshot(_opts?: GetDimensionGroupsOptions): boolean {
  return false
}

export function buildDimensionTreeScopeKey(
  db: Database.Database,
  opts: GetDimensionGroupsOptions,
  _showMissing: boolean,
  _locale: string
): { scopeKey: string; scope: EffectiveWorkspaceScope } {
  return {
    scopeKey: '',
    scope: resolveEffectiveWorkspaceScope(db, opts)
  }
}

export function getCurrentDimensionTreeRev(_db: Database.Database): number {
  return 1
}

export async function readDimensionTreeSnapshot(
  _db: Database.Database,
  _scopeKey: string
): Promise<LoadedDimensionTreeSnapshot | null> {
  return null
}

export async function writeDimensionTreeSnapshotAsync(
  _db: Database.Database,
  _params: {
    scopeKey: string
    workspaceId?: number | string
    treeRev: number
    sourceQuality: 'omni_full' | 'sqlite_fallback'
    payload: SnapshotPayloadData
  }
): Promise<boolean> {
  return false
}

export function broadcastDimensionGroupsPatch(_event: DimensionGroupsPatchEvent): void {}
