/**
 * 设备绑定服务类型定义与平台归一化工具
 * 大文件模块化拆分：从 device-bind-service.ts 原样迁出
 */

import type { ApiErrorCode, ApiErrorParams } from '@firefly/shared'

/**
 * 统一映射桌面端平台枚举：Windows 下 `win32` 映射为 `windows`，避免撞数据库 `devices.platform` CHECK 约束
 */
export function normalizeDevicePlatform(
  platform: NodeJS.Platform | string = process.platform
): string {
  return platform === 'win32' ? 'windows' : platform
}

export interface DeviceBindStatus {
  success: boolean
  bound: boolean
  requires_device_token?: boolean
  slot_index?: number
  account_tier?: string
  device_tier?: string
  status?: 'active' | 'unclaimed' | 'unbound' | 'bound_token_required'
  device_consumed_invitation?: boolean
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}

export interface UnseatedSessionStatus {
  unseated: boolean
  seated?: boolean
  sessionToken?: string
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}

export interface DeviceBindCodeResult {
  success: boolean
  code?: string
  pollSecret?: string
  imageDataUrl?: string
  expiresAt?: string
  deviceLabel?: string
  platform?: string
  machineIdTail?: string
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}

export interface PollBindResultResponse {
  success: boolean
  status?: 'pending' | 'bound' | 'need_evict' | 'requires_email_binding' | 'expired' | 'error'
  bind_session_token?: string
  session_expires_at?: string
  device_token?: string
  session_id?: string
  seated?: boolean
  user?: {
    id: string
    ref_code?: string
    email_canonical?: string
  }
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}

export interface SeatedDeviceItem {
  id: string
  machine_id_tail: string
  slot_index: number
  device_label: string
  platform: string
  is_locked: boolean
  bound_at: string
  last_seen_at?: string
  is_current_machine: boolean
}

export interface ListSeatedDevicesResponse {
  success: boolean
  devices?: SeatedDeviceItem[]
  slot_limit?: number
  active_count?: number
  unbind_cost?: number
  slot_addon_cost?: number
  is_locked?: boolean
  tier?: string
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}

export interface SeatDeviceResponse {
  success: boolean
  seated?: boolean
  already_seated?: boolean
  takeover?: boolean
  evicted?: boolean
  replayed?: boolean
  need_evict?: boolean
  cost?: number
  balance_after?: number
  slot_index?: number
  slot_limit?: number
  unbind_cost?: number
  slot_addon_cost?: number
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}

export interface BuyDeviceSlotAddonResponse {
  success: boolean
  purchased?: boolean
  replayed?: boolean
  already_seated?: boolean
  seated?: boolean
  takeover?: boolean
  cost?: number
  balance_after?: number
  slot_limit?: number
  slot_index?: number | null
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}

export interface SendEmailOtpResponse {
  success: boolean
  cooldown_seconds?: number
  expires_in_seconds?: number
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}

export interface CompleteEmailBindingResponse {
  success: boolean
  status?: string
  seated?: boolean
  need_evict?: boolean
  contact_channel?: 'email' | 'wechat_oa'
  device_token?: string
  user?: {
    id: string
    ref_code?: string
    email_canonical?: string
    contact_channel?: 'email' | 'wechat_oa'
  }
  invitation_result?: {
    success: boolean
    error_code?: ApiErrorCode | (string & {})
    params?: ApiErrorParams
    message?: string
  }
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}
