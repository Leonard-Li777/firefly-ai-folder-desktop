/**
 * 客户端分发形态与自动更新状态共享类型契约
 *
 * 严禁导入任何 electron 或 node:* 运行时模块，供主进程、Preload 与渲染层共同消费。
 */

export type DistributionChannel = 'standalone' | 'msix' | 'flatpak'

export type UpdateTrack = 'r2' | 'github'

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error'

export interface UpdateProgress {
  percent: number
  transferred: number
  total: number
  bytesPerSecond: number
}

export interface UpdateStatePayload {
  status: UpdateStatus
  currentVersion: string
  latestVersion: string | null
  minVersion: string | null
  isMandatory: boolean
  progress: UpdateProgress | null
  error: string | null
  currentTrack: UpdateTrack
  downloadedFilePath: string | null
  releaseNotes: string | null
  releaseDate: string | null
  /** 是否由外部应用商店（Microsoft Store MSIX / Flathub Flatpak）托管更新 */
  managedByStore: boolean
  /** 当前运行期分发形态 */
  distributionChannel: DistributionChannel
  /** 独立版是否启用后台自动更新（商店托管态恒为 false） */
  autoUpdateEnabled: boolean
}

export interface FsAccessDeniedPayload {
  code: 'FS_ACCESS_DENIED'
  channel: DistributionChannel
  dirPath?: string
}

/** Microsoft Store 商品唯一事实源 */
export const MS_STORE_PRODUCT_ID = '9PNFBHMK00BX' as const

/** Microsoft Store 客户端协议直达链接（open-external 仅允许严格全等放行） */
export const MS_STORE_PDP_URI = 'ms-windows-store://pdp/?ProductId=9PNFBHMK00BX' as const

/** Microsoft Store 网页版回退链接 */
export const MS_STORE_WEB_URL = 'https://apps.microsoft.com/detail/9PNFBHMK00BX' as const

/**
 * 判断更新状态是否属于应用商店托管形态（MSIX / Flatpak）
 */
export function isStoreManagedState(state: UpdateStatePayload | null | undefined): boolean {
  if (!state) return false
  return state.managedByStore === true || state.distributionChannel !== 'standalone'
}

/**
 * 渲染层 Fail-Closed 门禁：仅当状态已就绪且确认为 standalone 形态时，才允许展示更新入口与下载提示
 */
export function canUseStandaloneUpdater(
  state: UpdateStatePayload | null | undefined
): state is UpdateStatePayload {
  return state !== null && state !== undefined && !isStoreManagedState(state)
}

const STRICT_THREE_PART_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const MSIX_FOUR_PART_ZERO_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.0$/

export interface NextVersionChannelInput {
  version?: string | null
  msixVersion?: string | null
  flatpakVersion?: string | null
  releaseNotes?: string[] | null
  msixReleaseNotes?: string[] | null
  flatpakReleaseNotes?: string[] | null
}

/**
 * 严格三段式正式版 SemVer 归一化校验（无前导零；剥离前导 v/V；将 MSIX 末段 .0 规范化为三段）
 */
export function normalizeStrictSemver(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  let normalized = raw.trim().replace(/^[vV]+/, '')
  if (MSIX_FOUR_PART_ZERO_SEMVER_RE.test(normalized)) {
    normalized = normalized.slice(0, -2)
  }
  return STRICT_THREE_PART_SEMVER_RE.test(normalized) ? normalized : null
}

/**
 * 按分发渠道解析目标版本号；msix/flatpak 严禁回落读取 version
 */
export function resolveTargetVersionForChannel(
  nextVersion: NextVersionChannelInput | null | undefined,
  channel: DistributionChannel
): string | null {
  if (!nextVersion) return null
  const raw =
    channel === 'msix'
      ? nextVersion.msixVersion
      : channel === 'flatpak'
        ? nextVersion.flatpakVersion
        : nextVersion.version
  return normalizeStrictSemver(raw)
}

/**
 * 统一从全局配置对象中提取 NextVersionChannelInput（兼容 nextVersion / NEXT_VERSION 大小写键）
 */
export function selectNextVersionInfo(
  config: Record<string, unknown> | null | undefined
): NextVersionChannelInput | null {
  if (!config || typeof config !== 'object') return null
  const candidate = config.nextVersion ?? config.NEXT_VERSION
  if (!candidate || typeof candidate !== 'object') return null
  return candidate as NextVersionChannelInput
}

