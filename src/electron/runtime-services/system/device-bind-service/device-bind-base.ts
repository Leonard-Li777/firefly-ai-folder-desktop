/**
 * 设备绑定服务基类（持有全部实例字段与凭据/会话/状态基础能力）
 * 遵循 ESNext useDefineForClassFields 安全红线：所有实例字段均收敛于本基类。
 */

// @doc-anchor: docs/specs/user-membership-and-multi-device-management-spec.md#44-已登录设备离线冷启动与-30-天软提示
// @doc-anchor: docs/specs/user-based-invitation-and-mandatory-email-binding-spec.md
import fs from 'node:fs'
import path from 'node:path'
import { app, safeStorage } from 'electron'
import { WORKSPACE_CONSTANTS } from '@firefly/server'
import {
  API_ERROR_CODES,
  logger,
  LogCategory,
  getSharedSchemaName,
  parseApiError,
  parseFunctionInvokeError
} from '@firefly/shared'
import { SystemIdentityService } from '../system-identity-service'
import { RemoteConfigService } from '../remote-config-service'
import { createSupabaseClient } from '../supabase-client-factory'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { SupabaseClient } from '@supabase/supabase-js'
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
} from '../../../main/worktree-env'

import { emitRuntimeContextChange } from '../workspace-runtime-context-bus'
import type { DeviceBindStatus, UnseatedSessionStatus } from './types'

export type CredentialState = 'HYDRATING' | 'CONFIRMED_ABSENT' | 'PRESENT'

export abstract class DeviceBindServiceBase {
  /**
   * 独立未入座（unseated）凭据槽内存缓存：
   * 满槽 SLOT_LIMIT_REACHED 返回的临时 device_token 仅驻留此独立槽位（并经 safeStorage 加密落盘），
   * 绝不覆盖既有 30 天正式 seated 凭据（DEVICE_AUTH_TOKEN），也绝不下发给渲染进程。
   */
  protected unseatedDeviceToken: string | null = null
  protected unseatedTokenLoaded = false
  protected credentialState: CredentialState = 'HYDRATING'
  protected authSessionEpoch = 0

  protected constructor() {}

  /** 获取单调递增的认证会话世代号（每次凭据写入/清理/切号/被动解绑均递增） */
  public getAuthSessionEpoch(): number {
    return this.authSessionEpoch
  }

  /** 主动递增会话世代号（供离线证书过期或被动解绑失效时作废在途云端响应与收敛批次） */
  public bumpAuthSessionEpoch(): number {
    this.authSessionEpoch += 1
    return this.authSessionEpoch
  }

  /**
   * 获取本地凭据水合状态：
   * - HYDRATING: 配置源尚未就绪，严禁将未加载误判为明确登出
   * - PRESENT: 存在可解密的非空 DEVICE_AUTH_TOKEN（不含本地 TTL 过期判定）
   * - CONFIRMED_ABSENT: 已确认无本地凭据
   */
  public getCredentialState(): CredentialState {
    if (this.credentialState === 'HYDRATING') {
      try {
        const config = ConfigOrchestrator.getInstance()
        const isReady =
          typeof (config as any).isInitialized === 'function'
            ? Boolean((config as any).isInitialized())
            : true
        if (!isReady) {
          return 'HYDRATING'
        }
        const token = config.getValue('DEVICE_AUTH_TOKEN') as string | undefined
        this.credentialState =
          typeof token === 'string' && token.trim().length > 0 ? 'PRESENT' : 'CONFIRMED_ABSENT'
      } catch {
        return 'HYDRATING'
      }
    }
    return this.credentialState
  }

  /**
   * 凭据唯一写入/清理边界回调：
   * 无论是否存在设备级离线证书，一律清空云端缓存、递增 authSessionEpoch 并广播 user_tier_changed。
   */
  protected async onCredentialBoundaryMutated(
    nextState: 'PRESENT' | 'CONFIRMED_ABSENT'
  ): Promise<void> {
    this.credentialState = nextState
    this.authSessionEpoch += 1
    try {
      const { UserTierService } = await import('../../user-tier/user-tier-service')
      await UserTierService.getInstance().clearCloudTierCacheOnCredentialChange()
    } catch (err) {
      logger.warn(
        LogCategory.SYSTEM,
        '[DeviceBindService] 凭据变更清理云端权益缓存失败（已继续）:',
        err
      )
    }
    try {
      emitRuntimeContextChange('user_tier_changed')
    } catch {
      // ignore in isolated unit tests
    }
    if (nextState === 'PRESENT') {
      try {
        const machineId = SystemIdentityService.getInstance().getMachineId()
        if (machineId) {
          const { UserTierService } = await import('../../user-tier/user-tier-service')
          void UserTierService.getInstance()
            .syncLocalCacheAndNotify(machineId)
            .catch(err => {
              logger.warn(
                LogCategory.SYSTEM,
                '[DeviceBindService] 凭据就绪后主动同步云端用户权益失败:',
                err
              )
            })
        }
      } catch (err) {
        logger.warn(
          LogCategory.SYSTEM,
          '[DeviceBindService] 凭据就绪后触发云端用户权益同步异常（已继续）:',
          err
        )
      }
    }
  }

  protected getClient(): SupabaseClient {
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
  protected async peekFunctionErrorExtras(error: any): Promise<Record<string, any> | null> {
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
  protected getUnseatedTokenFilePath(): string | null {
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
  protected async ensureUnseatedDeviceTokenLoaded(): Promise<string | null> {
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
      const config = ConfigOrchestrator.getInstance()
      const prevToken = (config.getValue('DEVICE_AUTH_TOKEN') as string | undefined) ?? ''
      const nextToken = typeof token === 'string' ? token : ''
      await config.updateValue('DEVICE_AUTH_TOKEN', nextToken)
      const hasToken = nextToken.trim().length > 0
      if (hasToken) {
        if (config.getValue<boolean>('HAS_EVER_LOGGED_IN') !== true) {
          await config.updateValue('HAS_EVER_LOGGED_IN', true)
        }
      }
      if (prevToken.trim() !== nextToken.trim()) {
        await this.onCredentialBoundaryMutated(hasToken ? 'PRESENT' : 'CONFIRMED_ABSENT')
      } else {
        this.credentialState = hasToken ? 'PRESENT' : 'CONFIRMED_ABSENT'
      }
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
  protected getTargetRegion(): AppRegion {
    return resolveAuthTargetRegion({ isAccountBound: Boolean(this.getDeviceToken()) })
  }

  protected getTargetSchema(): string {
    return getSharedSchemaName({ region: this.getTargetRegion() })
  }

  protected ensureActiveAttemptId(targetRegion: AppRegion): number {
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
  protected async commitOrStageSeatedDeviceToken(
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
  protected async clearSeatedDeviceToken(): Promise<void> {
    try {
      await ConfigOrchestrator.getInstance().updateValue('DEVICE_AUTH_TOKEN', '')
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 清理 DEVICE_AUTH_TOKEN 异常:', err)
    } finally {
      await this.onCredentialBoundaryMutated('CONFIRMED_ABSENT')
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
}
