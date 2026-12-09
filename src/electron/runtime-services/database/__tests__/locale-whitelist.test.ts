// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { SUPPORTED_LANGUAGES_KEY } from '@firefly/shared'

const { warnMock } = vi.hoisted(() => ({
  warnMock: vi.fn()
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: warnMock
    }
  }
})

async function loadLocaleWhitelist() {
  return import('../database-service/locale-whitelist')
}

describe('locale-whitelist: normalizeSupportedLocale (AC-7)', () => {
  beforeEach(() => {
    vi.resetModules()
    warnMock.mockClear()
  })

  describe('Step 1: 10 种受控语言精确白名单快路径', () => {
    it('全部 SUPPORTED_LANGUAGES_KEY 精确值原样返回且零告警', async () => {
      const { normalizeSupportedLocale } = await loadLocaleWhitelist()

      expect(SUPPORTED_LANGUAGES_KEY).toHaveLength(10)
      for (const code of SUPPORTED_LANGUAGES_KEY) {
        expect(normalizeSupportedLocale(code)).toBe(code)
      }
      expect(warnMock).not.toHaveBeenCalled()
    })
  })

  describe('Step 2: 大小写、下划线与首尾空白规范精确匹配', () => {
    it.each([
      ['pt_pt', 'pt-PT'],
      ['zh_CN', 'zh-CN'],
      ['en-us', 'en-US'],
      ['JA_jp', 'ja-JP'],
      ['ko_kr', 'ko-KR'],
      ['  fr_FR  ', 'fr-FR'],
      ['DE_de', 'de-DE'],
      ['es_ES', 'es-ES'],
      ['RU-ru', 'ru-RU'],
      ['ar_eg', 'ar-EG']
    ])('输入 %j 归一化为 %j 且零告警', async (input, expected) => {
      const { normalizeSupportedLocale } = await loadLocaleWhitelist()

      expect(normalizeSupportedLocale(input)).toBe(expected)
      expect(warnMock).not.toHaveBeenCalled()
    })
  })

  describe('Step 3: 主语言子标签折叠与白名单校验（Spec §3.5 真值表）', () => {
    it.each([
      // 中文裸码与繁简三段式变体
      ['zh', 'zh-CN'],
      ['zh-Hans', 'zh-CN'],
      ['zh-Hans-CN', 'zh-CN'],
      ['zh-TW', 'zh-CN'],
      ['zh-Hant-TW', 'zh-CN'],
      ['zh_Hans_CN', 'zh-CN'],
      // 其余 9 语种裸码与地区变体
      ['en', 'en-US'],
      ['en-GB', 'en-US'],
      ['ja', 'ja-JP'],
      ['ko', 'ko-KR'],
      ['fr', 'fr-FR'],
      ['fr-CA', 'fr-FR'],
      ['de', 'de-DE'],
      ['de-AT', 'de-DE'],
      ['es-AR', 'es-ES'],
      ['ru', 'ru-RU'],
      ['pt-BR', 'pt-PT'],
      ['ar', 'ar-EG'],
      ['ar-SA', 'ar-EG']
    ])('输入 %j 折叠为受控白名单值 %j 且零告警', async (input, expected) => {
      const { normalizeSupportedLocale } = await loadLocaleWhitelist()

      expect(normalizeSupportedLocale(input)).toBe(expected)
      expect(warnMock).not.toHaveBeenCalled()
    })

    it('未在白名单中的主语言与畸形子标签不会越界命中', async () => {
      const { normalizeSupportedLocale, TAG_ALIASES_FALLBACK_LOCALE } = await loadLocaleWhitelist()

      const malformedOrUnsupported = ['xx-CN', 'zz-Hans-CN', 'zh-', 'zh_ ', 'zh--CN', 'zh-\x00bad']
      for (const input of malformedOrUnsupported) {
        expect(normalizeSupportedLocale(input)).toBe(TAG_ALIASES_FALLBACK_LOCALE)
      }
      expect(warnMock).toHaveBeenCalledTimes(malformedOrUnsupported.length)
    })
  })

  describe('原型链污染防护与非字符串/空串/纯空白脏输入守卫', () => {
    it.each(['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty'])(
      '原型键 %j 安全回退 en-US 且不抛异常',
      async protoKey => {
        const { normalizeSupportedLocale, TAG_ALIASES_FALLBACK_LOCALE } =
          await loadLocaleWhitelist()

        expect(() => normalizeSupportedLocale(protoKey)).not.toThrow()
        expect(normalizeSupportedLocale(protoKey)).toBe(TAG_ALIASES_FALLBACK_LOCALE)
        expect(warnMock).toHaveBeenCalledTimes(1)
      }
    )

    it('空串、纯空白与非字符串脏输入（含 Object.create(null) / Symbol / 已撤销 Proxy）均安全回退 en-US', async () => {
      const { normalizeSupportedLocale, TAG_ALIASES_FALLBACK_LOCALE } = await loadLocaleWhitelist()
      const { proxy: revokedProxy, revoke } = Proxy.revocable({}, {})
      revoke()

      const dirtyInputs: unknown[] = [
        '',
        '   ',
        '\t\r\n',
        null,
        undefined,
        123,
        true,
        {},
        ['zh-CN'],
        Object.create(null),
        Symbol('zh-CN'),
        revokedProxy
      ]

      for (const input of dirtyInputs) {
        expect(() => normalizeSupportedLocale(input)).not.toThrow()
        expect(normalizeSupportedLocale(input)).toBe(TAG_ALIASES_FALLBACK_LOCALE)
      }
      expect(warnMock).toHaveBeenCalled()
    })

    it('非法文本 xx-YY 与 invalid 回退 en-US 并记录告警', async () => {
      const { normalizeSupportedLocale, TAG_ALIASES_FALLBACK_LOCALE } = await loadLocaleWhitelist()

      expect(normalizeSupportedLocale('xx-YY')).toBe(TAG_ALIASES_FALLBACK_LOCALE)
      expect(normalizeSupportedLocale('invalid')).toBe(TAG_ALIASES_FALLBACK_LOCALE)
      expect(warnMock).toHaveBeenCalledTimes(2)
    })
  })

  describe('Step 4: 有界去重告警（上限 32）、控制字符清洗与码点安全截断', () => {
    it('重复非法 locale 仅告警 1 次', async () => {
      const { normalizeSupportedLocale, TAG_ALIASES_FALLBACK_LOCALE } = await loadLocaleWhitelist()

      for (let i = 0; i < 5; i++) {
        expect(normalizeSupportedLocale('xx-YY')).toBe(TAG_ALIASES_FALLBACK_LOCALE)
      }
      expect(warnMock).toHaveBeenCalledTimes(1)
    })

    it('超过 32 种不同未知输入时去重 Set 严格封顶 32 且不清空重置', async () => {
      const { normalizeSupportedLocale, TAG_ALIASES_FALLBACK_LOCALE } = await loadLocaleWhitelist()

      for (let i = 0; i < 40; i++) {
        expect(normalizeSupportedLocale(`unknown-${i}`)).toBe(TAG_ALIASES_FALLBACK_LOCALE)
      }
      expect(warnMock).toHaveBeenCalledTimes(32)

      // 再次传入早期与新增未知值，均保持静默抑制
      expect(normalizeSupportedLocale('unknown-0')).toBe(TAG_ALIASES_FALLBACK_LOCALE)
      expect(normalizeSupportedLocale('unknown-999')).toBe(TAG_ALIASES_FALLBACK_LOCALE)
      expect(warnMock).toHaveBeenCalledTimes(32)
    })

    it('告警日志剥离 ASCII 控制字符 [\\x00-\\x1f\\x7f]', async () => {
      const { normalizeSupportedLocale } = await loadLocaleWhitelist()

      normalizeSupportedLocale('bad\x00\x07\n\r\t\x1f\x7flocale')
      expect(warnMock).toHaveBeenCalledTimes(1)

      const loggedMessage = String(warnMock.mock.calls[0]?.[1] ?? '')
      expect(loggedMessage).toContain('"badlocale"')
      // eslint-disable-next-line no-control-regex
      expect(loggedMessage).not.toMatch(/[\x00-\x1f\x7f]/)
    })

    it('超长含 emoji / 代理对输入按 Unicode 码点安全截断至 32，无孤立代理码元', async () => {
      const { normalizeSupportedLocale } = await loadLocaleWhitelist()

      // 31 个 ASCII + 2 个 emoji（每个 emoji 占 2 个 UTF-16 码元；若按 string.slice(0, 32) 会劈断第一个 emoji）
      const boundaryInput = `${'a'.repeat(31)}🔥🚀`
      normalizeSupportedLocale(boundaryInput)

      // 纯 40 个 emoji
      const allEmojiInput = '🔥'.repeat(40)
      normalizeSupportedLocale(allEmojiInput)

      expect(warnMock).toHaveBeenCalledTimes(2)

      const firstMsg = String(warnMock.mock.calls[0]?.[1] ?? '')
      const firstMatch = firstMsg.match(/"([^"]*)"/)
      expect(firstMatch).not.toBeNull()
      const firstLogged = firstMatch![1]
      expect(firstLogged).toBe(`${'a'.repeat(31)}🔥`)
      expect(Array.from(firstLogged)).toHaveLength(32)
      // 校验无孤立高/低代理码元（兼容 ES2020+，不依赖 ES2024 isWellFormed）
      expect(() => encodeURIComponent(firstLogged)).not.toThrow()
      expect(firstLogged).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
      )

      const secondMsg = String(warnMock.mock.calls[1]?.[1] ?? '')
      const secondMatch = secondMsg.match(/"([^"]*)"/)
      expect(secondMatch).not.toBeNull()
      const secondLogged = secondMatch![1]
      expect(secondLogged).toBe('🔥'.repeat(32))
      expect(Array.from(secondLogged)).toHaveLength(32)
      expect(() => encodeURIComponent(secondLogged)).not.toThrow()
      expect(secondLogged).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
      )
    })
  })
})
