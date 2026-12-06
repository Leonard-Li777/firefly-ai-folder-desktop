// @doc-anchor: docs/specs/intl-zero-cost-oauth-and-resend-auth-spec.md#36-桌面端-electron-接口与模块契约
import http from 'node:http'
import os from 'node:os'
import crypto from 'node:crypto'
import { app, shell } from 'electron'
import type { SupabaseClient } from '@supabase/supabase-js'
import { WORKSPACE_CONSTANTS } from '@firefly/server'
import {
  API_ERROR_CODES,
  logger,
  LogCategory,
  getSharedSchemaName,
  parseApiError,
  normalizeApiErrorCode,
  isKnownApiErrorCode,
  type ApiErrorCode,
  type ApiErrorParams
} from '@firefly/shared'
import { getMainWindow } from '../../main/window'
import {
  isRegionConfirmed,
  resolveAppRegion,
  resolveAuthTargetRegion,
  beginAuthAttempt,
  getCurrentAuthAttempt,
  isCurrentAttempt,
  getAuthAbortSignal,
  setPendingDeviceToken
} from '../../main/worktree-env'
import { createIsolatedAuthClient, type IsolatedAuthStorage } from './supabase-client-factory'
import { DeviceBindService, normalizeDevicePlatform } from './device-bind-service'
import { SystemIdentityService } from './system-identity-service'
import {
  INTL_OAUTH_LOOPBACK_PORTS,
  acquireLoopbackOrFallback,
  closeLoopbackServer,
  extractOAuthCallbackParams,
  sanitizeUrlForLog
} from './intl-oauth-loopback'
export { INTL_OAUTH_LOOPBACK_PORTS }
export type IntlAuthErrorCode = ApiErrorCode

/**
 * 国际版零成本 OAuth 支持的第三方登录提供方
 */
export type IntlOAuthProvider = 'google' | 'azure' | 'github'

/**
 * 国际版认证主进程单飞行阶段
 */
export type IntlAuthPhase = 'waiting' | 'committing' | 'unknown'

/**
 * 主进程 -> 渲染进程脱敏状态事件载荷（严禁包含 code 或 device_token 明文）
 */
export interface IntlAuthEventPayload {
  requestId?: string
  phase?: IntlAuthPhase
  status?: 'error'
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}

/**
 * 国际版 OAuth / Email OTP 认证统一返回结果
 */
export interface IntlAuthResult {
  success: boolean
  requestId?: string
  status?: 'bound' | 'need_evict' | 'cancelled' | 'superseded' | 'timeout' | 'unknown' | 'error'
  /** 注意：device_token 仅驻留主进程 safeStorage，严禁经 IPC 返回给渲染进程 */
  user?: {
    id: string
    ref_code?: string
    display_name?: string
    email_canonical?: string
  }
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}

/**
 * 国际版重新打开系统浏览器返回结果
 */
export interface ReopenIntlOAuthBrowserResult {
  success: boolean
  error_code?: ApiErrorCode | (string & {})
}

/**
 * 国际版发送邮箱验证码返回结果
 */
export interface SendIntlEmailOtpResult {
  success: boolean
  cooldown_seconds?: number
  error_code?: ApiErrorCode | (string & {})
  params?: ApiErrorParams
  message?: string
}

/**
 * 内存态 PKCE Storage：单次认证独占，严禁持久化到磁盘，任何结束路径均在 finally 中清空
 */
class MemoryPkceStorage implements IsolatedAuthStorage {
  private readonly store = new Map<string, string>()

  getItem(key: string): string | null {
    return this.store.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    this.store.set(key, value)
  }

  removeItem(key: string): void {
    this.store.delete(key)
  }

  clear(): void {
    this.store.clear()
  }
}

/**
 * 依赖注入接缝（用于 Electron ABI 单测精确控制外部浏览器、临时 Client、端口池、时钟与平台枚举）
 */
export interface IntlOAuthServiceDeps {
  createAuthClient: (
    url: string,
    anonKey: string,
    pkceStorage: IsolatedAuthStorage,
    timeoutMs: number,
    getAccessToken?: () => string | null,
    flowType?: 'pkce' | 'implicit'
  ) => SupabaseClient
  openExternal: (url: string) => Promise<void>
  getMainWindow: () => ReturnType<typeof getMainWindow>
  getLocale: () => string
  getPlatform: () => string
  getHostname: () => string
  getMachineId: () => string
  getSchemaName: () => string
  getSupabaseConfig: () => { url: string; anonKey: string }
  createHttpServer: () => http.Server
  deviceBindService: Pick<
    DeviceBindService,
    'setDeviceToken' | 'getDeviceToken' | 'setUnseatedDeviceToken' | 'clearUnseatedDeviceToken'
  >
  waitingTimeoutMs: number
  committingTimeoutMs: number
  otpCooldownMs: number
  otpContextTtlMs: number
  now: () => number
}

type WaitingOutcome =
  | { kind: 'callback'; code?: string; error?: string }
  | { kind: 'cancelled' }
  | { kind: 'superseded' }
  | { kind: 'timeout' }

interface InflightAuthState {
  kind: 'oauth-loopback' | 'oauth-deeplink' | 'verify-email-otp'
  phase: IntlAuthPhase
  requestId: string
  authUrl?: string
  server?: http.Server
  abort: AbortController
  provider?: IntlOAuthProvider
  timeoutTimer?: ReturnType<typeof setTimeout>
  finished: boolean
  resolveWaiting?: (outcome: WaitingOutcome) => void
}

