// @doc-anchor: docs/specs/user-membership-and-multi-device-management-spec.md#44-已登录设备离线冷启动与-30-天软提示
// @doc-anchor: docs/specs/user-based-invitation-and-mandatory-email-binding-spec.md
import os from 'os'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'crypto'
import { app, safeStorage } from 'electron'
import { WORKSPACE_CONSTANTS } from '@firefly/server'
import {
  API_ERROR_CODES,
  logger,
  LogCategory,
  getSharedSchemaName,
  parseApiError,
  parseFunctionInvokeError,
  type ApiErrorCode,
  type ApiErrorParams
} from '@firefly/shared'
import { SystemIdentityService } from './system-identity-service'
import { RemoteConfigService } from './remote-config-service'
import { createSupabaseClient } from './supabase-client-factory'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { SupabaseClient } from '@supabase/supabase-js'
import { getMainWindow } from '../../main/window'
import {
  isRegionConfirmed,
  resolveAppRegion,
  resolveAuthTargetRegion,
  beginAuthAttempt,
  getCurrentAuthAttempt,
  isCurrentAttempt,
  getAuthAbortSignal,
  setPendingDeviceToken,
  type AppRegion
} from '../../main/worktree-env'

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
  zombie_exempt?: boolean
  bound_at: string
  last_seen_at?: string
  is_current_machine: boolean
}

export interface ListSeatedDevicesResponse {
  success: boolean
  devices?: SeatedDeviceItem[]
  slot_limit?: number
  active_count?: number
  monthly_unbind_limit?: number
  monthly_unbind_remaining?: number
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}

export interface SeatDeviceResponse {
  success: boolean
  seated?: boolean
  takeover?: boolean
  need_evict?: boolean
  slot_index?: number
  monthly_unbind_limit?: number
  monthly_unbind_remaining?: number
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

export class DeviceBindService {
  private static instance: DeviceBindService | null = null
  /**
   * 独立未入座（unseated）凭据槽内存缓存：
   * 满槽 SLOT_LIMIT_REACHED 返回的临时 device_token 仅驻留此独立槽位（并经 safeStorage 加密落盘），
   * 绝不覆盖既有 30 天正式 seated 凭据（DEVICE_AUTH_TOKEN），也绝不下发给渲染进程。
   */
  private unseatedDeviceToken: string | null = null
  private unseatedTokenLoaded = false

  private constructor() {}

  public static getInstance(): DeviceBindService {
    if (!DeviceBindService.instance) {
      DeviceBindService.instance = new DeviceBindService()
    }
    return DeviceBindService.instance
  }

  private getClient(): SupabaseClient {
    const sharedClient = RemoteConfigService.getInstance().getSupabaseClient()
    if (sharedClient) {
      return sharedClient
    }
    const identityService = SystemIdentityService.getInstance()
    return createSupabaseClient(
      WORKSPACE_CONSTANTS.SUPABASE_URL,
      WORKSPACE_CONSTANTS.SUPABASE_ANON_KEY,
      identityService.getMachineId(),
      identityService.getSignature()
    )
  }

  /**
   * 尝试无损读取 Edge Function 4xx/5xx 响应体中的业务附加字段（如 need_evict / monthly_unbind_*），
   * 避免消耗 error.context.json() 影响 parseFunctionInvokeError 解析。
   */
  private async peekFunctionErrorExtras(error: any): Promise<Record<string, any> | null> {
    try {
      const ctx = error?.context
      if (ctx && typeof ctx.clone === 'function') {
        const parsed = await ctx.clone().json()
        if (parsed && typeof parsed === 'object') {
          return parsed
        }
      }
    } catch {
      // ignore clone/parse errors; parseFunctionInvokeError will handle the primary body
    }
    return null
  }

  /**
   * 获取独立 unseated 凭据加密存储文件路径（位于当前 worktree 隔离后的 userData 目录）
   */
  private getUnseatedTokenFilePath(): string | null {
    try {
      if (typeof app !== 'undefined' && typeof app?.getPath === 'function') {
        const userDataDir = app.getPath('userData')
        if (userDataDir) {
          return path.join(userDataDir, '.intl-unseated-token.enc')
        }
      }
    } catch {
      // 单测或非完整 Electron 环境下回退至纯内存槽位
    }
    return null
  }

  /**
   * 持久化满槽未入座（unseated）临时凭据至独立 safeStorage 槽位，不覆盖既有 seated DEVICE_AUTH_TOKEN
   */
  public async setUnseatedDeviceToken(token: string): Promise<void> {
    const trimmed = (token || '').trim()
    this.unseatedDeviceToken = trimmed.length > 0 ? trimmed : null
    this.unseatedTokenLoaded = true

    const filePath = this.getUnseatedTokenFilePath()

    try {
      if (!this.unseatedDeviceToken) {
        if (filePath) {
          await fs.promises.unlink(filePath).catch((err: any) => {
            if (err?.code !== 'ENOENT') throw err
          })
        }
        return
      }
      if (
        typeof safeStorage !== 'undefined' &&
        typeof safeStorage?.isEncryptionAvailable === 'function' &&
        safeStorage.isEncryptionAvailable()
      ) {
        if (!filePath) return
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
        const encrypted = safeStorage.encryptString(this.unseatedDeviceToken)
        await fs.promises.writeFile(filePath, encrypted)
      } else {
        logger.warn(
          LogCategory.SYSTEM,
          '[DeviceBindService] safeStorage 不可用，unseated 凭据仅驻留内存，不落明文盘'
        )
        if (filePath) {
          await fs.promises.unlink(filePath).catch((err: any) => {
            if (err?.code !== 'ENOENT') throw err
          })
        }
      }
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 持久化独立 unseated 凭据槽异常:', err)
    }
  }

