/**
 * VirtualDirectoryCentroidService CE 存根（`@pro/smart-clustering/virtual-directory-centroid-service`）
 *
 * 【存根对称性（D-07）】与 Pro 版保持完全相同的导出符号与签名。
 */
import type Database from 'better-sqlite3'
import type { IntentFileRecord } from '@runtime/filesystem/virtual-directory-service/smart-cluster-intent-planner'

export const DEFAULT_CENTROID_SIMILARITY_THRESHOLD = 0.68

export interface LeafCentroidInput {
  relativePath: string
  embeddings: number[][]
}

export interface SaveCentroidsParams {
  workspaceId: number
  virtualDirectoryId: number
  leafClusters: LeafCentroidInput[]
  embeddingProfile: string
  embeddingDim: number
  intentConfig?: Record<string, unknown> | null
  similarityThreshold?: number
  autoRouteEnabled: boolean
}

export interface AutoRouteFileParams {
  workspaceId: number
  fileId: number
  fileFingerprint: string
  canonicalVectorState: 'ready' | 'visual_only' | string | null
  fileEmbedding: number[] | Float32Array | null
  embeddingProfile: string
  embeddingDim: number
  fileRecord?: Partial<IntentFileRecord> | null
}

export interface AutoRouteOutcome {
  virtualDirectoryId: number
  routedPath: string
  matchedBy: 'explicit_axis' | 'centroid' | 'unclassified'
  similarity: number
  fusionMode?: 'vector_only' | 'fused' | 'oos_vetoed'
  oosVetoed?: boolean
}

export function l2NormalizeVector(vec: ArrayLike<number>): Float32Array {
  return Float32Array.from(vec as ArrayLike<number>)
}

export function computeNormalizedCentroid(
  _embeddings: number[][],
  _expectedDim: number
): Float32Array | null {
  return null
}

export function encodeCentroidBlob(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function decodeCentroidBlob(blob: Buffer | Uint8Array): Float32Array {
  const bytes = blob.byteLength - (blob.byteLength % 4)
  return new Float32Array(bytes / 4)
}

export function cosineSimilarityNormalized(_a: Float32Array, _b: Float32Array): number {
  return 0
}

export function saveCentroidsForVirtualDirectory(
  _db: Database.Database,
  _params: SaveCentroidsParams
): number {
  return 0
}

export function routeFileToAutoVirtualDirectories(
  _db: Database.Database,
  _params: AutoRouteFileParams
): AutoRouteOutcome[] {
  return []
}

export async function routeFileToAutoVirtualDirectoriesWithFusion(
  _db: Database.Database,
  _params: AutoRouteFileParams,
  _fusionOptions?: Record<string, unknown>
): Promise<AutoRouteOutcome[]> {
  return []
}

export function cascadeRenameCentroidPath(
  _db: Database.Database,
  _virtualDirectoryId: number,
  _oldRelativePath: string,
  _newRelativePath: string
): number {
  return 0
}

export function cascadeDeleteCentroidPath(
  _db: Database.Database,
  _virtualDirectoryId: number,
  _deletedRelativePath: string
): number {
  return 0
}