export interface ChannelChangelogSnapshot {
  targetVersion: string
  /** 仅当存在对应渠道非空日志或与 standalone 版本对齐时返回非空数组，错位窗口或空日志时返回 null */
  releaseNotes: string[] | null
}

function pickNonEmptyNotes(notes: string[] | null | undefined): string[] | null {
  return Array.isArray(notes) && notes.length > 0 ? notes : null
}

/**
 * 供 FooterUpdateStatus（via deriveFooterUpdateViewModel）与 about-dialog.tsx「查看更新日志」共同复用的渠道版本/日志纯解析器
 */
export function resolveChannelChangelog(
  nextVersion: NextVersionChannelInput | null | undefined,
  channel: DistributionChannel
): ChannelChangelogSnapshot | null {
  const targetVersion = resolveTargetVersionForChannel(nextVersion, channel)
  if (!targetVersion || !nextVersion) return null

  if (channel === 'standalone') {
    return {
      targetVersion,
      releaseNotes: pickNonEmptyNotes(nextVersion.releaseNotes)
    }
  }

  const channelSpecificNotes =
    channel === 'msix'
      ? pickNonEmptyNotes(nextVersion.msixReleaseNotes)
      : pickNonEmptyNotes(nextVersion.flatpakReleaseNotes)
  if (channelSpecificNotes) {
    return { targetVersion, releaseNotes: channelSpecificNotes }
  }

  const standaloneVersion = resolveTargetVersionForChannel(nextVersion, 'standalone')
  const alignedReleaseNotes =
    standaloneVersion !== null && targetVersion === standaloneVersion
      ? pickNonEmptyNotes(nextVersion.releaseNotes)
      : null

  return {
    targetVersion,
    releaseNotes: alignedReleaseNotes
  }
}

export type FooterUpdateViewModel =
  | { kind: 'hidden' }
  | { kind: 'v4'; status: 'downloading' | 'downloaded' | 'installing' }
  | {
      kind: 'v3'
      channel: DistributionChannel
      targetVersion: string
      /** 仅当存在对应渠道日志或与 standalone 版本对齐时返回非空数组，错位窗口或空日志时返回 null 由 UI 展示合规降级文案 */
      releaseNotes: string[] | null
      showBadge: boolean
    }

/**
 * Footer 右下角更新提示判别联合视图模型（零 DOM / 零 localStorage 纯函数）
 */
export function deriveFooterUpdateViewModel(input: {
  appUpdateState: UpdateStatePayload | null
  nextVersion: NextVersionChannelInput | null | undefined
  currentVersion: string
  dismissedVersion: string | null
  compareVersions: (a: string, b: string) => number
}): FooterUpdateViewModel {
  const { appUpdateState, nextVersion, currentVersion, dismissedVersion, compareVersions } = input
  if (appUpdateState === null) {
    return { kind: 'hidden' }
  }

  const rawChannel = appUpdateState.distributionChannel
  const isStandalone = canUseStandaloneUpdater(appUpdateState)
  if (isStandalone) {
    if (
      appUpdateState.status === 'downloading' ||
      appUpdateState.status === 'downloaded' ||
      appUpdateState.status === 'installing'
    ) {
      return { kind: 'v4', status: appUpdateState.status }
    }
    if (appUpdateState.autoUpdateEnabled) {
      return { kind: 'hidden' }
    }
  }

  const channel: DistributionChannel = isStandalone ? 'standalone' : rawChannel
  const changelog = resolveChannelChangelog(nextVersion, channel)
  const normalizedCurrent = normalizeStrictSemver(currentVersion)
  if (!changelog || !normalizedCurrent) {
    return { kind: 'hidden' }
  }

  if (compareVersions(changelog.targetVersion, normalizedCurrent) !== 1) {
    return { kind: 'hidden' }
  }

  const normalizedDismissed = normalizeStrictSemver(dismissedVersion)
  return {
    kind: 'v3',
    channel,
    targetVersion: changelog.targetVersion,
    releaseNotes: changelog.releaseNotes,
    showBadge: normalizedDismissed !== changelog.targetVersion
  }
}
