/**
 * @generated DO NOT EDIT — 由 scripts/generate-api-errors.js 根据 error-catalog.json 自动生成
 *
 * 设计要点：
 * 1. 刻意不使用 .generated.ts 后缀，确保 scripts/audit-i18n-t.js 真实扫描本文件全部 t('...') 静态字面量；
 * 2. 所有词条均以静态字面量写入函数内 switch 分支，杜绝顶层静态对象在切换语言后不刷新的问题；
 * 3. 防手改由 scripts/generate-api-errors.js --check 与 scripts/audit-api-errors.js 保障。
 */

import { t as defaultT } from '@app/languages'

export type ApiErrorTranslateParams = Record<string, string | number>

function isValidParam(v: unknown): v is string | number {
  return (typeof v === 'string' && v.length > 0) || (typeof v === 'number' && Number.isFinite(v))
}

export function translateApiError(
  code?: string | null,
  params?: ApiErrorTranslateParams | null,
  translate?: typeof defaultT
): string {
  const t = translate ?? defaultT
  const normalized = (code || '').trim().toUpperCase()
  if (!normalized) return t('网络开小差了，请稍后重试')

  switch (normalized) {
    case 'ACCESS_DENIED':
      return t('登录授权未完成或无访问权限，请重试')
    case 'AGENT_COMMISSION_BELOW_MIN':
      if (isValidParam(params?.min_amount) && isValidParam(params?.matured_amount) && isValidParam(params?.immature_amount)) {
        return t('可提现佣金需满 {min_amount} 元（当前可提现 {matured_amount} 元，另有 {immature_amount} 元在确认期内）', { min_amount: params.min_amount, matured_amount: params.matured_amount, immature_amount: params.immature_amount })
      }
      return t('待结算佣金未达到最低提现门槛')
    case 'AGENT_COMMISSION_COOLING_ONLY':
      if (isValidParam(params?.immature_amount) && isValidParam(params?.earliest_mature_at) && isValidParam(params?.cooling_days)) {
        return t('有 {immature_amount} 元佣金还在 {cooling_days} 天确认期内，预计 {earliest_mature_at} 后可提现', { immature_amount: params.immature_amount, earliest_mature_at: params.earliest_mature_at, cooling_days: params.cooling_days })
      }
      return t('当前佣金还在确认期内，请到期后再申请提现')
    case 'AGENT_NOT_ACTIVE':
      return t('当前代理权限未激活或已暂停，请联系管理员处理')
    case 'AGENT_QR_CREATE_FAILED':
      return t('生成代理登录码失败，请刷新页面重试')
    case 'AGENT_QR_EXPIRED':
      return t('登录二维码已过期，请刷新页面重试')
    case 'AGENT_QR_NOT_FOUND':
      return t('登录二维码无效，请刷新页面重试')
    case 'AGENT_QR_USED':
      return t('该登录二维码已被使用，请刷新页面重试')
    case 'AGENT_STATUS_EXPIRED':
      return t('当前代理权限已过期，请联系管理员续期')
    case 'AGENT_WITHDRAW_MONTHLY_LIMIT':
      return t('本月已申请过提现，请下月再试')
    case 'ALLOW_ORDER_USER_MERGE_NOT_ENABLED':
      return t('账号合并服务暂未就绪，请联系客服处理')
    case 'ALREADY_CLAIMED':
      return t('该设备已完成认领，无需重复操作')
    case 'ALREADY_INVITED':
      return t('这个账号已经使用过邀请资格了')
    case 'ATTEMPT_NOT_FOUND':
      return t('未找到对应的支付记录，请刷新后重试')
    case 'AUTH_ATTEMPT_STALE':
      return t('登录流程已切换，请按当前界面重新操作')
    case 'BIND_FAILED':
      return t('设备绑定失败，请稍后重试')
    case 'BIND_QR_ALREADY_TAKEN':
      return t('该登录二维码正被其他微信确认，请刷新二维码重试')
    case 'BIND_QR_CONSUMED':
      return t('该登录二维码已被使用，请刷新后重新扫码')
    case 'BIND_QR_CREATE_FAILED':
      return t('生成登录码失败，请点击刷新重试')
    case 'BIND_QR_EXPIRED':
      return t('登录二维码已过期，请刷新二维码')
    case 'BIND_QR_INVALID_STATUS':
      return t('登录二维码状态已失效，请刷新后重试')
    case 'BIND_QR_NOT_FOUND':
      return t('登录二维码无效，请刷新后重新扫码')
    case 'BIND_SESSION_EXPIRED':
      return t('扫码登录状态已过期，请重新扫码')
    case 'BROWSER_LOGIN_UNAVAILABLE':
      return t('浏览器快捷登录受当前系统环境限制，请改用邮箱验证码登录')
    case 'BUSY':
      return t('正在处理中，请稍候')
    case 'CLAIM_CODE_CONSUMED':
      return t('该认领码已被使用，请在电脑端重新刷新')
    case 'CLAIM_CODE_EXPIRED':
      return t('认领码已过期或无效，请在电脑端重新刷新')
    case 'CLAIM_CODE_INVALID':
      return t('请输入有效的设备认领码')
    case 'CLAIM_MERGE_INVALID_PARAMS':
      return t('账号合并参数异常，请联系客服处理')
    case 'CLAIM_PENDING':
      return t('手机端已确认授权，正在同步登录中，请稍等片刻')
    case 'CLIENT_OP_ID_REUSED':
      return t('该操作已提交过，请勿重复操作')
    case 'CLIENT_UPGRADE_REQUIRED':
      return t('当前版本过旧，请升级到最新版本后再试')
    case 'CODE_COLLISION':
      return t('系统繁忙，请点击刷新重试')
    case 'CONCURRENT_LOCK_RETRY':
      return t('系统繁忙，请稍后再试')
    case 'CONFIG_ERROR':
      return t('服务配置异常，请稍后重试')
    case 'CONFIG_MISSING':
      return t('服务暂未就绪，请联系客服处理')
    case 'CONFIG_SSOT_BROKEN':
      return t('系统配置异常，请联系客服处理')
    case 'DAILY_RATE_LIMIT_EXCEEDED':
      return t('今日操作次数已达上限，请明日再试')
    case 'DEVICE_ALREADY_CONSUMED':
      return t('当前电脑已参与过新人邀请活动，暂不支持重复兑换')
    case 'DEVICE_GRAPH_OVERLAP_FORBIDDEN':
      return t('当前设备与对方账号存在使用关联，暂不支持此次邀请兑换')
    case 'DEVICE_LOCKED':
      return t('该设备为企业离线锁定设备，不支持自助解绑或替换，请联系管理员处理')
    case 'DEVICE_LOCKED_BY_OTHER':
      return t('当前设备已被其他企业账号锁定，请更换设备或联系管理员协助')
    case 'DEVICE_NOT_BOUND':
      return t('该设备当前未绑定账号')
    case 'DEVICE_NOT_FOUND':
      return t('未找到该设备记录或该设备已解绑')
    case 'DEVICE_ORPHAN':
      return t('目标设备未关联有效账号，请联系客服协助')
    case 'DEVICE_SET_CHANGED':
      return t('该账号的绑定设备列表已发生变化，请刷新后重试')
    case 'DEVICE_UNBOUND':
      return t('当前电脑已解绑，请重新登录')
    case 'DISPOSABLE_EMAIL_REJECTED':
      return t('请使用常用个人或工作邮箱，暂不支持临时邮箱')
    case 'DUPLICATE_PAID_CONFLICT':
      return t('检测到重复支付，系统将自动为您原路退回多余款项')
    case 'EMAIL_ALREADY_BOUND':
      return t('该邮箱已被其他账号使用，请更换邮箱或使用原登录方式')
    case 'EMAIL_MISMATCH':
      return t('当前输入的邮箱与获取验证码的邮箱不一致，请核对后重试')
    case 'EMAIL_OTP_EXPIRED':
      return t('邮箱验证码已过期，请重新获取')
    case 'EMAIL_OTP_INVALID':
      if (isValidParam(params?.remaining)) {
        return t('验证码不正确，还可尝试 {remaining} 次', { remaining: params.remaining })
      }
      return t('验证码不正确，请重新输入')
    case 'EMAIL_OTP_MAX_ATTEMPTS':
      return t('验证码错误次数过多，请重新获取验证码')
    case 'EMAIL_REQUIRED':
      return t('未获取到账号邮箱，请使用邮箱验证码或更换其他登录方式')
    case 'EMAIL_UNAVAILABLE':
      return t('该邮箱当前不可用，请更换其他邮箱或登录方式')
    case 'ENTERPRISE_ANCHOR_REQUIRED':
      return t('企业离线版购买需要绑定目标电脑的标识码，请在软件内获取后重试')
    case 'ENTRY_TOKEN_EXPIRED':
      return t('购买凭据已过期，请返回官网或软件重新获取')
    case 'ENTRY_TOKEN_INVALID':
      return t('购买凭据无效，请返回官网或软件重新打开')
    case 'EVICT_QUOTA_EXCEEDED':
      return t('本月自助换绑次数已用完，请替换闲置超过 90 天的旧电脑或联系客服')
    case 'EVICT_TARGET_INVALID':
      return t('所选旧设备无效或已被解绑，请刷新列表后重试')
    case 'EXCHANGE_FAILED':
      return t('登录授权校验失败，请重试')
    case 'FORBIDDEN':
      return t('当前账号无权执行此操作')
    case 'IDEMPOTENCY_KEY_REUSED':
      return t('该订单已提交过，请勿重复下单')
    case 'IDENTITY_ALREADY_BOUND':
      return t('当前微信号已绑定其他独立账号，为避免数据覆盖，请联系客服处理合并')
    case 'IDENTITY_CONFLICT':
      return t('该登录方式与现有账号存在冲突，请使用原登录方式或联系客服协助')
    case 'IDENTITY_FAILED':
      return t('账号信息同步失败，请稍后重试')
    case 'INSUFFICIENT_FIRECORES':
      return t('萤火余额不足，请补充后再试')
    case 'INTERNAL_ERROR':
      return t('服务暂时不可用，请稍后重试')
    case 'INVALID_ACTION_TYPE':
      return t('当前功能计费类型无效，请升级软件后重试')
    case 'INVALID_ARGUMENT':
      return t('提交的参数无效，请检查后重试')
    case 'INVALID_CLAIMED_STATE':
      return t('扫码确认状态异常，请刷新二维码重试')
    case 'INVALID_CLIENT_OP_ID':
      return t('操作流水号异常，请重试')
    case 'INVALID_EMAIL':
      return t('请输入格式正确的邮箱地址')
    case 'INVALID_IDENT_CODE':
      return t('设备标识码格式不正确，请回软件重新复制')
    case 'INVALID_INVITATION_CODE':
      return t('这个邀请码无效，请核对后再试')
    case 'INVALID_MACHINE_ID':
      return t('当前电脑硬件标识无效，请重启软件后重试')
    case 'INVALID_MILESTONE_RULE':
      return t('里程碑奖励规则配置不合法，请检查后重试')
    case 'INVALID_OPENID':
      return t('未获取到微信身份信息，请重新进入小程序再试')
    case 'INVALID_OPERATION':
      return t('当前管理操作组合不受支持，请检查后重试')
    case 'INVALID_PARAMS':
      return t('提交的信息不完整或格式有误，请检查后重试')
    case 'INVALID_PAYLOAD':
      return t('同步数据格式有误，请更新软件后重试')
    case 'INVALID_PERIOD':
      return t('所选结算周期无效，请重新选择')
    case 'INVALID_POLL_SECRET':
      return t('当前登录二维码已失效，请刷新后重新扫码')
    case 'INVALID_PROFILE':
      return t('提交的个人资料格式有误，请检查后重试')
    case 'INVALID_PROVIDER':
      return t('暂不支持该登录方式，请更换其他方式登录')
    case 'INVALID_PROVIDER_PLAN':
      return t('当前支付渠道不支持该套餐，请更换支付方式')
    case 'INVALID_QUANTITY':
      return t('购买数量不正确，请重新选择')
    case 'INVALID_SCHEMA':
      return t('服务区域信息异常，请重新登录后重试')
    case 'INVALID_SETTLEMENT_STATUS':
      return t('当前结算单状态不支持打款确认，请先审核通过')
    case 'INVALID_SLOT_LIMIT':
      return t('设备上限设置超出允许范围，请重新输入')
    case 'INVALID_SORT':
      return t('排序参数无效，请刷新页面重试')
    case 'INVALID_STATUS':
      return t('账号状态参数无效，请检查后重试')
    case 'INVALID_STATUS_TRANSITION':
      return t('当前账号状态不支持切换为目标状态')
    case 'INVALID_TAG_CONTRACT':
      return t('同步标签数据格式异常，请稍后重试')
    case 'INVITATION_CAP_REACHED':
      return t('该好友的邀请名额已用完')
    case 'INVITEE_INACTIVE':
      return t('当前账号状态异常，暂不支持此次兑换')
    case 'INVITER_INACTIVE':
      return t('邀请人账号状态异常，暂不支持此次兑换')
    case 'IOS_VIRTUAL_PAY_DISABLED':
      return t('根据相关平台规范，苹果手机用户请通过官方网站完成购买')
    case 'KOL_CAMPAIGN_CODE_CONFLICT':
      return t('活动码与已有活动码或邀请码冲突，请换一个试试')
    case 'KOL_MILESTONE_RULE_IMMUTABLE':
      return t('活动已上线，已有解锁规则和所属博主不能修改，只能新增规则')
    case 'L3_LOCK_NOT_HELD':
      return t('系统内部校验未通过，请稍后重试')
    case 'LATE_PAID_CONFLICT':
      return t('该订单支付状态存在冲突，系统将自动原路退款')
    case 'LIST_DEVICES_FAILED':
      return t('获取设备列表失败，请稍后重试')
    case 'LOGIN_SESSION_EXPIRED':
      return t('登录已失效，请重新发起登录')
    case 'LOGIN_TIMEOUT':
      return t('登录等待超时，请重新发起登录')
    case 'MACHINE_ID_MISSING':
      return t('未检测到当前电脑的硬件标识，请重启软件后重试')
    case 'MACHINE_NOT_OWNED':
      return t('指定设备不属于该目标账号')
    case 'METHOD_NOT_ALLOWED':
      return t('当前请求方式不支持，请刷新后重试')
    case 'MISSING_PROVIDER_SUB_ID':
      return t('订阅信息不完整，请联系客服核查')
    case 'MISSING_SESSION_TOKEN':
      return t('未获取到有效登录信息，请刷新后重试')
    case 'MUTUAL_INVITATION_FORBIDDEN':
      return t('你和该好友已经互相邀请过，不能重复兑换')
    case 'NEED_EVICT':
      return t('当前账号下的登录设备已达上限，请选择一台旧设备替换')
    case 'NEED_SEAT':
      return t('当前账号下的登录设备已达上限，请先移除一台不常用的旧设备')
    case 'NETWORK_ERROR':
      return t('网络连接失败，请检查网络设置后再试')
    case 'NO_CHANGES':
      return t('未检测到任何需要保存的变更')
    case 'NO_PENDING_COMMISSION':
      return t('当前没有待结算的佣金记录')
    case 'NO_SESSION_TOKEN':
      return t('尚未登录，请先登录账号')
    case 'NOT_AGENT':
      return t('当前账号尚未开通代理权限，请联系管理员开通后再登录')
    case 'NOT_FOUND_OR_UNAUTHORIZED':
      return t('记录不存在或当前账号无权访问')
    case 'OAUTH_FAILED':
      return t('第三方登录失败，请重试或更换登录方式')
    case 'OAUTH_INIT_FAILED':
      return t('发起浏览器登录失败，请稍后重试或改用邮箱登录')
    case 'ORDER_ALREADY_PAID':
      return t('该订单已完成支付，请刷新查看权益状态')
    case 'ORDER_CLOSED':
      return t('该订单已关闭或已退款，如需购买请重新下单')
    case 'ORDER_NOT_FOUND':
      return t('未找到该订单或无权查看')
    case 'ORDER_PENDING_CLAIM':
      return t('订单已到账，请在电脑端登录或认领设备以激活权益')
    case 'OTP_COOLDOWN':
      if (isValidParam(params?.cooldown_seconds)) {
        return t('验证码发送过于频繁，请等待 {cooldown_seconds} 秒后再试', { cooldown_seconds: params.cooldown_seconds })
      }
      return t('验证码发送过于频繁，请稍后再试')
    case 'OTP_SERVICE_UNAVAILABLE':
      return t('验证码发送服务暂时繁忙，请稍后再试或更换其他登录方式')
    case 'PRICING_CODE_EXPIRED':
      return t('口令已过期，请在电脑端重新获取')
    case 'PRICING_CODE_INVALID':
      return t('口令无效或不存在，请在电脑端重新获取')
    case 'PRODUCT_NOT_FOUND':
      return t('所选商品已下架或不存在，请刷新页面后重新选择')
    case 'PROMO_CODE_ALREADY_REDEEMED':
      return t('这个兑换码已经被使用过了')
    case 'PROMO_CODE_CAMPAIGN_LIMIT_REACHED':
      return t('同一活动的福利码每个账号限领 1 张')
    case 'PROMO_CODE_EXPIRED_OR_REVOKED':
      return t('这个兑换码已过期或已作废')
    case 'PROMO_CODE_GEN_RETRY_EXHAUSTED':
      return t('兑换码生成碰撞重试次数已耗尽，请更换前缀后重试')
    case 'PROMO_CODE_NOT_APPLICABLE':
      return t('你已经是终身会员，这张码先帮你留着，可以送给朋友')
    case 'PROMO_CODE_NOT_FOUND':
      return t('这个兑换码不存在，请核对后重新输入')
    case 'RATE_LIMIT_EXCEEDED':
      return t('操作过于频繁，请 1 分钟后再试')
    case 'RATE_LIMITED':
      return t('操作过于频繁，请稍后再试')
    case 'REFUND_PENDING_CONFLICT':
      return t('该订单正在退款处理中，无法重复激活权益')
    case 'SEAT_FAILED':
      return t('当前电脑登录席位激活失败，请点击重试或刷新二维码')
    case 'SELF_INVITATION_FORBIDDEN':
      return t('不能使用自己的邀请码哦')
    case 'SEND_MAIL_FAILED':
      return t('验证码邮件发送失败，请稍后重试')
    case 'SEND_OTP_FAILED':
      return t('验证码发送失败，请稍后重试')
    case 'SESSION_EXPIRED':
      return t('登录状态已过期，请重新登录')
    case 'SESSION_INVALID':
      return t('登录状态已失效，请重新登录')
    case 'SESSION_NOT_FOUND':
      return t('登录会话不存在，请重新登录')
    case 'SESSION_PICKUP_EXPIRED':
      return t('登录确认已超时，请刷新二维码重新扫码')
    case 'SETTLEMENT_NOT_FOUND':
      return t('未找到对应的结算单记录')
    case 'SLOT_LIMIT_REACHED':
      return t('当前账号下的登录设备已达上限，请先移除一台不常用的旧设备')
    case 'TARGET_SLOTS_FULL':
      return t('目标账号的设备席位已满，无法继续换绑')
    case 'TARGET_USER_NOT_FOUND':
      return t('目标账号不存在或当前不可用')
    case 'UNAUTHORIZED':
      return t('登录状态已失效，请重新登录')
    case 'UNAUTHORIZED_INVALID_CREDENTIALS':
      return t('登录凭据无效，请重新登录后再试')
    case 'UNAUTHORIZED_MISSING_CREDENTIALS':
      return t('缺少登录凭据，请重新登录后再试')
    case 'UNBIND_FAILED':
      return t('设备解绑失败，请稍后重试')
    case 'UNKNOWN_ACTION':
      return t('暂不支持此操作，请升级到最新版本后重试')
    case 'UNKNOWN_ERROR':
      return t('操作暂时无法完成，请稍后重试')
    case 'UNSUPPORTED_ACTION_TYPE':
      return t('当前功能暂未开放计费，请升级软件后重试')
    case 'UPSTREAM_ERROR':
      return t('服务暂时不可用，请稍后重试')
    case 'USER_ALREADY_ACTIVE':
      return t('该账号已完成认领或状态已变更，请刷新查看')
    case 'USER_DELETED':
      return t('该账号已注销，无法继续操作')
    case 'USER_INACTIVE':
      return t('当前账号状态异常，无法继续操作')
    case 'USER_INVALID':
      return t('当前账号状态异常，无法继续操作')
    case 'USER_LOCKED':
      return t('当前账号已被锁定，请联系客服协助')
    case 'USER_MERGE_CHAIN_INVALID':
      return t('当前账号关联状态异常，请联系客服协助处理')
    case 'USER_NOT_FOUND':
      return t('未找到对应的账号信息')
    case 'USER_STATUS_NOT_CLAIMABLE':
      return t('当前账号状态不支持认领合并，请联系客服处理')
    case 'USER_SUSPENDED':
      return t('该账号已被停用，如有疑问请联系客服协助')
    case 'VERIFY_OTP_FAILED':
      return t('验证码校验失败，请重试')
    case 'WALLET_DELTA_IDEMPOTENCY_CONFLICT':
      return t('检测到重复账务请求，请刷新余额后重试')
    case 'WALLET_DELTA_INVALID_ARGS':
      return t('账务变动参数异常，请稍后重试')
    case 'WALLET_NOT_FOUND':
      return t('未找到账号资产信息，请重新登录后重试')
    case 'WECHAT_LOGIN_FAILED':
      return t('微信登录失败，请重新进入小程序再试')
    case 'WX_QRCODE_UNAVAILABLE':
      return t('登录二维码暂时无法生成，请点击刷新重试')
    case 'WXPAY_MONTHLY_QUOTA_EXCEEDED':
      return t('本月微信支付额度已达上限，下月 1 日恢复')
    default:
      return t('操作暂时无法完成，请稍后重试')
  }
}