interface EmailOtpContext {
  emailCanonical: string
  sentAt: number
  expiresAt: number
}

interface InflightVerifyOtpDedupe {
  emailCanonical: string
  code: string
  promise: Promise<IntlAuthResult>
}

const DEFAULT_WAITING_TIMEOUT_MS = 300_000 // 300s
const DEFAULT_COMMITTING_TIMEOUT_MS = 30_000 // 30s
const DEFAULT_OTP_COOLDOWN_MS = 60_000 // 60s
const DEFAULT_OTP_CONTEXT_TTL_MS = 600_000 // 600s
const COMMITTING_TIMEOUT_SENTINEL = '__INTL_COMMITTING_TIMEOUT__'

/**
 * 解析短效 JWT 过期时间戳（秒），优先使用 session.expires_at，缺失时解码 JWT payload.exp
 */
function resolveJwtExpirySec(accessToken?: string, expiresAtSec?: number): number | null {
  if (typeof expiresAtSec === 'number' && Number.isFinite(expiresAtSec)) {
    return expiresAtSec
  }
  if (!accessToken) return null
  try {
    const parts = accessToken.split('.')
    if (parts.length !== 3) return null
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf-8')
    const payload = JSON.parse(payloadJson)
    if (typeof payload?.exp === 'number' && Number.isFinite(payload.exp)) {
      return payload.exp
    }
  } catch {
    // 忽略非标准 JWT 格式
  }
  return null
}

/**
 * 判断超时错误（含 nativeFetch 超时或本地 30s 守护超时）
 */
function isTimeoutError(err: any): boolean {
  if (!err) return false
  const msg = String(err?.message || err || '')
  return (
    msg === COMMITTING_TIMEOUT_SENTINEL ||
    msg.toLowerCase().includes('timed out') ||
    msg.toLowerCase().includes('timeout') ||
    err?.code === 'ETIMEDOUT'
  )
}

/**
 * 将 RFC 6749 OAuth 回调错误参数（如 'access_denied'）显式归一化为受控 ApiErrorCode
 */
function normalizeOAuthCallbackError(rawError?: string): ApiErrorCode {
  const trimmed = (rawError || '').trim()
  if (!trimmed) return API_ERROR_CODES.ACCESS_DENIED
  const lower = trimmed.toLowerCase()
  if (lower === 'access_denied') {
    return API_ERROR_CODES.ACCESS_DENIED
  }
  const normalized = normalizeApiErrorCode(trimmed)
  if (normalized && isKnownApiErrorCode(normalized)) {
    return normalized
  }
  return API_ERROR_CODES.OAUTH_FAILED
}

/**
 * 脱敏整理返回给渲染层的用户信息（严禁携带 device_token）
 */
function sanitizeUserInfo(user: any): IntlAuthResult['user'] | undefined {
  if (!user || typeof user !== 'object' || !user.id) return undefined
  return {
    id: String(user.id),
    ref_code: user.ref_code ? String(user.ref_code) : undefined,
    display_name: user.display_name ? String(user.display_name) : undefined,
    email_canonical: user.email_canonical ? String(user.email_canonical) : undefined
  }
}

/**
 * 国际版零成本双通道认证引擎（主进程单例）：
 * - 通道 A：外部浏览器 PKCE OAuth（Google / Microsoft Azure / GitHub）+ 固定端口池 43100~43119 Loopback + firefly:// 深链降级
 * - 通道 B：Resend Email OTP 端内直连（发信前 rpc_precheck_intl_email 预检 + 60s 冷却 + 600s 上下文 + 双击去重）
 */
export class IntlOAuthService {
  private static instance: IntlOAuthService | null = null

  private readonly deps: IntlOAuthServiceDeps
  private inflight: InflightAuthState | null = null
  private otpContext: EmailOtpContext | null = null
  private readonly otpCooldownByEmail = new Map<string, number>()
  private readonly otpSendingEmails = new Set<string>()
  private inflightVerifyOtp: InflightVerifyOtpDedupe | null = null

  private constructor(deps?: Partial<IntlOAuthServiceDeps>) {
    this.deps = {
      createAuthClient: (url, anonKey, pkceStorage, timeoutMs, getAccessToken, flowType) =>
        createIsolatedAuthClient(url, anonKey, pkceStorage, {
          timeoutMs,
          getAccessToken,
          flowType
        }),
      openExternal: async (url: string) => {
        await shell.openExternal(url)
      },
      getMainWindow: () => getMainWindow(),
      getLocale: () => {
        try {
          return typeof app !== 'undefined' && typeof app?.getLocale === 'function'
            ? app.getLocale() || 'en'
            : 'en'
        } catch {
          return 'en'
        }
      },
      getPlatform: () => process.platform,
      getHostname: () => os.hostname(),
      getMachineId: () => SystemIdentityService.getInstance().getMachineId(),
      getSchemaName: () =>
        getSharedSchemaName({
          region: resolveAuthTargetRegion({
            isAccountBound: Boolean(DeviceBindService.getInstance().getDeviceToken())
          })
        }),
      getSupabaseConfig: () => ({
        url: WORKSPACE_CONSTANTS.SUPABASE_URL,
        anonKey: WORKSPACE_CONSTANTS.SUPABASE_ANON_KEY
      }),
      createHttpServer: () => http.createServer(),
      deviceBindService: DeviceBindService.getInstance(),
      waitingTimeoutMs: DEFAULT_WAITING_TIMEOUT_MS,
      committingTimeoutMs: DEFAULT_COMMITTING_TIMEOUT_MS,
      otpCooldownMs: DEFAULT_OTP_COOLDOWN_MS,
      otpContextTtlMs: DEFAULT_OTP_CONTEXT_TTL_MS,
      now: () => Date.now(),
      ...deps
    }
  }

