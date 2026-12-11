/**
 * 运行期分发形态单一权威判定与进程级不可变更新策略
 *
 * 严格依据运行期权威信号判定（process.windowsStore === true / FLATPAK_ID 非空），
 * 严禁使用自然语言、安装路径字符串或环境变量猜测 MSIX/Flatpak 形态。
 */

import * as path from 'node:path'
import type { DistributionChannel } from '../../../shared/types/update-state'

export type { DistributionChannel }

export interface DistributionUpdatePolicy {
  channel: DistributionChannel
  /** 是否由外部应用商店接管二进制本体与引擎可执行文件更新 */
  managedByStore: boolean
  /** AI 模型权重与非可执行资源包是否仍允许应用内按需下载（恒为 true） */
  allowModularResourceDownload: boolean
}

const FLATPAK_EXTERNAL_MOUNT_RE = /^\/(media|mnt|run\/media)(\/|$)/

/**
 * 纯函数判定分发形态与更新策略（支持单测参数注入 env/proc）
 */
export function resolveDistributionUpdatePolicy(
  env: Pick<NodeJS.ProcessEnv, 'FLATPAK_ID'> = process.env,
  proc: { windowsStore?: boolean } = process
): DistributionUpdatePolicy {
  if (proc.windowsStore === true) {
    return Object.freeze({
      channel: 'msix' as const,
      managedByStore: true,
      allowModularResourceDownload: true
    })
  }

  if (Boolean(env.FLATPAK_ID?.trim())) {
    return Object.freeze({
      channel: 'flatpak' as const,
      managedByStore: true,
      allowModularResourceDownload: true
    })
  }

  return Object.freeze({
    channel: 'standalone' as const,
    managedByStore: false,
    allowModularResourceDownload: true
  })
}

let cachedPolicy: Readonly<DistributionUpdatePolicy> | null = null

/**
 * 进程生命周期只读惰性缓存：process.windowsStore 与 FLATPAK_ID 在进程生命周期内不可变
 */
export function getDistributionUpdatePolicy(): Readonly<DistributionUpdatePolicy> {
  if (!cachedPolicy) {
    cachedPolicy = resolveDistributionUpdatePolicy()
  }
  return cachedPolicy
}

/**
 * 测试专用重置接缝（严禁在生产代码中调用）
 */
export function __resetDistributionPolicyForTest(): void {
  cachedPolicy = null
}

/**
 * 判定文件系统错误是否属于目录访问受限（供主进程触发 app:fs-access-denied 非阻断提示）
 * - 全平台捕获 EACCES / EPERM
 * - Flatpak 沙箱中对 /media、/mnt、/run/media 挂载点下的 ENOENT 映射为同类受限访问
 */
export function isFsAccessDeniedError(
  error: unknown,
  dirPath?: string,
  channel: DistributionChannel = getDistributionUpdatePolicy().channel
): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  if (code === 'EACCES' || code === 'EPERM') {
    return true
  }
  if (channel === 'flatpak' && code === 'ENOENT' && typeof dirPath === 'string') {
    const normalizedPath = path.posix.normalize(dirPath.trim())
    return FLATPAK_EXTERNAL_MOUNT_RE.test(normalizedPath)
  }
  return false
}
