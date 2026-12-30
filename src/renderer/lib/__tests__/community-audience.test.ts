import { describe, it, expect } from 'vitest'
import {
  isChineseLanguage,
  shouldRequireAlightOaPasscode,
  shouldUseIntlCommunity,
  shouldUseCnCommunity
} from '../community-audience'
import { isValidOaPasscode, OA_FOLLOW_PASSCODE } from '../../components/tier/WechatOaPasscodePanel'
import { resolveFullEditionWebsiteUrl } from '@/shared/full-edition-url'

describe('community-audience 统一口径判定', () => {
  it('isChineseLanguage 正确识别各类中文语言代码', () => {
    expect(isChineseLanguage('zh-CN')).toBe(true)
    expect(isChineseLanguage('zh-TW')).toBe(true)
    expect(isChineseLanguage('zh')).toBe(true)
    expect(isChineseLanguage('ZH_hk')).toBe(true)
    expect(isChineseLanguage('en-US')).toBe(false)
    expect(isChineseLanguage('ja-JP')).toBe(false)
    expect(isChineseLanguage('')).toBe(false)
    expect(isChineseLanguage(undefined)).toBe(false)
  })

  it('shouldRequireAlightOaPasscode 仅在 Alight + 中国大陆时区 + 中文语言时为 true', () => {
    expect(
      shouldRequireAlightOaPasscode({
        hasCloudAccount: false,
        region: 'cn',
        language: 'zh-CN'
      })
    ).toBe(true)

    expect(
      shouldRequireAlightOaPasscode({
        hasCloudAccount: false,
        region: 'cn',
        language: 'zh-TW'
      })
    ).toBe(true)

    // 完整版（有云账号）不走 Alight 独立向导步
    expect(
      shouldRequireAlightOaPasscode({
        hasCloudAccount: true,
        region: 'cn',
        language: 'zh-CN'
      })
    ).toBe(false)

    // 中国大陆但选择英文：不强制公众号口令
    expect(
      shouldRequireAlightOaPasscode({
        hasCloudAccount: false,
        region: 'cn',
        language: 'en-US'
      })
    ).toBe(false)

    // 国际区（即使选中文）：不强制公众号口令
    expect(
      shouldRequireAlightOaPasscode({
        hasCloudAccount: false,
        region: 'intl',
        language: 'zh-CN'
      })
    ).toBe(false)

    expect(
      shouldRequireAlightOaPasscode({
        hasCloudAccount: false,
        region: 'intl',
        language: 'en-US'
      })
    ).toBe(false)
  })

  it('shouldUseIntlCommunity 与 shouldUseCnCommunity 严格互补，仅「非中国大陆 + 非中文」走国际社群', () => {
    const cases: Array<{ region: 'cn' | 'intl'; language: string; expectIntl: boolean }> = [
      { region: 'cn', language: 'zh-CN', expectIntl: false },
      { region: 'cn', language: 'en-US', expectIntl: false },
      { region: 'intl', language: 'zh-CN', expectIntl: false },
      { region: 'intl', language: 'zh-TW', expectIntl: false },
      { region: 'intl', language: 'en-US', expectIntl: true },
      { region: 'intl', language: 'ja-JP', expectIntl: true }
    ]

    for (const c of cases) {
      expect(shouldUseIntlCommunity({ region: c.region, language: c.language })).toBe(c.expectIntl)
      expect(shouldUseCnCommunity({ region: c.region, language: c.language })).toBe(!c.expectIntl)
    }
  })

  it('isValidOaPasscode 校验统一口令 7394（兼容首尾空白）', () => {
    expect(OA_FOLLOW_PASSCODE).toBe('7394')
    expect(isValidOaPasscode('7394')).toBe(true)
    expect(isValidOaPasscode(' 7394 ')).toBe(true)
    expect(isValidOaPasscode('1234')).toBe(false)
    expect(isValidOaPasscode('')).toBe(false)
  })

  it('resolveFullEditionWebsiteUrl 在显式传入 region 时优先于 timeZone', () => {
    expect(
      resolveFullEditionWebsiteUrl({
        region: 'intl',
        timeZone: 'Asia/Shanghai'
      })
    ).toBe('https://www.aifolder.net/')

    expect(
      resolveFullEditionWebsiteUrl({
        region: 'cn',
        timeZone: 'America/New_York'
      })
    ).toBe('https://aifolder.iocn.cn/')

    // 未传 region 时沿用 timeZone 兜底
    expect(
      resolveFullEditionWebsiteUrl({
        timeZone: 'Asia/Shanghai'
      })
    ).toBe('https://aifolder.iocn.cn/')
  })
})
