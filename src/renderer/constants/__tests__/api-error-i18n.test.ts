import { describe, it, expect } from 'vitest'
import { translateApiError } from '../api-error-i18n'

function makeTranslator(dict: Record<string, string> = {}) {
  return ((template: string, params?: Record<string, string | number>) => {
    const resolved = dict[template] ?? template
    if (!params) return resolved
    return resolved.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key: string) =>
      params[key] !== undefined ? String(params[key]) : `{${key}}`
    )
  }) as any
}

describe('translateApiError (api-error-i18n)', () => {
  const zhT = makeTranslator()

  it('支持带参错误码插值渲染（EMAIL_OTP_INVALID / MONTHLY_UNBIND_LIMIT_REACHED / OTP_COOLDOWN / AGENT_COMMISSION_BELOW_MIN）', () => {
    expect(translateApiError('EMAIL_OTP_INVALID', { remaining: 3 }, zhT)).toBe(
      '验证码不正确，还可尝试 3 次'
    )
    expect(translateApiError('MONTHLY_UNBIND_LIMIT_REACHED', { limit: 5 }, zhT)).toBe(
      '本月设备自助解绑次数已达上限（5 次）'
    )
    expect(translateApiError('OTP_COOLDOWN', { cooldown_seconds: 42 }, zhT)).toBe(
      '验证码发送过于频繁，请等待 42 秒后再试'
    )
    expect(translateApiError('AGENT_COMMISSION_BELOW_MIN', { min_amount: 100 }, zhT)).toBe(
      '待结算佣金满 100 元才可申请提现'
    )
  })

  it('缺失插值参数时安全降级为无占位符大白话，杜绝裸露 {var}', () => {
    const otpFallback = translateApiError('EMAIL_OTP_INVALID', undefined, zhT)
    expect(otpFallback).toBe('验证码不正确，请重新输入')
    expect(otpFallback).not.toContain('{remaining}')

    const unbindFallback = translateApiError('MONTHLY_UNBIND_LIMIT_REACHED', {}, zhT)
    expect(unbindFallback).toBe('本月设备自助解绑次数已达上限，请下月再试或联系客服')
    expect(unbindFallback).not.toContain('{limit}')

    const cooldownFallback = translateApiError('OTP_COOLDOWN', null, zhT)
    expect(cooldownFallback).toBe('验证码发送过于频繁，请稍后再试')
    expect(cooldownFallback).not.toContain('{cooldown_seconds}')
  })

  it('UNKNOWN_ERROR 返回纯大白话且不裸露 UNKNOWN_ERROR 字样', () => {
    const msg = translateApiError('UNKNOWN_ERROR', undefined, zhT)
    expect(msg).toBe('操作暂时无法完成，请稍后重试')
    expect(msg).not.toContain('UNKNOWN_ERROR')
  })

  it('空码/空白码兜底返回网络提示', () => {
    expect(translateApiError(undefined, undefined, zhT)).toBe('网络开小差了，请稍后重试')
    expect(translateApiError(null, undefined, zhT)).toBe('网络开小差了，请稍后重试')
    expect(translateApiError('   ', undefined, zhT)).toBe('网络开小差了，请稍后重试')
  })

  it('未收录的新错误码落入 default 兜底返回纯大白话，绝不向界面裸露工程错误码', () => {
    const msg = translateApiError('future_brand_new_code', undefined, zhT)
    expect(msg).toBe('操作暂时无法完成，请稍后重试')
    expect(msg).not.toContain('FUTURE_BRAND_NEW_CODE')
  })

  it('切换 translate 函数后实时刷新为目标语种（静态 switch 每次求值）', () => {
    const enT = makeTranslator({
      '登录二维码已过期，请刷新二维码': 'Login QR code expired, please refresh',
      '验证码不正确，还可尝试 {remaining} 次':
        'Incorrect verification code, {remaining} attempts left'
    })

    expect(translateApiError('BIND_QR_EXPIRED', undefined, zhT)).toBe(
      '登录二维码已过期，请刷新二维码'
    )
    expect(translateApiError('BIND_QR_EXPIRED', undefined, enT)).toBe(
      'Login QR code expired, please refresh'
    )

    expect(translateApiError('email_otp_invalid', { remaining: 2 }, zhT)).toBe(
      '验证码不正确，还可尝试 2 次'
    )
    expect(translateApiError('email_otp_invalid', { remaining: 2 }, enT)).toBe(
      'Incorrect verification code, 2 attempts left'
    )
  })
})