  /**
   * 异步懒加载独立 unseated 凭据槽（仅主进程内部使用，绝不下发渲染进程）
   */
  private async ensureUnseatedDeviceTokenLoaded(): Promise<string | null> {
    if (!this.unseatedTokenLoaded) {
      this.unseatedTokenLoaded = true
      const filePath = this.getUnseatedTokenFilePath()
      if (
        filePath &&
        typeof safeStorage !== 'undefined' &&
        typeof safeStorage?.isEncryptionAvailable === 'function' &&
        safeStorage.isEncryptionAvailable()
      ) {
        try {
          const raw = await fs.promises.readFile(filePath)
          if (raw.length > 0) {
            const decrypted = safeStorage.decryptString(raw)
            this.unseatedDeviceToken = decrypted.trim() || null
          }
        } catch (err: any) {
          if (err?.code !== 'ENOENT') {
            logger.warn(
              LogCategory.SYSTEM,
              '[DeviceBindService] 读取独立 unseated 凭据槽异常:',
              err
            )
          }
          this.unseatedDeviceToken = null
        }
      }
    }
    return this.unseatedDeviceToken
  }

  /**
   * 读取内存中的独立 unseated 凭据槽（仅主进程内部使用，绝不下发渲染进程）
   */
  public getUnseatedDeviceToken(): string | null {
    return this.unseatedDeviceToken
  }

  /**
   * 仅清理独立 unseated 凭据槽（绝不触碰既有 30 天正式 seated DEVICE_AUTH_TOKEN）
   */
  public async clearUnseatedDeviceToken(): Promise<void> {
    this.unseatedDeviceToken = null
    this.unseatedTokenLoaded = true
    const filePath = this.getUnseatedTokenFilePath()
    if (!filePath) return
    try {
      await fs.promises.unlink(filePath).catch((err: any) => {
        if (err?.code !== 'ENOENT') throw err
      })
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 清理独立 unseated 凭据槽异常:', err)
    }
  }

  /**
   * 安全持久化正式 seated 设备凭据 (Windows 平台通过 safeStorage 自动加密，直写 ConfigOrchestrator 单一事实源)
   */
  public async setDeviceToken(token: string): Promise<void> {
    try {
      await ConfigOrchestrator.getInstance().updateValue('DEVICE_AUTH_TOKEN', token)
    } catch (err) {
      logger.error(LogCategory.SYSTEM, '[DeviceBindService] 持久化 DEVICE_AUTH_TOKEN 异常:', err)
      throw err
    }
  }

  public getDeviceToken(): string | null {
    try {
      const token = ConfigOrchestrator.getInstance().getValue('DEVICE_AUTH_TOKEN') as string
      return token && token.trim().length > 0 ? token : null
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 读取 DEVICE_AUTH_TOKEN 异常:', err)
      return null
    }
  }

  /**
   * 单点解析本次认证目标区域与云端 Schema（Spec §3.3 / Ticket 03）
   */
  private getTargetRegion(): AppRegion {
    return resolveAuthTargetRegion({ isAccountBound: Boolean(this.getDeviceToken()) })
  }

  private getTargetSchema(): string {
    return getSharedSchemaName({ region: this.getTargetRegion() })
  }

  private ensureActiveAttemptId(targetRegion: AppRegion): number {
    const existing = getCurrentAuthAttempt()
    if (existing && existing.targetRegion === targetRegion) {
      return existing.attemptId
    }
    return beginAuthAttempt({
      targetRegion,
      isAccountBound: Boolean(this.getDeviceToken())
    }).attemptId
  }

  /**
   * 凭据延迟落盘铁律（Spec §2.3 / Ticket 03）：
   * 当区域未确认或认证目标区域与当前活跃区域不一致时，严禁直调 setDeviceToken() 写盘，
   * 改为暂存至主进程内存 AuthAttemptSnapshot.pendingDeviceToken（不下发渲染层），
   * 交由 region:confirmAndActivate 按 persist-first 顺序落盘。
   */
  private async commitOrStageSeatedDeviceToken(
    token: string,
    targetRegion: AppRegion,
    attemptId?: number
  ): Promise<{ staged: boolean; stale: boolean; attemptId?: number }> {
    if (attemptId !== undefined && !isCurrentAttempt(attemptId)) {
      logger.debug(
        LogCategory.SYSTEM,
        `[DeviceBindService] 忽略过期认证尝试的凭据写入 (attemptId=${attemptId})`
      )
      return { staged: false, stale: true, attemptId }
    }
    const shouldDefer = !isRegionConfirmed() || targetRegion !== resolveAppRegion()
    if (shouldDefer) {
      const activeAttemptId = attemptId ?? this.ensureActiveAttemptId(targetRegion)
      const ok = setPendingDeviceToken(activeAttemptId, token)
      if (!ok) {
        return { staged: false, stale: true, attemptId: activeAttemptId }
      }
      logger.info(
        LogCategory.SYSTEM,
        `[DeviceBindService] 区域未确认或跨区认证，凭据已暂存至主进程内存槽 (attemptId=${activeAttemptId}, targetRegion=${targetRegion})`
      )
      return { staged: true, stale: false, attemptId: activeAttemptId }
    }
    await this.setDeviceToken(token)
    return { staged: false, stale: false, attemptId }
  }

  /**
   * 仅清理正式 seated 设备凭据（仅供退出登录 / 解绑本机 / 正式会话失效时内部调用）
   */
  private async clearSeatedDeviceToken(): Promise<void> {
    try {
      await ConfigOrchestrator.getInstance().updateValue('DEVICE_AUTH_TOKEN', '')
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 清理 DEVICE_AUTH_TOKEN 异常:', err)
    }
  }

  /**
   * 供换绑弹窗「改用其他账号登录」调用：严格仅清理独立 unseated 凭据槽，绝不误删既有 30 天 seated 凭据
   */
  public async clearDeviceToken(): Promise<void> {
    await this.clearUnseatedDeviceToken()
  }

  /**
   * 安全持久化绑定会话凭据 (供阶段二邮箱绑定使用)
   */
  public async setBindSessionToken(token: string): Promise<void> {
    try {
      await ConfigOrchestrator.getInstance().updateValue('BIND_SESSION_TOKEN', token)
    } catch (err) {
      logger.error(LogCategory.SYSTEM, '[DeviceBindService] 持久化 BIND_SESSION_TOKEN 异常:', err)
      throw err
    }
  }