  public static getInstance(): IntlOAuthService {
    if (!IntlOAuthService.instance) {
      IntlOAuthService.instance = new IntlOAuthService()
    }
    return IntlOAuthService.instance
  }

  /**
   * 仅供单元测试构造带注入依赖的隔离实例
   */
  public static createForTesting(deps?: Partial<IntlOAuthServiceDeps>): IntlOAuthService {
    return new IntlOAuthService(deps)
  }

  /**
   * 向主窗口广播脱敏认证状态事件（严禁包含 code 或 device_token）
   */
  private emitAuthEvent(payload: IntlAuthEventPayload): void {
    try {
      const win = this.deps.getMainWindow()
      if (win && !win.isDestroyed()) {
        const sanitized: IntlAuthEventPayload = {}
        if (payload.requestId) sanitized.requestId = payload.requestId
        if (payload.phase) sanitized.phase = payload.phase
        if (payload.status) sanitized.status = payload.status
        if (payload.error_code) sanitized.error_code = payload.error_code
        if (payload.params) sanitized.params = payload.params
        if (payload.message) sanitized.message = payload.message
        win.webContents.send('deviceBind:intlAuthEvent', sanitized)
      }
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[IntlOAuthService] 发送 deviceBind:intlAuthEvent 失败:', err)
    }
  }

  /**
   * 置顶并恢复主窗口，确保外部浏览器授权回跳或孤立深链冷唤醒时用户可见
   */
  private focusMainWindow(): void {
    try {
      const win = this.deps.getMainWindow()
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[IntlOAuthService] 置顶主窗口失败:', err)
    }
  }

  /**
   * 幂等收尾单飞行请求：按 requestId 精确匹配，避免重复清理或误杀新请求
   */
  private finishRequest(requestId: string, outcome?: WaitingOutcome): void {
    const current = this.inflight
    if (!current || current.requestId !== requestId) {
      return
    }
    if (current.finished) {
      return
    }
    current.finished = true

    if (current.timeoutTimer) {
      clearTimeout(current.timeoutTimer)
      current.timeoutTimer = undefined
    }

    if (current.server) {
      closeLoopbackServer(current.server)
      current.server = undefined
    }

    try {
      current.abort.abort()
    } catch {
      // 忽略 abort 异常
    }

    const resolveWaiting = current.resolveWaiting
    current.resolveWaiting = undefined
    this.inflight = null

    if (resolveWaiting && outcome) {
      resolveWaiting(outcome)
    }
  }

