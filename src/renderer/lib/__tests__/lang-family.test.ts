// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { applyLangFamilyAttribute, isRtlLanguage } from '../lang-family'

describe('lang-family RTL 与语系分组属性', () => {
  beforeEach(() => {
    document.documentElement.removeAttribute('dir')
    delete document.documentElement.dataset.langFamily
  })

  it('准确识别阿拉伯语（ar-EG / ar-SA / ar）为 RTL，其余 9 种语言为 LTR', () => {
    expect(isRtlLanguage('ar-EG')).toBe(true)
    expect(isRtlLanguage('ar-SA')).toBe(true)
    expect(isRtlLanguage('ar')).toBe(true)
    expect(isRtlLanguage('AR_eg')).toBe(true)

    for (const ltr of [
      'zh-CN',
      'en-US',
      'ja-JP',
      'ko-KR',
      'fr-FR',
      'de-DE',
      'es-ES',
      'ru-RU',
      'pt-PT',
      ''
    ]) {
      expect(isRtlLanguage(ltr)).toBe(false)
    }
  })

  it('切换到阿拉伯语时同步设置 dir=rtl 与 data-lang-family=rtl，切回 LTR 时完整还原', () => {
    applyLangFamilyAttribute('ar-EG')
    expect(document.documentElement.dir).toBe('rtl')
    expect(document.documentElement.dataset.langFamily).toBe('rtl')

    applyLangFamilyAttribute('zh-CN')
    expect(document.documentElement.dir).toBe('ltr')
    expect(document.documentElement.dataset.langFamily).toBeUndefined()

    applyLangFamilyAttribute('ru-RU')
    expect(document.documentElement.dir).toBe('ltr')
    expect(document.documentElement.dataset.langFamily).toBe('latin-expand-cyrillic')

    applyLangFamilyAttribute('de-DE')
    expect(document.documentElement.dir).toBe('ltr')
    expect(document.documentElement.dataset.langFamily).toBe('latin-expand')
  })
})