  public getBindSessionToken(): string | null {
    try {
      const token = ConfigOrchestrator.getInstance().getValue('BIND_SESSION_TOKEN') as string
      return token && token.trim().length > 0 ? token : null
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 读取 BIND_SESSION_TOKEN 异常:', err)
      return null
    }
  }

  /**
   * 清理绑定会话凭据
   */
  public async clearBindSessionToken(): Promise<void> {
    try {
      await ConfigOrchestrator.getInstance().updateValue('BIND_SESSION_TOKEN', '')
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 清理 BIND_SESSION_TOKEN 异常:', err)
    }
  }

  /**
   * 重置绑定状态回退至阶段一微信扫码（清理本地失效的 BIND_SESSION_TOKEN）
   */
  public async resetToQr(): Promise<void> {
    await this.clearBindSessionToken()
  }

  /**
   * 检查本地是否存在有效且尚未消费的 BIND_SESSION_TOKEN
   */
  public hasActiveBindSession(): boolean {
    const token = this.getBindSessionToken()
    return !!token && token.trim().length > 0
  }

  /**
   * 检查本地是否存在尚未入席（seated=false）的活跃会话：
   * 1. 优先检查独立 unseated 凭据槽（国际版满槽换绑），过期时仅清理 unseated 槽，绝不误删既有 seated 凭据；
   * 2. 若无独立 unseated 凭据，再检查既有 DEVICE_AUTH_TOKEN（兼容国内版存量未入席会话）；
   * 3. 统一透传 schema 与 region；国际版场景绝不向渲染进程回传 token 明文。
   */
  public async getUnseatedSession(): Promise<UnseatedSessionStatus> {
    const unseatedToken = await this.ensureUnseatedDeviceTokenLoaded()
    const isFromUnseatedSlot = !!unseatedToken
    const token = unseatedToken || this.getDeviceToken()
    if (!token) {
      return { unseated: false }
    }

    const region = this.getTargetRegion()
    const attemptId = this.ensureActiveAttemptId(region)
    const authSignal = getAuthAbortSignal()
    try {
      const client = this.getClient()
      const schema = getSharedSchemaName({ region })
      const { data, error } = await client.functions.invoke('seat-device', {
        headers: {
          authorization: `Bearer ${token}`
        },
        body: {
          action: 'status',
          schema,
          region
        }
      })

      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return { unseated: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
      }

      if (error) {
        const parsed = await parseFunctionInvokeError(data, error)
        const errCode = parsed.error_code
        if (
          errCode === API_ERROR_CODES.SESSION_EXPIRED ||
          errCode === API_ERROR_CODES.UNAUTHORIZED ||
          errCode === API_ERROR_CODES.DEVICE_UNBOUND ||
          errCode === API_ERROR_CODES.USER_INVALID
        ) {
          if (isFromUnseatedSlot) {
            await this.clearUnseatedDeviceToken()
          } else {
            await this.clearSeatedDeviceToken()
          }
          return { unseated: false, error_code: errCode }
        }
        logger.warn(
          LogCategory.SYSTEM,
          '[DeviceBindService] getUnseatedSession 调用失败:',
          parsed.debug_message || error.message
        )
        return {
          unseated: false,
          error_code: errCode,
          ...(parsed.params ? { params: parsed.params } : {})
        }
      }

      if (data?.success) {
        // 若独立 unseated 凭据已被云端标记为入座，按延迟落盘规则提升为正式凭据或暂存内存槽
        if (isFromUnseatedSlot && data.seated) {
          const commitRes = await this.commitOrStageSeatedDeviceToken(token, region, attemptId)
          if (commitRes.stale) {
            return { unseated: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
          }
          if (!commitRes.staged) {
            await this.clearUnseatedDeviceToken()
          }
        }
        return {
          unseated: !data.seated,
          seated: !!data.seated,
          // 仅国内版存量路径保留向后兼容字段；国际版/独立 unseated 槽绝不下发 token 明文给渲染层
          sessionToken: !isFromUnseatedSlot && !data.seated && region === 'cn' ? token : undefined
        }
      }

      const parsed = parseApiError(data)
      return {
        unseated: false,
        error_code: parsed.error_code,
        ...(parsed.params ? { params: parsed.params } : {})
      }
    } catch (err: any) {
      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return { unseated: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
      }
      logger.warn(LogCategory.SYSTEM, '[DeviceBindService] getUnseatedSession 异常:', err)
      const parsed = parseApiError(null, err)
      return {
        unseated: false,
        error_code: parsed.error_code,
        ...(parsed.params ? { params: parsed.params } : {})
      }
    }
  }

  /**
   * 查询当前设备在云端的绑定状态 (Resolve-on-Read)
   */
  public async getDeviceBindStatus(): Promise<DeviceBindStatus> {
    try {
      const machineId = SystemIdentityService.getInstance().getMachineId()
      if (!machineId) {
        return { success: false, bound: false, error_code: API_ERROR_CODES.MACHINE_ID_MISSING }
      }

      const client = this.getClient()
      const schema = this.getTargetSchema()
      const { data, error } = await (client as any).schema(schema).rpc('rpc_get_device_snapshot', {
        p_machine_id: machineId
      })

      if (error) {
        logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 查询设备绑定状态失败:', error)
        const parsed = parseApiError(data, error)
        return {
          success: false,
          bound: false,
          error_code: parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {})
        }
      }

      // 失败封闭（fail-closed）：云端虽有该 machine_id 的活跃绑定槽位，但未通过 x-device-token 校验
      // （例如清理 userData / 本地凭据丢失或失效）时返回 bound_token_required + requires_device_token=true。
      // 此时本地未持有有效登录会话，bound 必须判为 false，强制触发重新登录取回 device_token。
      const requiresDeviceToken =
        data?.requires_device_token === true || data?.status === 'bound_token_required'
      const isAuthenticatedBound = !!data?.bound && !requiresDeviceToken

      return {
        success: true,
        bound: isAuthenticatedBound,
        requires_device_token: requiresDeviceToken,
        slot_index: data?.slot_index,
        account_tier: data?.account_tier ?? data?.effective_tier,
        device_tier: data?.device_tier ?? data?.effective_tier,
        status: data?.status,
        device_consumed_invitation: !!data?.device_consumed_invitation
      }
    } catch (err: any) {
      logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 异常:', err)
      const parsed = parseApiError(null, err)
      return {
        success: false,
        bound: false,
        error_code: parsed.error_code,
        ...(parsed.params ? { params: parsed.params } : {})
      }
    }
  }

