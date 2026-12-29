/**
 * 开源构建最小降级存根（`@pro/clustering/smart-cluster-intent-planner`，真实实现位于 `apps/desktop/pro/src/clustering/`）
 */
export type ClusterIntentAxis =
  | 'file_type'
  | 'year'
  | 'year_month'
  | 'project'
  | 'author'
  | 'location'
  | 'color'
  | 'language'

export type ClusterFilterCategory = 'document' | 'image' | 'video' | 'audio' | 'code'

export interface ClusterIntentFilters {
  yearMin?: number
  yearMax?: number
  fileCategory?: ClusterFilterCategory
}

export interface ParsedClusterIntent {
  filters: ClusterIntentFilters
  hasFilters: boolean
  axes: ClusterIntentAxis[]
  residualTopic: string
  hasExplicitAxes: boolean
}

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

export function parseSmartClusterIntent(prompt?: string): ParsedClusterIntent {
  return {
    filters: {},
    hasFilters: false,
    axes: [],
    residualTopic: (prompt || '').trim(),
    hasExplicitAxes: false
  }
}

export function matchesIntentFilters(
  _file: IntentFileRecord,
  _filters: ClusterIntentFilters
): boolean {
  return true
}

export function resolveHardAxisBucket(
  _axis: Exclude<ClusterIntentAxis, 'project'>,
  _file: IntentFileRecord
): string {
  return ''
}

export function tryResolveProjectBucketsFromPaths(
  _files: IntentFileRecord[]
): Map<string, IntentFileRecord[]> | null {
  return null
}

export function enforceAxisBucketQuota<T>(
  buckets: Map<string, T[]>,
  _maxBuckets: number,
  _overflowLabel = 'Other'
): Array<[string, T[]]> {
  return Array.from(buckets.entries())
}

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

export async function buildIntentAxisDirectoryTree(_params: BuildIntentAxisTreeParams): Promise<{
  directories: IntentTreeNode[]
  clusterCount: number
  durationMs: number
  filterZeroHit?: boolean
  summaryOverride?: string
}> {
  return {
    directories: [],
    clusterCount: 0,
    durationMs: 0
  }
}
