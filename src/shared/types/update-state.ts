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
