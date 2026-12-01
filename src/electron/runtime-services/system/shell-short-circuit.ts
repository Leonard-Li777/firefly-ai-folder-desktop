/**
 * Desktop AutoUpdateService 分平台复合短路判定引擎 (shell-short-circuit.ts)
 *
 * 严格遵循 Spec v2.8 §2.3(3) & §3.2 优先级裁决：
 *   前置单调门禁 -> 优先级 0 (legacy schema) -> 优先级 1 (minVersion Fail-Closed & 强更)
 *   -> 优先级 1.5 (identity_missing / manual_broken_fallback / needsShellUpgrade)
 *   -> 优先级 2 (分平台 64-hex privateContentSha && shellBuildSha 复合短路)
 */

export interface BundledBuildIdentity {
  schemaVersion: 2
  version: string
  shellBuildSha: string
  publicResourcesSha: string
  privateContentSha: string
  privateResourcesCommitSha: string
  releaseSnapshotId: string
  builtAt: string
}

export interface LatestJsonExtension {
  schemaVersion: 2
  version: string
  shellBuildSha: string
  publicResourcesSha: string
  privateContentShaByPlatform: Record<string, string>
  privateResourcesCommitSha: string
  releaseSnapshotId: string
  minVersion: string
  bundledEngines: { 'firefly-omni': string; 'firefly-ai-engine': string }
}

export type ShellDecision =
  | { action: 'not-available'; reason: 'remote_not_newer' }
  | {
      action: 'full-upgrade'
      reason:
        | 'legacy_schema_conservative'
        | 'mandatory_min_version'
        | 'identity_missing'
        | 'engine_requires_newer_shell'
        | 'shell_changed'
        | 'private_content_changed'
        | 'manual_broken_fallback'
    }
  | { action: 'hot-engine-only'; reason: 'same_shell_and_private_content' }

export interface EvaluateShellShortCircuitInput {
  localIdentity: BundledBuildIdentity | null
  currentPlatform: string
  remoteVersion: string
  remoteSchemaVersion?: number
  remoteShellBuildSha?: string
  remotePrivateContentShaByPlatform?: Record<string, string>
  remoteMinVersion: string
  needsShellUpgrade: boolean
  isManual: boolean
  hasBrokenEngine: boolean
}

const HEX_64_RE = /^[0-9a-f]{64}$/i

function parseSemver(v: string | undefined | null): [number, number, number] | null {
  if (typeof v !== 'string') return null
  const m = v
    .trim()
    .replace(/^v/, '')
    .match(/^(\d+)\.(\d+)\.(\d+)$/)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

export function evaluateShellShortCircuit(input: EvaluateShellShortCircuitInput): ShellDecision {
  const {
    localIdentity,
    currentPlatform,
    remoteVersion,
    remoteSchemaVersion,
    remoteShellBuildSha,
    remotePrivateContentShaByPlatform,
    remoteMinVersion,
    needsShellUpgrade,
    isManual,
    hasBrokenEngine
  } = input

  const parsedRemote = parseSemver(remoteVersion)
  const parsedLocal = localIdentity ? parseSemver(localIdentity.version) : null

  // 前置单调门禁（除 identity_missing 外，远端版本 <= 本地版本直接返回 not-available）
  if (
    localIdentity !== null &&
    parsedRemote &&
    parsedLocal &&
    compareSemver(parsedRemote, parsedLocal) <= 0
  ) {
    return { action: 'not-available', reason: 'remote_not_newer' }
  }

  // 优先级 0：旧 Schema 回滚兼容层
  if (!remoteSchemaVersion || remoteSchemaVersion < 2) {
    return { action: 'full-upgrade', reason: 'legacy_schema_conservative' }
  }

  // 优先级 1：minVersion Fail-Closed 与强更最高优
  const parsedMin = parseSemver(remoteMinVersion)
  if (!parsedMin) {
    if (localIdentity !== null) {
      const err = new Error(
        `ERR_LATEST_MINVERSION_INVALID: 远端 latest.json 的 minVersion 非法: "${remoteMinVersion}"`
      ) as Error & { code?: string }
      err.code = 'ERR_LATEST_MINVERSION_INVALID'
      throw err
    }
    return { action: 'full-upgrade', reason: 'identity_missing' }
  }
  if (localIdentity !== null && parsedLocal && compareSemver(parsedLocal, parsedMin) < 0) {
    return { action: 'full-upgrade', reason: 'mandatory_min_version' }
  }

  // 优先级 1.5：身份缺失、受损兜底与引擎壳门槛联动
  if (localIdentity === null) {
    return { action: 'full-upgrade', reason: 'identity_missing' }
  }
  if (isManual && hasBrokenEngine) {
    return { action: 'full-upgrade', reason: 'manual_broken_fallback' }
  }
  if (needsShellUpgrade) {
    return { action: 'full-upgrade', reason: 'engine_requires_newer_shell' }
  }

  // 优先级 2：分平台内容级复合短路
  const remotePlatformPrivSha = remotePrivateContentShaByPlatform?.[currentPlatform]
  if (!remotePlatformPrivSha || !HEX_64_RE.test(remotePlatformPrivSha)) {
    return { action: 'full-upgrade', reason: 'private_content_changed' }
  }
  if (!remoteShellBuildSha || localIdentity.shellBuildSha !== remoteShellBuildSha) {
    return { action: 'full-upgrade', reason: 'shell_changed' }
  }
  if (localIdentity.privateContentSha !== remotePlatformPrivSha) {
    return { action: 'full-upgrade', reason: 'private_content_changed' }
  }

  return { action: 'hot-engine-only', reason: 'same_shell_and_private_content' }
}
