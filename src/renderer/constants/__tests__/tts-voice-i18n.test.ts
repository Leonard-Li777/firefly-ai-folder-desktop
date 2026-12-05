import { describe, it, expect, vi } from 'vitest'
import { PRESET_VOICES } from '../tts-voices'
import { getLocalizedVoiceDisplayName, getLocalizedVoiceDesc } from '../tts-voice-i18n'

describe('tts-voice-i18n 预置音色多语言展示适配测试', () => {
  it('覆盖全部 51 个预置音色的 displayName 与 desc，均经由 translate 函数本地化', () => {
    expect(PRESET_VOICES.length).toBeGreaterThanOrEqual(51)

    for (const voice of PRESET_VOICES) {
      const mockT = vi.fn((key: string) => `[en]${key}`)

      const localizedName = getLocalizedVoiceDisplayName(voice, mockT)
      expect(mockT).toHaveBeenCalledWith(voice.displayName)
      expect(localizedName).toBe(`[en]${voice.displayName}`)

      const localizedDesc = getLocalizedVoiceDesc(voice, mockT)
      expect(mockT).toHaveBeenCalledWith(voice.desc)
      expect(localizedDesc).toBe(`[en]${voice.desc}`)
    }
  })

  it('兼容 M5-TTS 原生 voice_m5_* ID（通过策展 displayName/desc 命中翻译）', () => {
    const m5Voice = {
      id: 'voice_m5_azure_云希',
      displayName: '云希',
      desc: 'Azure 旗舰质感·清亮播音男声',
      isCustom: false
    }
    const enMap: Record<string, string> = {
      云希: 'Yunxi',
      'Azure 旗舰质感·清亮播音男声': 'Azure Flagship · Clear Male Broadcaster'
    }
    const mockT = (key: string) => enMap[key] ?? key

    expect(getLocalizedVoiceDisplayName(m5Voice, mockT)).toBe('Yunxi')
    expect(getLocalizedVoiceDesc(m5Voice, mockT)).toBe('Azure Flagship · Clear Male Broadcaster')
  })

  it('用户自定义克隆音色（isCustom=true）原样透传，不触发静态字典翻译', () => {
    const customVoice = {
      id: 'custom_123',
      displayName: '云希',
      desc: 'Azure 旗舰质感·清亮播音男声',
      isCustom: true
    }
    const mockT = vi.fn((key: string) => `[en]${key}`)

    expect(getLocalizedVoiceDisplayName(customVoice, mockT)).toBe('云希')
    expect(getLocalizedVoiceDesc(customVoice, mockT)).toBe('Azure 旗舰质感·清亮播音男声')
    expect(mockT).not.toHaveBeenCalled()
  })

  it('未知预置音色名称与空对象安全降级', () => {
    const mockT = vi.fn((key: string) => `[en]${key}`)
    expect(getLocalizedVoiceDisplayName(null, mockT)).toBe('')
    expect(getLocalizedVoiceDesc(undefined, mockT)).toBe('')
    expect(
      getLocalizedVoiceDisplayName({ displayName: 'FutureVoice', isCustom: false }, mockT)
    ).toBe('FutureVoice')
    expect(mockT).not.toHaveBeenCalled()
  })
})