  /**
   * 生成设备绑定短码并拉取微信官方带参小程序码图片
   * 遵循高安全轮询契约：
   * 1. 客户端生成 32 字节高熵随机 poll_secret；
   * 2. 计算 SHA256 散列后传入 rpc_create_device_bind_code (p_poll_secret_hash)；
   * 3. 短码与小程序码配套下发，轮询时必须持有原始 poll_secret。
   */
  public async createDeviceBindCode(forceRefresh = false): Promise<DeviceBindCodeResult> {
    const targetRegion = this.getTargetRegion()
    const attemptId = this.ensureActiveAttemptId(targetRegion)
    const authSignal = getAuthAbortSignal()
    try {
      const machineId = SystemIdentityService.getInstance().getMachineId()
      if (!machineId) {
        return { success: false, error_code: API_ERROR_CODES.MACHINE_ID_MISSING }
      }

      const client = this.getClient()
      const platform =
        process.platform === 'darwin'
          ? 'darwin'
          : process.platform === 'win32'
            ? 'windows'
            : 'linux'
      const deviceLabel = os.hostname()

      // 客户端生成 32 字节高熵随机十六进制 poll_secret
      const pollSecret = crypto.randomBytes(32).toString('hex')
      const pollSecretHash = crypto.createHash('sha256').update(pollSecret).digest('hex')

      let code = ''
      let expiresAt = ''
      let imageDataUrl = ''
      let bindCodeErrorCode: ApiErrorCode | (string & {}) = API_ERROR_CODES.BIND_QR_CREATE_FAILED
      let bindCodeErrorParams: ApiErrorParams | undefined

      // 1. 调用云端原子 RPC rpc_create_device_bind_code 生成 8 位设备绑定码
      try {
        const schema = getSharedSchemaName({ region: targetRegion })
        const { data: rpcData, error: rpcErr } = await (client as any)
          .schema(schema)
          .rpc('rpc_create_device_bind_code', {
            p_machine_id: machineId,
            p_platform: platform,
            p_device_label: deviceLabel,
            p_poll_secret_hash: pollSecretHash,
            p_force_refresh: !!forceRefresh
          })

        if (!rpcErr && rpcData?.success && rpcData?.code) {
          code = rpcData.code
          const expiresInSec = Number(rpcData.expires_in_seconds) || 300
          expiresAt = new Date(Date.now() + expiresInSec * 1000).toISOString()
        } else {
          logger.warn(
            LogCategory.SYSTEM,
            '[DeviceBindService] rpc_create_device_bind_code 失败:',
            rpcErr || rpcData
          )
          const parsed = parseApiError(rpcData, rpcErr)
          bindCodeErrorCode =
            parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
              ? API_ERROR_CODES.BIND_QR_CREATE_FAILED
              : parsed.error_code
          bindCodeErrorParams = parsed.params
        }
      } catch (rpcEx) {
        logger.warn(
          LogCategory.SYSTEM,
          '[DeviceBindService] 调用 rpc_create_device_bind_code 异常:',
          rpcEx
        )
        const parsed = parseApiError(null, rpcEx)
        bindCodeErrorCode =
          parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
            ? API_ERROR_CODES.BIND_QR_CREATE_FAILED
            : parsed.error_code
        bindCodeErrorParams = parsed.params
      }

      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return { success: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
      }

      if (!code) {
        return {
          success: false,
          error_code: bindCodeErrorCode,
          ...(bindCodeErrorParams ? { params: bindCodeErrorParams } : {})
        }
      }

      // 2. 将设备绑定短码提交给 Edge Function wxpay-qrcode (type='bind')，获取微信官方真实小程序码
      let qrErrorCode: ApiErrorCode | (string & {}) = API_ERROR_CODES.WX_QRCODE_UNAVAILABLE
      let qrErrorParams: ApiErrorParams | undefined
      try {
        const { data: qrData, error: qrErr } = await client.functions.invoke('wxpay-qrcode', {
          body: { type: 'bind', code }
        })
        if (!qrErr && qrData?.imageDataUrl && qrData.imageDataUrl.startsWith('data:image/')) {
          imageDataUrl = qrData.imageDataUrl
        } else {
          const parsed = await parseFunctionInvokeError(qrData, qrErr)
          qrErrorCode =
            parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
              ? API_ERROR_CODES.WX_QRCODE_UNAVAILABLE
              : parsed.error_code
          qrErrorParams = parsed.params
          logger.warn(
            LogCategory.SYSTEM,
            '[DeviceBindService] wxpay-qrcode bind 换码失败:',
            parsed.debug_message || qrErr || qrData
          )
        }
      } catch (qrEx: any) {
        const parsed = parseApiError(null, qrEx)
        qrErrorCode =
          parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
            ? API_ERROR_CODES.WX_QRCODE_UNAVAILABLE
            : parsed.error_code
        qrErrorParams = parsed.params
        logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 调用 wxpay-qrcode bind 异常:', qrEx)
      }

      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return { success: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
      }

      if (!imageDataUrl) {
        return {
          success: false,
          error_code: qrErrorCode,
          ...(qrErrorParams ? { params: qrErrorParams } : {})
        }
      }

      return {
        success: true,
        code,
        pollSecret,
        imageDataUrl,
        expiresAt: expiresAt || new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        deviceLabel,
        platform,
        machineIdTail: machineId.slice(-4)
      }
    } catch (err: any) {
      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return { success: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
      }
      logger.error(LogCategory.SYSTEM, '[DeviceBindService] 创建绑定码异常:', err)
      const parsed = parseApiError(null, err)
      return {
        success: false,
        error_code: parsed.error_code,
        ...(parsed.params ? { params: parsed.params } : {})
      }
    }
  }

