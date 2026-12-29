/**
 * Open-Source Lite Stub for `@pro/ai/alight-bundled-model-bootstrap`.
 * 社区版（无 Pro 私有子模块）下返回 fail-closed 降级结果，不执行任何文件复制。
 */

export interface BundledReadyFileEntry {
  relativePath: string
  size: number
}

export interface BundledReadyMarker {
  version: number
  algo: string
  resourceId: string
  sharedSubDir: string
  digest: string
  fileCount: number
  totalBytes: number
  buildId?: string
  files?: BundledReadyFileEntry[]
  generatedAt?: string
}

export interface BundledModelManifest {
  moduleId: 'engine_gemma_unified'
  version: string
  dim: number
  files: Array<{
    relativePath: string
    sha256: string
    sizeBytes?: number
  }>
}

export type TrustReadyVerifyMode = 'trust_ready_fast_hit' | 'full_sha256_fallback' | 'failed'

export interface TrustReadyVerifyResult {
  ok: boolean
  mode: TrustReadyVerifyMode
  resourceDir: string
  resourceId?: string
  sharedSubDir?: string
  buildId?: string
  digest?: string
  copiedBytes: 0
  error?: string
}

export interface BundledModelBootstrapResult {
  ok: boolean
  moduleId: 'engine_gemma_unified'
  version?: string
  dim?: number
  targetDir?: string
  resolvedResourceDir?: string
  epoch: number
  copiedFiles: string[]
  copiedBytes: 0
  verifyMode?: TrustReadyVerifyMode
  error?: string
}

export function verifyBundledSharedResourceTrustReady(options: {
  resourceDir: string
  expectedBuildId?: string
  expectedResourceId?: string
  expectedSharedSubDir?: string
}): TrustReadyVerifyResult {
  return {
    ok: false,
    mode: 'failed',
    resourceDir: options.resourceDir,
    copiedBytes: 0,
    error: 'Bundled model Trust-Ready verification is only available in Pro edition'
  }
}

export function bootstrapAlightBundledModel(_options: {
  bundledDir: string
  targetModelsDir?: string
  expectedBuildId?: string
  onRegisterEpoch?: (epoch: {
    epoch: number
    moduleId: string
    version: string
    dim: number
  }) => void
}): BundledModelBootstrapResult {
  return {
    ok: false,
    moduleId: 'engine_gemma_unified',
    epoch: 1,
    copiedFiles: [],
    copiedBytes: 0,
    verifyMode: 'failed',
    error: 'Bundled model bootstrap is only available in Pro edition'
  }
}