  /**
   * 为 committing 阶段操作提供硬 30s 超时守护（与 nativeFetch 超时双保险）
   */
  private async withCommittingTimeout<T>(operation: () => Promise<T>): Promise<T> {
    const timeoutMs = this.deps.committingTimeoutMs
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(COMMITTING_TIMEOUT_SENTINEL))
          }, timeoutMs)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * 销毁临时隔离 Auth Client 与内存 PKCE Storage（所有路径 finally 必调）
   */
  private cleanupIsolatedAuthResources(
    authClient: SupabaseClient | null,
    pkceStorage: MemoryPkceStorage
  ): void {
    try {
      pkceStorage.clear()
    } catch {
      // ignore
    }
    try {
      if (authClient && typeof (authClient as any).removeAllChannels === 'function') {
        ;(authClient as any).removeAllChannels()
      }
    } catch {
      // ignore
    }
  }

  /**
   * 携带短效 JWT 执行 rpc_bind_intl_device，并在超时时按 §3.6.A 边界执行 unknown 状态单次幂等恢复
   */
  private async bindDeviceWithRecovery(
    authClient: SupabaseClient,
    accessToken: string,
    expiresAtSec: number | undefined,
    requestId: string
  ): Promise<IntlAuthResult> {
    const machineId = this.deps.getMachineId()
    if (!machineId || machineId === 'unknown-machine-id') {
      return {
        success: false,
        requestId,
        status: 'error',
        error_code: API_ERROR_CODES.MACHINE_ID_MISSING
      }
    }

    const targetRegion = resolveAuthTargetRegion({
      isAccountBound: Boolean(this.deps.deviceBindService.getDeviceToken())
    })
    const existingAttempt = getCurrentAuthAttempt()
    const attemptId =
      existingAttempt && existingAttempt.targetRegion === targetRegion
        ? existingAttempt.attemptId
        : beginAuthAttempt({
            targetRegion,
            isAccountBound: Boolean(this.deps.deviceBindService.getDeviceToken())
          }).attemptId
    const authSignal = getAuthAbortSignal()

    const schema = this.deps.getSchemaName()
    const deviceInfo = {
      platform: normalizeDevicePlatform(this.deps.getPlatform()),
      device_label: this.deps.getHostname()
    }

    const invokeBindRpc = async () =>
      this.withCommittingTimeout(async () =>
        (authClient as any).schema(schema).rpc('rpc_bind_intl_device', {
          p_machine_id: machineId,
          p_device_info: deviceInfo
        })
      )

    let rpcResult: { data: any; error: any }
    try {
      rpcResult = await invokeBindRpc()
    } catch (err: any) {
      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return {
          success: false,
          requestId,
          status: 'cancelled',
          error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE
        }
      }
      if (!isTimeoutError(err)) {
        logger.warn(LogCategory.SYSTEM, '[IntlOAuthService] rpc_bind_intl_device 调用异常:', {
          requestId,
          error: err?.message || 'unknown'
        })
        return {
          success: false,
          requestId,
          status: 'error',
          error_code: API_ERROR_CODES.NETWORK_ERROR
        }
      }

      // 仅当超时发生在 rpc_bind_intl_device 且短效 JWT 仍未过期时，转 unknown 并幂等重试一次
      const jwtExpSec = resolveJwtExpirySec(accessToken, expiresAtSec)
      const nowSec = Math.floor(this.deps.now() / 1000)
      const isJwtStillValid = jwtExpSec !== null && jwtExpSec > nowSec + 5

      if (!isJwtStillValid) {
        logger.warn(
          LogCategory.SYSTEM,
          '[IntlOAuthService] rpc_bind_intl_device 超时且短效 JWT 已过期，返回 LOGIN_SESSION_EXPIRED'
        )
        return {
          success: false,
          requestId,
          status: 'error',
          error_code: API_ERROR_CODES.LOGIN_SESSION_EXPIRED
        }
      }

      if (this.inflight && this.inflight.requestId === requestId) {
        this.inflight.phase = 'unknown'
      }
      this.emitAuthEvent({ requestId, phase: 'unknown' })

      try {
        rpcResult = await invokeBindRpc()
      } catch (retryErr: any) {
        if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
          return {
            success: false,
            requestId,
            status: 'cancelled',
            error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE
          }
        }
        logger.warn(
          LogCategory.SYSTEM,
          '[IntlOAuthService] rpc_bind_intl_device unknown 重试失败:',
          {
            requestId,
            error: retryErr?.message || 'unknown'
          }
        )
        return {
          success: false,
          requestId,
          status: 'error',
          error_code: API_ERROR_CODES.LOGIN_SESSION_EXPIRED
        }
      }
    }

    const { data, error } = rpcResult
    // 竞态守卫（Spec §3.2 / Ticket 03）：切 Tab 或新尝试发起后，旧 attemptId 的成功与失败回调均静默丢弃
    if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
      logger.debug(
        LogCategory.SYSTEM,
        `[IntlOAuthService] 忽略过期认证尝试回调 (attemptId=${attemptId}, requestId=${requestId})`
      )
      return {
        success: false,
        requestId,
        status: 'cancelled',
        error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE
      }
    }

    if (error) {
      const parsed = parseApiError(null, error)
      const errorCode =
        parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
          ? API_ERROR_CODES.BIND_FAILED
          : parsed.error_code
      logger.warn(LogCategory.SYSTEM, '[IntlOAuthService] rpc_bind_intl_device 返回错误:', {
        requestId,
        error_code: errorCode
      })
      return {
        success: false,
        requestId,
        status: 'error',
        error_code: errorCode,
        ...(parsed.params ? { params: parsed.params } : {})
      }
    }

    // 分支 A：绑定成功且已入座（seated = true）
    if (data?.success === true && data?.device_token) {
      const shouldDefer = !isRegionConfirmed() || targetRegion !== resolveAppRegion()
      if (shouldDefer) {
        const stagedOk = setPendingDeviceToken(attemptId, String(data.device_token))
        if (!stagedOk) {
          return {
            success: false,
            requestId,
            status: 'cancelled',
            error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE
          }
        }
        logger.info(
          LogCategory.SYSTEM,
          `[IntlOAuthService] 区域未确认或跨区认证，凭据已暂存至主进程内存槽 (attemptId=${attemptId}, targetRegion=${targetRegion})`
        )
      } else {
        await this.deps.deviceBindService.setDeviceToken(String(data.device_token))
        await this.deps.deviceBindService.clearUnseatedDeviceToken()
      }
      this.focusMainWindow()
      return {
        success: true,
        requestId,
        status: 'bound',
        user: sanitizeUserInfo(data.user)
      }
    }

    // 分支 B：设备槽位已满（SLOT_LIMIT_REACHED），仅持久化至独立 unseated 槽，绝不覆盖既有 seated 凭据，绝不下发渲染进程
    if (data?.need_evict === true || data?.error_code === API_ERROR_CODES.SLOT_LIMIT_REACHED) {
      if (data?.device_token) {
        await this.deps.deviceBindService.setUnseatedDeviceToken(String(data.device_token))
      }
      this.focusMainWindow()
      return {
        success: true,
        requestId,
        status: 'need_evict'
      }
    }

    const parsed = parseApiError(data)
    return {
      success: false,
      requestId,
      status: 'error',
      error_code:
        parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
          ? API_ERROR_CODES.BIND_FAILED
          : parsed.error_code,
      ...(parsed.params ? { params: parsed.params } : {})
    }
  }

  /**
   * 启动国际版 OAuth 外部浏览器 PKCE 登录（Google / Microsoft Azure / GitHub）
   */
  public async startIntlOAuth(payload: {
    provider: IntlOAuthProvider
    forceAccountPicker?: boolean
  }): Promise<IntlAuthResult> {
    const provider = payload?.provider
    if (provider !== 'google' && provider !== 'azure' && provider !== 'github') {
      return { success: false, status: 'error', error_code: API_ERROR_CODES.INVALID_PROVIDER }
    }

    // committing / unknown 阶段不可中止、禁止 supersede
    if (this.inflight) {
      if (this.inflight.phase === 'committing' || this.inflight.phase === 'unknown') {
        return { success: false, status: 'error', error_code: API_ERROR_CODES.BUSY }
      }
      // waiting 阶段经幂等 finishRequest supersede 旧飞行
      this.finishRequest(this.inflight.requestId, { kind: 'superseded' })
    }

    const requestId = crypto.randomUUID()
    const pkceStorage = new MemoryPkceStorage()
    let authClient: SupabaseClient | null = null
    let currentAccessToken: string | null = null

    const state: InflightAuthState = {
      kind: 'oauth-loopback',
      phase: 'waiting',
      requestId,
      abort: new AbortController(),
      provider,
      finished: false
    }
    this.inflight = state
    this.emitAuthEvent({ requestId, phase: 'waiting' })

    try {
      // 1. 申请固定端口池 Loopback 或降级为 firefly:// 深链
      const channel = await acquireLoopbackOrFallback({
        createHttpServer: this.deps.createHttpServer,
        getLocale: this.deps.getLocale,
        onCallback: callbackParams => {
          const current = this.inflight
          if (current && current.requestId === requestId && current.phase === 'waiting') {
            if (current.timeoutTimer) {
              clearTimeout(current.timeoutTimer)
              current.timeoutTimer = undefined
            }
            const resolveWaiting = current.resolveWaiting
            current.resolveWaiting = undefined
            current.server = undefined
            if (resolveWaiting) {
              resolveWaiting({
                kind: 'callback',
                code: callbackParams.code,
                error: callbackParams.error
              })
            }
          }
        }
      })

      // 若在异步监听期间已被新请求 supersede 或取消，立即回收端口并退出
      if (state.finished || this.inflight?.requestId !== requestId) {
        if (channel.mode === 'loopback') {
          closeLoopbackServer(channel.server)
        }
        return { success: false, requestId, status: 'superseded' }
      }

      if (channel.mode === 'loopback') {
        state.kind = 'oauth-loopback'
        state.server = channel.server
      } else {
        state.kind = 'oauth-deeplink'
      }

      // 2. 创建临时隔离 Auth Client 并构造 Provider 精确授权参数
      const { url, anonKey } = this.deps.getSupabaseConfig()
      authClient = this.deps.createAuthClient(
        url,
        anonKey,
        pkceStorage,
        this.deps.committingTimeoutMs,
        () => currentAccessToken
      )

      const oauthOptions: {
        redirectTo: string
        skipBrowserRedirect: boolean
        scopes?: string
        queryParams?: Record<string, string>
      } = {
        redirectTo: channel.redirectTo,
        skipBrowserRedirect: true
      }

      if (provider === 'azure') {
        oauthOptions.scopes = 'email openid profile'
      }

      if (payload.forceAccountPicker === true && (provider === 'google' || provider === 'azure')) {
        oauthOptions.queryParams = { prompt: 'select_account' }
      }

      const { data: oauthData, error: oauthErr } = await authClient.auth.signInWithOAuth({
        provider,
        options: oauthOptions
      })

      if (state.finished || this.inflight?.requestId !== requestId) {
        return { success: false, requestId, status: 'superseded' }
      }

      if (oauthErr || !oauthData?.url) {
        const parsed = parseApiError(null, oauthErr)
        const errorCode =
          parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
            ? API_ERROR_CODES.OAUTH_INIT_FAILED
            : parsed.error_code
        logger.warn(LogCategory.SYSTEM, '[IntlOAuthService] signInWithOAuth 生成授权链接失败:', {
          provider,
          error_code: errorCode,
          raw: oauthErr?.message || 'missing_url'
        })
        return {
          success: false,
          requestId,
          status: 'error',
          error_code: errorCode,
          ...(parsed.params ? { params: parsed.params } : {})
        }
      }

      state.authUrl = oauthData.url

      // 3. 唤起系统默认浏览器完成 IdP 授权
      await this.deps.openExternal(oauthData.url)

      if (state.finished || this.inflight?.requestId !== requestId) {
        return { success: false, requestId, status: 'superseded' }
      }

      // 4. 等待 Loopback 或 DeepLink 回调（300s 超时）
      const waitingOutcome = await new Promise<WaitingOutcome>(resolve => {
        state.resolveWaiting = resolve
        state.timeoutTimer = setTimeout(() => {
          this.finishRequest(requestId, { kind: 'timeout' })
        }, this.deps.waitingTimeoutMs)
      })

      if (waitingOutcome.kind === 'superseded') {
        return { success: false, requestId, status: 'superseded' }
      }
      if (waitingOutcome.kind === 'cancelled') {
        return { success: false, requestId, status: 'cancelled' }
      }
      if (waitingOutcome.kind === 'timeout') {
        return {
          success: false,
          requestId,
          status: 'timeout',
          error_code: API_ERROR_CODES.LOGIN_TIMEOUT
        }
      }
      if (!waitingOutcome.code) {
        return {
          success: false,
          requestId,
          status: 'error',
          error_code: normalizeOAuthCallbackError(waitingOutcome.error)
        }
      }

      // 5. 进入 committing 阶段（不可中止、禁 supersede、强制 30s 超时）
      state.phase = 'committing'
      this.emitAuthEvent({ requestId, phase: 'committing' })

      let exchangeData: any
      let exchangeErr: any
      try {
        const res = await this.withCommittingTimeout(() =>
          authClient!.auth.exchangeCodeForSession(waitingOutcome.code!)
        )
        exchangeData = res?.data
        exchangeErr = res?.error
      } catch (err: any) {
        if (isTimeoutError(err)) {
          logger.warn(
            LogCategory.SYSTEM,
            '[IntlOAuthService] exchangeCodeForSession 超时，直接返回 LOGIN_SESSION_EXPIRED'
          )
          return {
            success: false,
            requestId,
            status: 'error',
            error_code: API_ERROR_CODES.LOGIN_SESSION_EXPIRED
          }
        }
        const parsed = parseApiError(null, err)
        return {
          success: false,
          requestId,
          status: 'error',
          error_code:
            parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
              ? API_ERROR_CODES.EXCHANGE_FAILED
              : parsed.error_code
        }
      }

      const accessToken = exchangeData?.session?.access_token
      const expiresAtSec = exchangeData?.session?.expires_at
      if (exchangeErr || !accessToken) {
        logger.warn(LogCategory.SYSTEM, '[IntlOAuthService] exchangeCodeForSession 失败:', {
          requestId,
          error: exchangeErr?.message || 'missing_access_token'
        })
        return {
          success: false,
          requestId,
          status: 'error',
          error_code: API_ERROR_CODES.LOGIN_SESSION_EXPIRED
        }
      }

      // 6. 携带短效 JWT 调用 rpc_bind_intl_device（含 unknown 单次幂等恢复）
      currentAccessToken = accessToken
      return await this.bindDeviceWithRecovery(authClient, accessToken, expiresAtSec, requestId)
    } catch (err: any) {
      logger.error(LogCategory.SYSTEM, '[IntlOAuthService] startIntlOAuth 异常:', {
        requestId,
        error: err?.message || 'unknown'
      })
      const parsed = parseApiError(null, err)
      return {
        success: false,
        requestId,
        status: 'error',
        error_code:
          parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
            ? API_ERROR_CODES.OAUTH_FAILED
            : parsed.error_code
      }
    } finally {
      currentAccessToken = null
      this.cleanupIsolatedAuthResources(authClient, pkceStorage)
      this.finishRequest(requestId)
    }
  }

  /**
   * 仅在 waiting 态复用原 authUrl 重开系统浏览器（不 supersede、不换端口、不重置计时器）
   */
  public async reopenIntlOAuthBrowser(): Promise<ReopenIntlOAuthBrowserResult> {
    if (!this.inflight || this.inflight.phase !== 'waiting' || !this.inflight.authUrl) {
      return { success: false, error_code: API_ERROR_CODES.LOGIN_SESSION_EXPIRED }
    }
    try {
      await this.deps.openExternal(this.inflight.authUrl)
      return { success: true }
    } catch (err: any) {
      logger.warn(LogCategory.SYSTEM, '[IntlOAuthService] reopenIntlOAuthBrowser 失败:', {
        error: err?.message || 'unknown'
      })
      return { success: false, error_code: API_ERROR_CODES.LOGIN_SESSION_EXPIRED }
    }
  }

  /**
   * 取消当前处于 waiting 态的 OAuth 飞行并释放 Loopback 端口；
   * committing / unknown 阶段不可中止，严禁强行中断
   */
  public async cancelIntlOAuth(): Promise<{ success: boolean }> {
    if (!this.inflight) {
      return { success: true }
    }
    if (this.inflight.phase !== 'waiting') {
      return { success: false }
    }
    this.finishRequest(this.inflight.requestId, { kind: 'cancelled' })
    return { success: true }
  }

  /**
   * 接收主进程 deepLinkManager 拦截并转交的 firefly://auth/callback 深链：
   * - 严禁将 code 广播给渲染层，日志严格脱敏
   * - 本机已 seated 且无活跃飞行时静默忽略（防止用户刷新旧浏览器页重放）
   * - 未登录且 inflight 为空时置顶窗口并发送 LOGIN_SESSION_EXPIRED 脱敏事件
   */
  public handleDeepLinkCallback(rawUrl: string): {
    handled: boolean
    ignored?: boolean
    expired?: boolean
  } {
    logger.info(
      LogCategory.SYSTEM,
      `[IntlOAuthService] 处理深链认证回调: ${sanitizeUrlForLog(rawUrl)}`
    )

    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      return { handled: false }
    }

    const isAuthCallback =
      parsed.protocol === 'firefly:' &&
      parsed.hostname.toLowerCase() === 'auth' &&
      parsed.pathname.replace(/\/+$/, '').toLowerCase() === '/callback'

    if (!isAuthCallback) {
      return { handled: false }
    }

    const current = this.inflight
    if (current && current.phase !== 'waiting') {
      // committing / unknown 阶段收到重复深链直接静默忽略，绝不推送 LOGIN_SESSION_EXPIRED 打断正在提交的登录流程
      return { handled: true, ignored: true }
    }
    if (!current) {
      // 已 seated 登录态下收到重放深链直接静默忽略
      if (this.deps.deviceBindService.getDeviceToken()) {
        return { handled: true, ignored: true }
      }
      // 未登录且 inflight 为空（如应用重启导致内存 code_verifier 丢失）：置顶窗口并推送脱敏失效事件
      this.focusMainWindow()
      this.emitAuthEvent({ status: 'error', error_code: API_ERROR_CODES.LOGIN_SESSION_EXPIRED })
      return { handled: true, expired: true }
    }

    const callbackParams = extractOAuthCallbackParams(parsed.searchParams)
    if (current.timeoutTimer) {
      clearTimeout(current.timeoutTimer)
      current.timeoutTimer = undefined
    }
    if (current.server) {
      closeLoopbackServer(current.server)
      current.server = undefined
    }
    this.focusMainWindow()

    const resolveWaiting = current.resolveWaiting
    current.resolveWaiting = undefined
    if (resolveWaiting) {
      resolveWaiting({
        kind: 'callback',
        code: callbackParams.code,
        error: callbackParams.error
      })
    }

    return { handled: true }
  }

  /**
   * 国际版端内发送邮箱验证码（不占 inflight 槽位）：
   * 1. 发信前先 cancelIntlOAuth() 释放可能挂起的 waiting Loopback 端口
   * 2. 每邮箱 60s 冷却与轻量防抖锁
   * 3. 先调用 rpc_precheck_intl_email，未通过直接返回（GoTrue signInWithOtp 调用次数严格为 0）
   * 4. 通过后调用 signInWithOtp({ email, options: { shouldCreateUser: true } })
   * 5. 成功后返回 cooldown_seconds: 60 并记录 600s 有效上下文
   */
  public async sendIntlEmailOtp(payload: { email: string }): Promise<SendIntlEmailOtpResult> {
    await this.cancelIntlOAuth()

    const emailCanonical = String(payload?.email || '')
      .trim()
      .toLowerCase()
    if (!emailCanonical || emailCanonical.length > 320) {
      return { success: false, error_code: API_ERROR_CODES.INVALID_EMAIL }
    }

    const now = this.deps.now()
    const cooldownUntil = this.otpCooldownByEmail.get(emailCanonical)
    if (cooldownUntil && now < cooldownUntil) {
      const cooldownSeconds = Math.max(1, Math.ceil((cooldownUntil - now) / 1000))
      return {
        success: false,
        error_code: API_ERROR_CODES.OTP_COOLDOWN,
        params: { cooldown_seconds: cooldownSeconds },
        cooldown_seconds: cooldownSeconds
      }
    }

    if (this.otpSendingEmails.has(emailCanonical)) {
      return { success: false, error_code: API_ERROR_CODES.BUSY }
    }

    this.otpSendingEmails.add(emailCanonical)
    const pkceStorage = new MemoryPkceStorage()
    let authClient: SupabaseClient | null = null

    try {
      const { url, anonKey } = this.deps.getSupabaseConfig()
      // Email OTP 必须使用 implicit：flowType='pkce' 会让 signInWithOtp 附带 code_challenge，
      // 导致 GoTrue 给验证码写入 pkce_ 前缀，随后 verifyOtp({ email, token, type: 'email' }) 恒报过期/无效。
      authClient = this.deps.createAuthClient(
        url,
        anonKey,
        pkceStorage,
        this.deps.committingTimeoutMs,
        undefined,
        'implicit'
      )

      const schema = this.deps.getSchemaName()
      const { data: precheckData, error: precheckErr } = await (authClient as any)
        .schema(schema)
        .rpc('rpc_precheck_intl_email', {
          p_email: emailCanonical
        })

      if (precheckErr) {
        logger.warn(LogCategory.SYSTEM, '[IntlOAuthService] rpc_precheck_intl_email 失败:', {
          error: precheckErr?.message || 'unknown'
        })
        const parsed = parseApiError(null, precheckErr)
        return {
          success: false,
          error_code:
            parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
              ? API_ERROR_CODES.EMAIL_UNAVAILABLE
              : parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {})
        }
      }

      if (!precheckData?.allowed) {
        const parsed = parseApiError(precheckData)
        return {
          success: false,
          error_code:
            parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
              ? API_ERROR_CODES.EMAIL_UNAVAILABLE
              : parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {})
        }
      }

      const { error: otpErr } = await authClient.auth.signInWithOtp({
        email: emailCanonical,
        options: {
          shouldCreateUser: true
        }
      })

      if (otpErr) {
        const parsed = parseApiError(null, otpErr)
        const errorCode =
          parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
            ? API_ERROR_CODES.SEND_OTP_FAILED
            : parsed.error_code
        logger.warn(LogCategory.SYSTEM, '[IntlOAuthService] GoTrue signInWithOtp 发送失败:', {
          status: Number((otpErr as any)?.status || 0),
          error_code: errorCode,
          raw: otpErr?.message || 'unknown'
        })
        return {
          success: false,
          error_code: errorCode,
          ...(parsed.params ? { params: parsed.params } : {})
        }
      }

      const sentAt = this.deps.now()
      this.otpCooldownByEmail.set(emailCanonical, sentAt + this.deps.otpCooldownMs)
      this.otpContext = {
        emailCanonical,
        sentAt,
        expiresAt: sentAt + this.deps.otpContextTtlMs
      }

      return {
        success: true,
        cooldown_seconds: Math.round(this.deps.otpCooldownMs / 1000)
      }
    } catch (err: any) {
      logger.warn(LogCategory.SYSTEM, '[IntlOAuthService] sendIntlEmailOtp 异常:', {
        error: err?.message || 'unknown'
      })
      if (isTimeoutError(err)) {
        return {
          success: false,
          error_code: API_ERROR_CODES.OTP_SERVICE_UNAVAILABLE
        }
      }
      const parsed = parseApiError(null, err)
      return {
        success: false,
        error_code:
          parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
            ? API_ERROR_CODES.SEND_OTP_FAILED
            : parsed.error_code
      }
    } finally {
      this.otpSendingEmails.delete(emailCanonical)
      this.cleanupIsolatedAuthResources(authClient, pkceStorage)
    }
  }

  /**
   * 国际版端内校验 6 位邮箱验证码并绑定本机：
   * - 相同 (email, code) 双击复用同一 Promise
   * - 校验输入邮箱与当前 600s 等待上下文一致
   * - 进入 committing 态（不可中止、30s 超时）
   */
  public verifyIntlEmailOtp(payload: { email: string; code: string }): Promise<IntlAuthResult> {
    const emailCanonical = String(payload?.email || '')
      .trim()
      .toLowerCase()
    const trimmedCode = String(payload?.code || '').trim()

    // 相同 (email, code) 双击幂等复用同一 Promise
    if (
      this.inflightVerifyOtp &&
      this.inflightVerifyOtp.emailCanonical === emailCanonical &&
      this.inflightVerifyOtp.code === trimmedCode
    ) {
      return this.inflightVerifyOtp.promise
    }

    const promise = this.executeVerifyIntlEmailOtp(emailCanonical, trimmedCode)
    this.inflightVerifyOtp = {
      emailCanonical,
      code: trimmedCode,
      promise
    }
    promise.finally(() => {
      if (this.inflightVerifyOtp?.promise === promise) {
        this.inflightVerifyOtp = null
      }
    })

    return promise
  }

  private async executeVerifyIntlEmailOtp(
    emailCanonical: string,
    trimmedCode: string
  ): Promise<IntlAuthResult> {
    if (!emailCanonical || !trimmedCode) {
      return { success: false, status: 'error', error_code: API_ERROR_CODES.EMAIL_OTP_INVALID }
    }

    const now = this.deps.now()
    if (!this.otpContext || now > this.otpContext.expiresAt) {
      this.otpContext = null
      return { success: false, status: 'error', error_code: API_ERROR_CODES.LOGIN_SESSION_EXPIRED }
    }

    if (this.otpContext.emailCanonical !== emailCanonical) {
      return { success: false, status: 'error', error_code: API_ERROR_CODES.EMAIL_MISMATCH }
    }

    // committing / unknown 阶段不可中止
    if (this.inflight) {
      if (this.inflight.phase === 'committing' || this.inflight.phase === 'unknown') {
        return { success: false, status: 'error', error_code: API_ERROR_CODES.BUSY }
      }
      this.finishRequest(this.inflight.requestId, { kind: 'superseded' })
    }

    const requestId = crypto.randomUUID()
    const pkceStorage = new MemoryPkceStorage()
    let authClient: SupabaseClient | null = null
    let currentAccessToken: string | null = null

    const state: InflightAuthState = {
      kind: 'verify-email-otp',
      phase: 'committing',
      requestId,
      abort: new AbortController(),
      finished: false
    }
    this.inflight = state
    this.emitAuthEvent({ requestId, phase: 'committing' })

    try {
      const { url, anonKey } = this.deps.getSupabaseConfig()
      authClient = this.deps.createAuthClient(
        url,
        anonKey,
        pkceStorage,
        this.deps.committingTimeoutMs,
        () => currentAccessToken,
        'implicit'
      )

      let verifyData: any
      let verifyErr: any
      try {
        const res = await this.withCommittingTimeout(() =>
          authClient!.auth.verifyOtp({
            email: emailCanonical,
            token: trimmedCode,
            type: 'email'
          })
        )
        verifyData = res?.data
        verifyErr = res?.error
      } catch (err: any) {
        if (isTimeoutError(err)) {
          logger.warn(
            LogCategory.SYSTEM,
            '[IntlOAuthService] verifyOtp 超时，直接返回 LOGIN_SESSION_EXPIRED'
          )
          return {
            success: false,
            requestId,
            status: 'error',
            error_code: API_ERROR_CODES.LOGIN_SESSION_EXPIRED
          }
        }
        const parsed = parseApiError(null, err)
        return {
          success: false,
          requestId,
          status: 'error',
          error_code:
            parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
              ? API_ERROR_CODES.VERIFY_OTP_FAILED
              : parsed.error_code
        }
      }

      const accessToken = verifyData?.session?.access_token
      const expiresAtSec = verifyData?.session?.expires_at
      if (verifyErr || !accessToken) {
        // 验证码错误/过期时保留 otpContext，允许用户在 600s 内重新输入
        const parsed = parseApiError(null, verifyErr)
        const errorCode =
          parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
            ? API_ERROR_CODES.EMAIL_OTP_INVALID
            : parsed.error_code
        logger.warn(LogCategory.SYSTEM, '[IntlOAuthService] verifyOtp 校验失败:', {
          requestId,
          error_code: errorCode,
          raw: verifyErr?.message || 'invalid_otp'
        })
        return {
          success: false,
          requestId,
          status: 'error',
          error_code: errorCode,
          ...(parsed.params ? { params: parsed.params } : {})
        }
      }

      currentAccessToken = accessToken
      const bindResult = await this.bindDeviceWithRecovery(
        authClient,
        accessToken,
        expiresAtSec,
        requestId
      )

      if (bindResult.status === 'bound' || bindResult.status === 'need_evict') {
        this.otpContext = null
      }

      return bindResult
    } catch (err: any) {
      logger.error(LogCategory.SYSTEM, '[IntlOAuthService] verifyIntlEmailOtp 异常:', {
        requestId,
        error: err?.message || 'unknown'
      })
      const parsed = parseApiError(null, err)
      return {
        success: false,
        requestId,
        status: 'error',
        error_code:
          parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
            ? API_ERROR_CODES.VERIFY_OTP_FAILED
            : parsed.error_code
      }
    } finally {
      currentAccessToken = null
      this.cleanupIsolatedAuthResources(authClient, pkceStorage)
      this.finishRequest(requestId)
    }
  }
}