  /**
   * 轮询设备绑定状态 (对接创世基线四态 rpc_get_device_bind_status)
   */
  public async pollBindResult(code: string, pollSecret: string): Promise<PollBindResultResponse> {
    const targetRegion = this.getTargetRegion()
    const attemptId = this.ensureActiveAttemptId(targetRegion)
    const authSignal = getAuthAbortSignal()
    try {
      const client = this.getClient()
      const schema = getSharedSchemaName({ region: targetRegion })
      const { data, error } = await (client as any)
        .schema(schema)
        .rpc('rpc_get_device_bind_status', {
          p_code: code,
          p_poll_secret: pollSecret
        })

      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return { success: false, status: 'pending' }
      }

      if (error) {
        logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 轮询设备绑定结果异常:', error)
        const parsed = parseApiError(data, error)
        return {
          success: false,
          error_code: parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {})
        }
      }

      if (data?.error_code === API_ERROR_CODES.BIND_QR_EXPIRED) {
        return { success: false, status: 'expired', error_code: API_ERROR_CODES.BIND_QR_EXPIRED }
      }

      if (data?.error_code === API_ERROR_CODES.CLAIM_PENDING) {
        return {
          success: false,
          status: 'error',
          error_code: API_ERROR_CODES.CLAIM_PENDING
        }
      }

      if (!data?.success && data?.error_code) {
        const parsed = parseApiError(data)
        return {
          success: false,
          error_code: parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {})
        }
      }

      // 分支 A: pending 待手机扫码确认
      if (data?.status === 'pending') {
        return { success: true, status: 'pending' }
      }

      // 分支 B: requires_email_binding (阶段二国内版邮箱强制阻断绑定)
      if (data?.status === 'requires_email_binding') {
        if (data.bind_session_token) {
          await this.setBindSessionToken(data.bind_session_token)
        }
        return {
          success: true,
          status: 'requires_email_binding',
          bind_session_token: data.bind_session_token,
          user: data.user
        }
      }

      // 分支 C: bound / claimed / consumed (手机端已确认且已完成邮箱验证，或老用户扫码直接转正)
      if (data?.status === 'bound' || data?.status === 'claimed' || data?.status === 'consumed') {
        const sessionToken = data.device_token || data.session_token
        const sessionId = data.session_id
        let stagedToken = false
        if (sessionToken) {
          const commitRes = await this.commitOrStageSeatedDeviceToken(
            sessionToken,
            targetRegion,
            attemptId
          )
          if (commitRes.stale) {
            return { success: false, status: 'pending' }
          }
          stagedToken = commitRes.staged
        }

        // 若已就席入座 (seated === true 或 status === 'bound')
        if (data.status === 'bound' || data.seated) {
          return {
            success: true,
            status: 'bound',
            // 未确认或跨区暂存态下绝不下发 token 明文给渲染层
            device_token: stagedToken ? undefined : sessionToken,
            session_id: sessionId,
            seated: true,
            user: data.user
          }
        }

        // 若未就席 (seated === false)，后台尝试自动分配席位入座
        if (sessionToken) {
          const seatRes = await this.seatThisDevice(sessionToken, null)
          if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
            return { success: false, status: 'pending' }
          }
          const hideToken = stagedToken || !isRegionConfirmed() || targetRegion !== resolveAppRegion()
          if (seatRes.success && seatRes.seated) {
            return {
              success: true,
              status: 'bound',
              device_token: hideToken ? undefined : sessionToken,
              session_id: sessionId,
              seated: true,
              user: data.user
            }
          }

          // 遇满 6 台席位拦截 (NEED_EVICT)
          if (seatRes.need_evict) {
            return {
              success: true,
              status: 'need_evict',
              device_token: hideToken ? undefined : sessionToken,
              session_id: sessionId,
              seated: false,
              user: data.user
            }
          }

          // 入席失败时严禁伪报 bound，如实向上层透传错误状态与原因
          return {
            success: false,
            status: 'error',
            device_token: hideToken ? undefined : sessionToken,
            session_id: sessionId,
            seated: false,
            user: data.user,
            error_code: seatRes.error_code || API_ERROR_CODES.SEAT_FAILED,
            ...(seatRes.params ? { params: seatRes.params } : {})
          }
        }

