// @doc-anchor: docs/specs/user-membership-and-multi-device-management-spec.md#44-已登录设备离线冷启动与-30-天软提示
// @doc-anchor: docs/specs/user-based-invitation-and-mandatory-email-binding-spec.md
import os from 'os'
import crypto from 'crypto'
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
import { getMainWindow } from '../../main/window'
import {
  isRegionConfirmed,
  resolveAppRegion,
  resolveAppRegionState,
  getCurrentAuthAttempt,
  isCurrentAttempt,
  getAuthAbortSignal
} from '../../main/worktree-env'

import { DeviceBindServiceBase } from './device-bind-service/device-bind-base'
import {
  normalizeDevicePlatform,
  type DeviceBindStatus,
  type UnseatedSessionStatus,
  type DeviceBindCodeResult,
  type PollBindResultResponse,
  type SeatedDeviceItem,
  type ListSeatedDevicesResponse,
  type SeatDeviceResponse,
  type BuyDeviceSlotAddonResponse,
  type SendEmailOtpResponse,
  type CompleteEmailBindingResponse
} from './device-bind-service/types'

export {
  normalizeDevicePlatform,
  type DeviceBindStatus,
  type UnseatedSessionStatus,
  type DeviceBindCodeResult,
  type PollBindResultResponse,
  type SeatedDeviceItem,
  type ListSeatedDevicesResponse,
  type SeatDeviceResponse,
  type BuyDeviceSlotAddonResponse,
  type SendEmailOtpResponse,
  type CompleteEmailBindingResponse
}

export class DeviceBindService extends DeviceBindServiceBase {
  private static instance: DeviceBindService | null = null

  private constructor() {
    super()
  }

  public static getInstance(): DeviceBindService {
    if (!DeviceBindService.instance) {
      DeviceBindService.instance = new DeviceBindService()
    }
    return DeviceBindService.instance
  }

