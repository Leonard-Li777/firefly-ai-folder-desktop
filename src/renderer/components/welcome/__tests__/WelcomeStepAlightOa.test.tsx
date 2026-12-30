// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { WelcomeStepAlightOa } from '../WelcomeStepAlightOa'
import { WechatQRDialog } from '../../tier/WechatQRDialog'

const mockEditionState = vi.hoisted(() => ({
  isSearchFree: false
}))

vi.mock('@shared/edition/index', async importOriginal => {
  const actual = await importOriginal<typeof import('@shared/edition/index')>()
  return {
    ...actual,
    getEditionPolicy: () => ({
      ...actual.getEditionPolicy(),
      isSearchFree: mockEditionState.isSearchFree
    })
  }
})

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string, vars?: Record<string, unknown>) => {
      if (!vars) return str
      let res = str
      for (const [k, v] of Object.entries(vars)) {
        res = res.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v))
      }
      return res
    }
  })
}))

vi.mock('@app/languages', () => ({
  default: {},
  i18nScope: {},
  t: (str: string) => str
}))

vi.mock('../../common/Toast', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn()
  }
}))

describe('WelcomeStepAlightOa 公众号口令验证步骤', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('空口令时禁用继续按钮；错误口令拦截提示且不放行；正确口令 7394 触发 onVerified；支持返回上一步', () => {
    const onBack = vi.fn()
    const onVerified = vi.fn()

    render(<WelcomeStepAlightOa onBack={onBack} onVerified={onVerified} />)

    expect(screen.getByTestId('panel-wechat-oa')).toBeInTheDocument()
    const input = screen.getByTestId('oa-passcode-input') as HTMLInputElement
    const submitBtn = screen.getByTestId('welcome-alight-oa-submit-btn') as HTMLButtonElement
    const backBtn = screen.getByRole('button', { name: '上一步' })

    // 空输入禁用提交
    expect(submitBtn.disabled).toBe(true)

    // 输入错误口令
    fireEvent.change(input, { target: { value: '0000' } })
    expect(submitBtn.disabled).toBe(false)
    fireEvent.click(submitBtn)
    expect(onVerified).not.toHaveBeenCalled()
    expect(screen.getByText(/口令不正确/)).toBeInTheDocument()

    // 返回上一步
    fireEvent.click(backBtn)
    expect(onBack).toHaveBeenCalledTimes(1)

    // 输入正确口令 7394
    fireEvent.change(input, { target: { value: '7394' } })
    expect(screen.queryByText(/口令不正确/)).not.toBeInTheDocument()
    fireEvent.click(submitBtn)
    expect(onVerified).toHaveBeenCalledTimes(1)
  })
})

describe('WechatQRDialog 版本化留言文案', () => {
  it('Alight 下提示留言「萤核千寻」，完整版提示留言「萤核」', () => {
    mockEditionState.isSearchFree = true
    const { unmount } = render(<WechatQRDialog open={true} onOpenChange={vi.fn()} />)
    expect(screen.getByText('加微信并留言：萤核千寻，拉你进微信群交流')).toBeInTheDocument()
    unmount()

    mockEditionState.isSearchFree = false
    render(<WechatQRDialog open={true} onOpenChange={vi.fn()} />)
    expect(screen.getByText('加微信并留言：萤核，拉你进微信群交流')).toBeInTheDocument()
  })
})