        return {
          success: false,
          status: 'error',
          session_id: sessionId,
          seated: false,
          user: data.user,
          error_code: API_ERROR_CODES.MISSING_SESSION_TOKEN
        }
      }

      const hideFallbackToken = !isRegionConfirmed() || targetRegion !== resolveAppRegion()
      return {
        success: true,
        status: data?.status || 'pending',
        device_token: hideFallbackToken ? undefined : data?.session_token,
        session_id: data?.session_id,
        user: data?.user
      }
    } catch (err: any) {
      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return { success: false, status: 'pending' }
      }
      logger.error(LogCategory.SYSTEM, '[DeviceBindService] pollBindResult 异常:', err)
      const parsed = parseApiError(null, err)
      return {
        success: false,
        error_code: parsed.error_code,
        ...(parsed.params ? { params: parsed.params } : {})
      }
    }
  }

  /**
   * 桌面端席位分配或换绑 (通过 Edge Function seat-device 网关)
   * 统一透传 schema、region、当前主机 deviceLabel 与映射后的 platform；
   * 换绑成功后原子将 unseated 凭据提升为正式 30 天 DEVICE_AUTH_TOKEN。
   */
  public async seatThisDevice(
    sessionToken?: string,
    evictDeviceId?: string | null
  ): Promise<SeatDeviceResponse> {
    const targetRegion = this.getTargetRegion()
    const attemptId = this.ensureActiveAttemptId(targetRegion)
    const authSignal = getAuthAbortSignal()
    try {
      const unseatedToken = await this.ensureUnseatedDeviceTokenLoaded()
      const token = sessionToken || unseatedToken || this.getDeviceToken()
      if (!token) {
        return { success: false, error_code: API_ERROR_CODES.NO_SESSION_TOKEN }
      }

      const client = this.getClient()
      const { data, error } = await client.functions.invoke('seat-device', {
        headers: {
          authorization: `Bearer ${token}`
        },
        body: {
          evictDeviceId: evictDeviceId || null,
          deviceLabel: os.hostname(),
          platform: normalizeDevicePlatform(process.platform),
          schema: getSharedSchemaName({ region: targetRegion }),
          region: targetRegion
        }
      })

      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return { success: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
      }

      if (error) {
        const extraPayload = await this.peekFunctionErrorExtras(error)
        const parsed = await parseFunctionInvokeError(data, error)
        logger.warn(
          LogCategory.SYSTEM,
          '[DeviceBindService] seat-device 网关调用失败:',
          parsed.debug_message || error
        )
        return {
          success: false,
          error_code: parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {}),
          need_evict: !!(
            extraPayload?.need_evict || parsed.error_code === API_ERROR_CODES.NEED_EVICT
          ),
          monthly_unbind_limit: extraPayload?.monthly_unbind_limit,
          monthly_unbind_remaining: extraPayload?.monthly_unbind_remaining,
          ...(parsed.debug_message ? { message: parsed.debug_message } : {})
        }
      }

      if (!data?.success) {
        const parsed = parseApiError(data)
        return {
          success: false,
          error_code:
            parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
              ? API_ERROR_CODES.SEAT_FAILED
              : parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {}),
          need_evict: !!(data?.need_evict || parsed.error_code === API_ERROR_CODES.NEED_EVICT),
          monthly_unbind_limit: data?.monthly_unbind_limit,
          monthly_unbind_remaining: data?.monthly_unbind_remaining,
          ...(parsed.debug_message ? { message: parsed.debug_message } : {})
        }
      }

      // 仅当成功入座 (seated === true) 时，按延迟落盘规则提升为正式凭据或暂存内存槽
      if (data.seated && (sessionToken || unseatedToken)) {
        const commitRes = await this.commitOrStageSeatedDeviceToken(token, targetRegion, attemptId)
        if (commitRes.stale) {
          return { success: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
        }
        if (!commitRes.staged) {
          await this.clearBindSessionToken()
          await this.clearUnseatedDeviceToken()
        }
      }

      return {
        success: true,
        seated: !!data.seated,
        takeover: !!data.takeover,
        slot_index: data.slot_index,
        monthly_unbind_limit: data.monthly_unbind_limit,
        monthly_unbind_remaining: data.monthly_unbind_remaining,
        message: data.message
      }
    } catch (err: any) {
      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return { success: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
      }
      logger.error(LogCategory.SYSTEM, '[DeviceBindService] seatThisDevice 异常:', err)
      const parsed = parseApiError(null, err)
      return {
        success: false,
        error_code: parsed.error_code,
        ...(parsed.params ? { params: parsed.params } : {})
      }
    }
  }

  /**
   * 拉取当前账号已绑定的席位设备列表（优先读取独立 unseated 凭据槽以支持满槽换绑）
   */
  public async listSeatedDevices(sessionToken?: string): Promise<ListSeatedDevicesResponse> {
    try {
      const token =
        sessionToken || (await this.ensureUnseatedDeviceTokenLoaded()) || this.getDeviceToken()
      if (!token) {
        return { success: false, error_code: API_ERROR_CODES.NO_SESSION_TOKEN }
      }

      const client = this.getClient()
      const { data, error } = await client.functions.invoke('seat-device', {
        headers: {
          authorization: `Bearer ${token}`
        },
        body: {
          action: 'list',
          schema: this.getTargetSchema(),
          region: this.getTargetRegion()
        }
      })

      if (error) {
        const parsed = await parseFunctionInvokeError(data, error)
        logger.warn(
          LogCategory.SYSTEM,
          '[DeviceBindService] listSeatedDevices 失败:',
          parsed.debug_message || error
        )
        return {
          success: false,
          error_code: parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {}),
          ...(parsed.debug_message ? { message: parsed.debug_message } : {})
        }
      }

      if (!data?.success) {
        const parsed = parseApiError(data)
        return {
          success: false,
          error_code:
            parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
              ? API_ERROR_CODES.LIST_DEVICES_FAILED
              : parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {})
        }
      }

      return {
        success: true,
        devices: data.devices || [],
        slot_limit: data.slot_limit,
        active_count: data.active_count,
        monthly_unbind_limit: data.monthly_unbind_limit,
        monthly_unbind_remaining: data.monthly_unbind_remaining
      }
    } catch (err: any) {
      logger.error(LogCategory.SYSTEM, '[DeviceBindService] listSeatedDevices 异常:', err)
      const parsed = parseApiError(null, err)
      return {
        success: false,
        error_code: parsed.error_code,
        ...(parsed.params ? { params: parsed.params } : {})
      }
    }
  }

  /**
   * 发送邮箱验证码 (通过 Edge Function send-email-otp)
   */
  public async sendEmailOtp(email: string): Promise<SendEmailOtpResponse> {
    try {
      const bindSessionToken = this.getBindSessionToken()
      if (!bindSessionToken) {
        return { success: false, error_code: API_ERROR_CODES.BIND_SESSION_EXPIRED }
      }

      const client = this.getClient()
      const { data, error } = await client.functions.invoke('send-email-otp', {
        headers: {
          'bind-session-token': bindSessionToken
        },
        body: {
          email: email.trim().toLowerCase()
        }
      })

      if (error) {
        const extraPayload = await this.peekFunctionErrorExtras(error)
        const parsed = await parseFunctionInvokeError(data, error)
        logger.warn(
          LogCategory.SYSTEM,
          '[DeviceBindService] send-email-otp 调用失败:',
          parsed.debug_message || error
        )
        const errCode = parsed.error_code
        if (
          errCode === API_ERROR_CODES.SESSION_EXPIRED ||
          errCode === API_ERROR_CODES.UNAUTHORIZED ||
          errCode === API_ERROR_CODES.BIND_SESSION_EXPIRED
        ) {
          await this.clearBindSessionToken()
        }
        const cooldownSeconds =
          typeof extraPayload?.cooldown_seconds === 'number'
            ? extraPayload.cooldown_seconds
            : typeof parsed.params?.cooldown_seconds === 'number'
              ? parsed.params.cooldown_seconds
              : undefined
        return {
          success: false,
          error_code: errCode,
          ...(parsed.params ? { params: parsed.params } : {}),
          ...(parsed.debug_message ? { message: parsed.debug_message } : {}),
          ...(cooldownSeconds !== undefined ? { cooldown_seconds: cooldownSeconds } : {})
        }
      }

      if (!data?.success) {
        const parsed = parseApiError(data)
        const errCode =
          parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
            ? API_ERROR_CODES.SEND_OTP_FAILED
            : parsed.error_code
        if (
          errCode === API_ERROR_CODES.SESSION_EXPIRED ||
          errCode === API_ERROR_CODES.UNAUTHORIZED ||
          errCode === API_ERROR_CODES.BIND_SESSION_EXPIRED
        ) {
          await this.clearBindSessionToken()
        }
        return {
          success: false,
          error_code: errCode,
          ...(parsed.params ? { params: parsed.params } : {}),
          ...(parsed.debug_message ? { message: parsed.debug_message } : {}),
          cooldown_seconds: data?.cooldown_seconds
        }
      }

      return {
        success: true,
        cooldown_seconds: data.cooldown_seconds,
        expires_in_seconds: data.expires_in_seconds
      }
    } catch (err: any) {
      logger.error(LogCategory.SYSTEM, '[DeviceBindService] sendEmailOtp 异常:', err)
      const parsed = parseApiError(null, err)
      return {
        success: false,
        error_code: parsed.error_code,
        ...(parsed.params ? { params: parsed.params } : {})
      }
    }
  }

  /**
   * 阶段二联系方式确认后的统一激活落盘与设备入席流程
   * 供「邮箱验证码」与「关注公众号口令」两条等价分支共享
   */
  private async finalizeStage2BindingRpc(
    rpcName: string,
    rpcArgs: Record<string, any>
  ): Promise<CompleteEmailBindingResponse> {
    const targetRegion = this.getTargetRegion()
    const attemptId = this.ensureActiveAttemptId(targetRegion)
    const authSignal = getAuthAbortSignal()
    try {
      const client = this.getClient()
      const schema = getSharedSchemaName({ region: targetRegion })
      const { data, error } = await (client as any).schema(schema).rpc(rpcName, rpcArgs)

      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return { success: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
      }

      if (error) {
        logger.warn(LogCategory.SYSTEM, `[DeviceBindService] ${rpcName} 失败:`, error)
        const parsed = parseApiError(data, error)
        return {
          success: false,
          error_code: parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {})
        }
      }

      if (!data?.success) {
        const parsed = parseApiError(data)
        const errCode =
          parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
            ? API_ERROR_CODES.BIND_FAILED
            : parsed.error_code
        if (
          errCode === API_ERROR_CODES.SESSION_EXPIRED ||
          errCode === API_ERROR_CODES.BIND_SESSION_EXPIRED
        ) {
          await this.clearBindSessionToken()
        }
        return {
          success: false,
          error_code: errCode,
          ...(parsed.params ? { params: parsed.params } : {}),
          ...(parsed.debug_message ? { message: parsed.debug_message } : {})
        }
      }

      const sessionToken = data?.device_token || data?.session_token
      let stagedToken = false
      // 契约守卫：仅当 data?.status === 'active' && data?.device_token && (data?.seated === true || data?.need_evict === false) 时才写入或暂存凭据
      if (
        data?.status === 'active' &&
        sessionToken &&
        (data?.seated === true || data?.need_evict === false)
      ) {
        const commitRes = await this.commitOrStageSeatedDeviceToken(
          sessionToken,
          targetRegion,
          attemptId
        )
        if (commitRes.stale) {
          return { success: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
        }
        stagedToken = commitRes.staged
        if (!stagedToken) {
          await this.clearBindSessionToken()
        }
      }

      const invitationResult =
        data?.invitation_result ??
        (data?.invitation_status && data.invitation_status !== 'none'
          ? {
              success: data.invitation_status === 'success',
              ...(data.invitation_status !== 'success'
                ? {
                    error_code:
                      (typeof data.invitation_error_code === 'string' &&
                        data.invitation_error_code.trim()) ||
                      API_ERROR_CODES.UNKNOWN_ERROR,
                    ...(data.invitation_error_message
                      ? { message: String(data.invitation_error_message) }
                      : {})
                  }
                : {})
            }
          : undefined)

      const hideToken = stagedToken || !isRegionConfirmed() || targetRegion !== resolveAppRegion()
      if (data?.seated) {
        return {
          success: true,
          status: data.status || 'active',
          seated: true,
          contact_channel: data.contact_channel,
          device_token: hideToken ? undefined : sessionToken,
          user: data.user,
          invitation_result: invitationResult
        }
      }

      if (sessionToken) {
        const seatRes = await this.seatThisDevice(sessionToken, null)
        if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
          return { success: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
        }
        if (seatRes.success && seatRes.seated) {
          return {
            success: true,
            status: 'active',
            seated: true,
            contact_channel: data.contact_channel,
            device_token: hideToken ? undefined : sessionToken,
            user: data.user,
            invitation_result: invitationResult
          }
        }

        if (seatRes.need_evict) {
          return {
            success: true,
            status: 'need_evict',
            need_evict: true,
            seated: false,
            contact_channel: data.contact_channel,
            device_token: hideToken ? undefined : sessionToken,
            user: data.user,
            invitation_result: invitationResult
          }
        }

        return {
          success: false,
          status: 'error',
          seated: false,
          contact_channel: data.contact_channel,
          device_token: hideToken ? undefined : sessionToken,
          user: data.user,
          invitation_result: invitationResult,
          error_code: seatRes.error_code || API_ERROR_CODES.SEAT_FAILED,
          ...(seatRes.params ? { params: seatRes.params } : {})
        }
      }

      return {
        success: false,
        error_code: API_ERROR_CODES.MISSING_SESSION_TOKEN
      }
    } catch (err: any) {
      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return { success: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
      }
      logger.error(LogCategory.SYSTEM, `[DeviceBindService] ${rpcName} 异常:`, err)
      const parsed = parseApiError(null, err)
      return {
        success: false,
        error_code: parsed.error_code,
        ...(parsed.params ? { params: parsed.params } : {})
      }
    }
  }

  /**
   * 完成邮箱验证与好友邀请兑换原子结算
   */
  public async completeEmailBinding(
    email: string,
    code: string,
    invitationCode?: string
  ): Promise<CompleteEmailBindingResponse> {
    const bindSessionToken = this.getBindSessionToken()
    if (!bindSessionToken) {
      return { success: false, error_code: API_ERROR_CODES.BIND_SESSION_EXPIRED }
    }

    return this.finalizeStage2BindingRpc('rpc_complete_email_binding_and_invitation', {
      p_bind_session_token: bindSessionToken,
      p_email: email.trim().toLowerCase(),
      p_code: code.trim(),
      p_invitation_code: invitationCode ? invitationCode.trim() : null
    })
  }

  /**
   * 完成关注公众号口令确认与好友邀请兑换原子结算（二选一轻量路径）
   */
  public async completeOaContactBinding(
    invitationCode?: string
  ): Promise<CompleteEmailBindingResponse> {
    const bindSessionToken = this.getBindSessionToken()
    if (!bindSessionToken) {
      return { success: false, error_code: API_ERROR_CODES.BIND_SESSION_EXPIRED }
    }

    return this.finalizeStage2BindingRpc('rpc_complete_oa_contact_binding', {
      p_bind_session_token: bindSessionToken,
      p_invitation_code: invitationCode ? invitationCode.trim() : null
    })
  }

  /**
   * 退出登录：
   * 1. 尝试通知云端解绑本机席位与吊销活跃会话
   * 2. 无论云端通知是否成功，强制彻底清空本地设备会话凭据 (DEVICE_AUTH_TOKEN 与 BIND_SESSION_TOKEN)
   * 3. 广播 deviceUnbound 事件通知前端刷新状态并重置用户档案
   */
  public async logout(): Promise<{ success: boolean; message?: string }> {
    try {
      const token = this.getDeviceToken()
      if (token) {
        try {
          const client = this.getClient()
          await client.functions.invoke('seat-device', {
            headers: {
              authorization: `Bearer ${token}`
            },
            body: {
              action: 'unbind',
              schema: this.getTargetSchema(),
              region: this.getTargetRegion()
            }
          })
        } catch (cloudErr) {
          logger.warn(
            LogCategory.SYSTEM,
            '[DeviceBindService] 退出登录通知云端失败(继续本地登出):',
            cloudErr
          )
        }
      }
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 退出登录预处理异常:', err)
    } finally {
      await this.clearAllTokens()
      try {
        const { UserTierService } = await import('../user-tier/user-tier-service')
        UserTierService.getInstance().reloadServices()
      } catch (tierErr) {
        logger.warn(
          LogCategory.SYSTEM,
          '[DeviceBindService] 退出登录重置 UserTierService 异常:',
          tierErr
        )
      }
      const mainWindow = getMainWindow()
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('userTier/deviceUnbound')
      }
    }
    return {
      success: true,
      message: '已退出登录'
    }
  }

  /**
   * 清理当前设备的全部持久化凭据 (供会话过期、解绑本机或退出登录时使用)
   */
  public async clearAllTokens(): Promise<void> {
    await Promise.all([
      this.clearSeatedDeviceToken(),
      this.clearBindSessionToken(),
      this.clearUnseatedDeviceToken()
    ])
  }

  /**
   * 主动解绑设备 (本机或指定设备)
   */
  public async unbindDevice(payload?: {
    deviceId?: string
    machineId?: string
  }): Promise<{
    success: boolean
    error_code?: ApiErrorCode | (string & {})
    params?: ApiErrorParams
    message?: string
  }> {
    try {
      const token = this.getDeviceToken()
      if (!token) {
        return { success: false, error_code: API_ERROR_CODES.NO_SESSION_TOKEN }
      }

      const client = this.getClient()
      const { data, error } = await client.functions.invoke('seat-device', {
        headers: {
          authorization: `Bearer ${token}`
        },
        body: {
          action: 'unbind',
          deviceId: payload?.deviceId,
          machineId: payload?.machineId,
          schema: this.getTargetSchema(),
          region: this.getTargetRegion()
        }
      })

      if (error) {
        const parsed = await parseFunctionInvokeError(data, error)
        logger.warn(
          LogCategory.SYSTEM,
          '[DeviceBindService] unbindDevice 失败:',
          parsed.debug_message || error
        )
        return {
          success: false,
          error_code: parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {}),
          ...(parsed.debug_message ? { message: parsed.debug_message } : {})
        }
      }

      if (!data?.success) {
        const parsed = parseApiError(data)
        return {
          success: false,
          error_code:
            parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
              ? API_ERROR_CODES.UNBIND_FAILED
              : parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {}),
          ...(parsed.debug_message ? { message: parsed.debug_message } : {})
        }
      }

      // 如果解绑的是本机（未传 deviceId/machineId 或 machineId 等于本机 machine_id）
      const currentMachineId = SystemIdentityService.getInstance().getMachineId()
      const isSelf =
        (!payload?.deviceId && !payload?.machineId) || payload?.machineId === currentMachineId

      if (isSelf) {
        await this.clearAllTokens()
        const mainWindow = getMainWindow()
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('userTier/deviceUnbound')
        }
      }

      return {
        success: true,
        message: data?.message || '设备解绑成功'
      }
    } catch (err: any) {
      logger.error(LogCategory.SYSTEM, '[DeviceBindService] unbindDevice 异常:', err)
      const parsed = parseApiError(null, err)
      return {
        success: false,
        error_code: parsed.error_code,
        ...(parsed.params ? { params: parsed.params } : {})
      }
    }
  }
}