  /**
   * 生成设备绑定短码并拉取微信官方带参小程序码图片
   * 遵循高安全轮询契约：
   * 1. 客户端生成 32 字节高熵随机 poll_secret；
   * 2. 计算 SHA256 散列后传入 rpc_create_device_bind_code (p_poll_secret_hash)；
   * 3. 短码与小程序码配套下发，轮询时必须持有原始 poll_secret。
   */
  public async createDeviceBindCode(forceRefresh = false): Promise<DeviceBindCodeResult> {
    // 微信官方小程序码（wxpay-qrcode）仅服务中国大陆区 Schema（aifolder_v4_cn_production）。
    // 未确认态下若后台 RegionProbe 静默将主进程 regionSuggested 改写为 intl，或子组件 useEffect 先于
    // setPendingAuthRegion('cn') 到达，允许切区时必须锚定 targetRegion='cn'，严禁将微信短码错写进 intl Schema。
    let targetRegion = this.getTargetRegion()
    if (targetRegion !== 'cn') {
      const regionState = resolveAppRegionState({ isAccountBound: Boolean(this.getDeviceToken()) })
      if (regionState.canSwitchInAuth) {
        logger.info(
          LogCategory.SYSTEM,
          `[DeviceBindService] createDeviceBindCode 检测到目标区域漂移 (${targetRegion})，微信扫码流程强制锚定至 cn`
        )
        targetRegion = 'cn'
      }
    }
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
      const schema = getSharedSchemaName({ region: targetRegion })
      try {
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
          let rawStatus: number | undefined
          let rawBodyPreview: string | undefined
          try {
            const ctx = (qrErr as any)?.context
            if (ctx) {
              rawStatus = Number(ctx.status) || undefined
              const reader = typeof ctx.clone === 'function' ? ctx.clone() : ctx
              if (reader && typeof reader.text === 'function') {
                const text = await reader.text()
                if (text) rawBodyPreview = text.slice(0, 300)
              }
            }
          } catch {
            // 忽略诊断体读取异常，不影响主错误解析链路
          }
          const parsed = await parseFunctionInvokeError(qrData, qrErr)
          qrErrorCode =
            parsed.error_code === API_ERROR_CODES.UNKNOWN_ERROR
              ? API_ERROR_CODES.WX_QRCODE_UNAVAILABLE
              : parsed.error_code
          qrErrorParams = parsed.params
          logger.warn(
            LogCategory.SYSTEM,
            '[DeviceBindService] wxpay-qrcode bind 换码失败:',
            parsed.debug_message || qrErr || qrData,
            {
              region: targetRegion,
              schema,
              httpStatus: rawStatus,
              rawBody: rawBodyPreview
            }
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
    const activeAttempt = getCurrentAuthAttempt()
    let targetRegion = activeAttempt?.targetRegion ?? this.getTargetRegion()
    if (targetRegion !== 'cn') {
      const regionState = resolveAppRegionState({ isAccountBound: Boolean(this.getDeviceToken()) })
      if (regionState.canSwitchInAuth) {
        targetRegion = 'cn'
      }
    }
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
          const hideToken =
            stagedToken || !isRegionConfirmed() || targetRegion !== resolveAppRegion()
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
    evictDeviceId?: string | null,
    idempotencyKey?: string | null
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
      const seatBody: Record<string, unknown> = {
        evictDeviceId: evictDeviceId || null,
        deviceLabel: os.hostname(),
        platform: normalizeDevicePlatform(process.platform),
        schema: getSharedSchemaName({ region: targetRegion }),
        region: targetRegion
      }
      if (evictDeviceId) {
        seatBody.idempotencyKey =
          typeof idempotencyKey === 'string' && idempotencyKey.trim().length > 0
            ? idempotencyKey.trim()
            : crypto.randomUUID()
      }

      const { data, error } = await client.functions.invoke('seat-device', {
        headers: {
          authorization: `Bearer ${token}`
        },
        body: seatBody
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
          slot_limit: extraPayload?.slot_limit,
          unbind_cost: extraPayload?.unbind_cost,
          slot_addon_cost: extraPayload?.slot_addon_cost,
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
          slot_limit: data?.slot_limit,
          unbind_cost: data?.unbind_cost,
          slot_addon_cost: data?.slot_addon_cost,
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
        already_seated: !!data.already_seated,
        takeover: !!data.takeover,
        evicted: !!data.evicted,
        replayed: !!data.replayed,
        cost: typeof data.cost === 'number' ? data.cost : undefined,
        balance_after: typeof data.balance_after === 'number' ? data.balance_after : undefined,
        slot_index: data.slot_index,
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
   * 原子加购永久设备席位（可选原地入座），通过 seat-device action='buy_slot_addon'
   */
  public async buyDeviceSlotAddon(payload: {
    sessionToken?: string
    clientOpId?: string
    mode: 'buy_only' | 'buy_and_seat'
  }): Promise<BuyDeviceSlotAddonResponse> {
    const targetRegion = this.getTargetRegion()
    const attemptId = this.ensureActiveAttemptId(targetRegion)
    const authSignal = getAuthAbortSignal()
    try {
      const unseatedToken = await this.ensureUnseatedDeviceTokenLoaded()
      const token = payload?.sessionToken || unseatedToken || this.getDeviceToken()
      if (!token) {
        return { success: false, error_code: API_ERROR_CODES.NO_SESSION_TOKEN }
      }

      const clientOpId =
        typeof payload?.clientOpId === 'string' && payload.clientOpId.trim().length > 0
          ? payload.clientOpId.trim()
          : crypto.randomUUID()

      const client = this.getClient()
      const { data, error } = await client.functions.invoke('seat-device', {
        headers: {
          authorization: `Bearer ${token}`
        },
        body: {
          action: 'buy_slot_addon',
          mode: payload.mode,
          clientOpId,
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
        const parsed = await parseFunctionInvokeError(data, error)
        logger.warn(
          LogCategory.SYSTEM,
          '[DeviceBindService] buyDeviceSlotAddon 失败:',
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
              ? API_ERROR_CODES.SEAT_FAILED
              : parsed.error_code,
          ...(parsed.params ? { params: parsed.params } : {}),
          ...(parsed.debug_message ? { message: parsed.debug_message } : {})
        }
      }

      if (
        payload.mode === 'buy_and_seat' &&
        data.seated &&
        (payload?.sessionToken || unseatedToken)
      ) {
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
        purchased: !!data.purchased,
        replayed: !!data.replayed,
        already_seated: !!data.already_seated,
        seated: !!data.seated,
        takeover: !!data.takeover,
        cost: typeof data.cost === 'number' ? data.cost : undefined,
        balance_after: typeof data.balance_after === 'number' ? data.balance_after : undefined,
        slot_limit: typeof data.slot_limit === 'number' ? data.slot_limit : undefined,
        slot_index: data.slot_index ?? null
      }
    } catch (err: any) {
      if (authSignal.aborted || !isCurrentAttempt(attemptId)) {
        return { success: false, error_code: API_ERROR_CODES.AUTH_ATTEMPT_STALE }
      }
      logger.error(LogCategory.SYSTEM, '[DeviceBindService] buyDeviceSlotAddon 异常:', err)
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
        unbind_cost: typeof data.unbind_cost === 'number' ? data.unbind_cost : undefined,
        slot_addon_cost:
          typeof data.slot_addon_cost === 'number' ? data.slot_addon_cost : undefined,
        is_locked: typeof data.is_locked === 'boolean' ? data.is_locked : undefined,
        tier: typeof data.tier === 'string' ? data.tier : undefined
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
   * 退出登录（与设备解绑解耦）：
   * 1. 仅彻底清空本地设备会话凭据 (DEVICE_AUTH_TOKEN、BIND_SESSION_TOKEN 与 UNSEATED_TOKEN)，不调用云端解绑、不释放设备席位、不扣萤火
   * 2. 重置 UserTierService 并广播 deviceUnbound 事件通知前端刷新状态
   */
  public async logout(): Promise<{ success: boolean; message?: string }> {
    try {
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
      try {
        const { regionIpcController } = await import('../../main/ipc-handlers/region')
        regionIpcController.broadcastRegionState()
      } catch (regionErr) {
        logger.warn(
          LogCategory.SYSTEM,
          '[DeviceBindService] 退出登录广播 region:stateChanged 异常:',
          regionErr
        )
      }
      const mainWindow = getMainWindow()
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('userTier/deviceUnbound')
      }
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[DeviceBindService] 退出登录异常:', err)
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
   * 主动解绑设备 (本机或指定设备)，透传客户端 UUID v4 幂等流水号
   */
  public async unbindDevice(payload?: {
    deviceId?: string
    machineId?: string
    idempotencyKey?: string
  }): Promise<{
    success: boolean
    cost?: number
    balance_after?: number
    replayed?: boolean
    already_unbound?: boolean
    error_code?: ApiErrorCode | (string & {})
    params?: ApiErrorParams
    message?: string
  }> {
    try {
      const token = this.getDeviceToken()
      if (!token) {
        return { success: false, error_code: API_ERROR_CODES.NO_SESSION_TOKEN }
      }

      const idempotencyKey =
        typeof payload?.idempotencyKey === 'string' && payload.idempotencyKey.trim().length > 0
          ? payload.idempotencyKey.trim()
          : crypto.randomUUID()

      const client = this.getClient()
      const { data, error } = await client.functions.invoke('seat-device', {
        headers: {
          authorization: `Bearer ${token}`
        },
        body: {
          action: 'unbind',
          deviceId: payload?.deviceId,
          machineId: payload?.machineId,
          idempotencyKey,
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
        try {
          const { regionIpcController } = await import('../../main/ipc-handlers/region')
          regionIpcController.broadcastRegionState()
        } catch (regionErr) {
          logger.warn(
            LogCategory.SYSTEM,
            '[DeviceBindService] 解绑设备广播 region:stateChanged 异常:',
            regionErr
          )
        }
        const mainWindow = getMainWindow()
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('userTier/deviceUnbound')
        }
      }

      return {
        success: true,
        cost: typeof data.cost === 'number' ? data.cost : undefined,
        balance_after: typeof data.balance_after === 'number' ? data.balance_after : undefined,
        replayed: !!data.replayed,
        already_unbound: !!data.already_unbound,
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
