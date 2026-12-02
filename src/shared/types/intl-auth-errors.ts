// @doc-anchor: docs/specs/intl-zero-cost-oauth-and-resend-auth-spec.md#36-桌面端-electron-接口与模块契约

/**
 * 国际版认证 / 邮箱预检 / Email OTP / 设备绑定与换绑共享错误码联合类型
 * 供主进程与渲染进程共享，确保错误码分支与兜底文案同源一致
 */
export type IntlAuthErrorCode =
  // 通用与状态机错误
  | 'INTERNAL_ERROR'
  | 'NETWORK_ERROR'
  | 'BUSY'
  | 'MACHINE_ID_MISSING'
  | 'INVALID_PROVIDER'
  | 'LOGIN_TIMEOUT'
  | 'LOGIN_SESSION_EXPIRED'
  | 'SESSION_EXPIRED'
  | 'UNAUTHORIZED'
  // OAuth 授权与换票错误
  | 'ACCESS_DENIED'
  | 'access_denied'
  | 'OAUTH_INIT_FAILED'
  | 'EXCHANGE_FAILED'
  | 'OAUTH_FAILED'
  // 邮箱预检与 Email OTP 错误
  | 'INVALID_EMAIL'
  | 'EMAIL_REQUIRED'
  | 'EMAIL_UNAVAILABLE'
  | 'EMAIL_ALREADY_BOUND'
  | 'EMAIL_MISMATCH'
  | 'DISPOSABLE_EMAIL_REJECTED'
  | 'OTP_COOLDOWN'
  | 'RATE_LIMITED'
  | 'OTP_SERVICE_UNAVAILABLE'
  | 'SEND_OTP_FAILED'
  | 'INVALID_OTP'
  | 'VERIFY_OTP_FAILED'
  // 账号状态与身份冲突错误
  | 'IDENTITY_CONFLICT'
  | 'USER_DELETED'
  | 'USER_SUSPENDED'
  | 'USER_INVALID'
  // 设备绑定、入座与换绑错误
  | 'BIND_FAILED'
  | 'SLOT_LIMIT_REACHED'
  | 'DEVICE_UNBOUND'
  | 'DEVICE_LOCKED'
  | 'DEVICE_LOCKED_BY_OTHER'
  | 'DEVICE_LOCKED_BY_ENTERPRISE'
  | 'EVICT_TARGET_INVALID'
  | 'EVICT_TARGET_ALREADY_UNBOUND'
  | 'EVICT_QUOTA_EXCEEDED'
  | 'CONCURRENT_LOCK_RETRY'
