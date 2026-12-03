/**
 * ClusterNamePolisher CE 存根（`@pro/smart-clustering/cluster-name-polisher`）
 *
 * 【存根对称性（D-07）】与 Pro 版保持完全相同的导出符号与签名。
 */
import { t } from '@app/languages'

export interface PolishDirectorySkeletonInput {
  id: string
  parentId: string
  currentName: string
  fileCount: number
  topKeywords?: string[]
  sampleFileNames?: string[]
}

export interface PolishClusterNamesRequest {
  directories: PolishDirectorySkeletonInput[]
  prompt?: string
  excludedDirIds?: string[]
}

export interface PolishClusterNamesResponse {
  success: boolean
  renames: Record<string, string>
  payloadBytes?: number
  error?: string
}

export function buildPolishPayload(
  _directories: PolishDirectorySkeletonInput[],
  _prompt?: string,
  _excludedDirIds: string[] = []
): { items: PolishDirectorySkeletonInput[]; payloadJson: string; payloadBytes: number } {
  const payloadJson = JSON.stringify({ directories: [] })
  return { items: [], payloadJson, payloadBytes: Buffer.byteLength(payloadJson, 'utf8') }
}

export function sanitizePolishedRenames(
  _rawRenames: Record<string, unknown>,
  _allDirectories: PolishDirectorySkeletonInput[],
  _excludedDirIds: string[] = []
): Record<string, string> {
  return {}
}

export async function polishClusterDirectoryNames(
  _req: PolishClusterNamesRequest,
  _customCompletion?: (prompt: string) => Promise<string>
): Promise<PolishClusterNamesResponse> {
  return {
    success: false,
    renames: {},
    payloadBytes: 0,
    error: t('目录名优化服务暂不可用，已保留原目录名')
  }
}
