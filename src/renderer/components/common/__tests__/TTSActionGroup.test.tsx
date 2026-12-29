// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, act, fireEvent, waitFor, within } from '@testing-library/react'

// Mock 语言包
vi.mock('@app/languages', () => ({
  t: (str: string) => str,
  default: {}
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string) => str
  })
}))

// Mock 外部链接跳转
const mockOpenExternalLink = vi.fn().mockResolvedValue(undefined)
vi.mock('../../../lib/external-link', () => ({
  openExternalLink: (...args: any[]) => mockOpenExternalLink(...args)
}))

// Mock Electron API
vi.mock('electron', () => ({
  BrowserWindow: {
    getFocusedWindow: () => null,
    getAllWindows: () => []
  }
}))

import { TTSActionGroup } from '../TTSActionGroup'
import { QUICK_TRANSLATE_MAX_CHARS, resolveUiTargetLang } from '../QuickTranslatePopover'
import { useTTSAudioStore } from '../../../stores/tts-audio-store'
import { usePluginCenterStore, type PluginModuleItem } from '../../../stores/plugin-center-store'
import { useSettingsStore } from '../../../stores/settings-store'

describe('TTSActionGroup: 未安装与激活状态下的 UI 与业务呈现测试', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    usePluginCenterStore.setState({ modules: [] })
    useSettingsStore.setState({
      config: {} as any
    })
    useTTSAudioStore.setState({
      status: 'idle',
      playingText: '',
      playingTextId: '',
      allVoices: []
    })
  })

  it('当没有安装任何 TTS 插件（modules 为空）时，组件完全不呈现（返回 null）', () => {
    usePluginCenterStore.setState({ modules: [] })

    const { container } = render(<TTSActionGroup text="测试文本" textId="test-1" />)

    // 未安装任何 TTS 插件时，呈现「待安装/启动」小字占位（而非空白），让用户知晓此处有语音功能位
    expect(container.firstChild).not.toBeNull()
    expect(screen.getByTestId('tts-action-placeholder')).toBeInTheDocument()
    expect(screen.getByText('语音播放待安装/启动')).toBeInTheDocument()
  })

  it('当安装了 TTS 插件但处于停用状态时，呈现「待安装/启动」小字占位', () => {
    const inactiveModule: PluginModuleItem = {
      id: 'tts_moss_onnx',
      name: '个性化声音克隆与朗读',
      version: '1.0.0',
      category: 'media',
      capability_slot: 'voice_tts',
      author_code: 'official',
      availability: 'approved',
      total_bytes: 1000,
      install_state: 'installed_inactive',
      description: 'TTS 插件',
      contributes: {
        settings: {
          scope: 'global',
          tabTitle: '个性化声音克隆',
          componentId: 'tts'
        }
      }
    }

    usePluginCenterStore.setState({ modules: [inactiveModule] })

    const { container } = render(<TTSActionGroup text="测试文本" textId="test-2" />)

    // 停用状态等同于未就绪，同样呈现「待安装/启动」小字占位
    expect(container.firstChild).not.toBeNull()
    expect(screen.getByTestId('tts-action-placeholder')).toBeInTheDocument()
  })

  it('当激活了 M5-TTS 插件时，组件正常呈现朗读操作胶囊', () => {
    const activeM5Module: PluginModuleItem = {
      id: 'tts_m5_onnx',
      name: '极速语音合成与朗读',
      version: '1.0.0',
      category: 'media',
      capability_slot: 'voice_tts',
      author_code: 'official',
      availability: 'approved',
      total_bytes: 1000,
      install_state: 'active',
      description: '极速语音朗读插件',
      contributes: {
        settings: {
          scope: 'global',
          tabTitle: '极速语音朗读',
          componentId: 'tts'
        }
      }
    }

    usePluginCenterStore.setState({ modules: [activeM5Module] })

    const { container } = render(<TTSActionGroup text="测试文本" textId="test-3" />)

    // 应当渲染出按钮组
    expect(container.firstChild).not.toBeNull()
    expect(screen.getByTitle('语音朗读')).toBeInTheDocument()
  })

  it('当用户在设置中主动关闭语音功能（ttsEnabled=false）时，组件完全隐藏不显示占位', () => {
    // 即使有已激活的 TTS 插件，用户主动关闭语音功能也应完全隐藏（而非显示「待安装」占位）
    const activeM5Module: PluginModuleItem = {
      id: 'tts_m5_onnx',
      name: '极速语音合成与朗读',
      version: '1.0.0',
      category: 'media',
      capability_slot: 'voice_tts',
      author_code: 'official',
      availability: 'approved',
      total_bytes: 1000,
      install_state: 'active',
      description: '极速语音朗读插件',
      contributes: {
        settings: {
          scope: 'global',
          tabTitle: '极速语音朗读',
          componentId: 'tts'
        }
      }
    }
    usePluginCenterStore.setState({ modules: [activeM5Module] })
    useSettingsStore.setState({ config: { ttsEnabled: false } as any })

    const { container } = render(<TTSActionGroup text="测试文本" textId="test-disabled" />)

    expect(container.firstChild).toBeNull()
    expect(screen.queryByTestId('tts-action-placeholder')).toBeNull()
  })

  it('当没有安装 TTS 插件时调用 ttsAudioStore.play(...)，安全跳过且不抛错、不阻断', async () => {
    usePluginCenterStore.setState({ modules: [] })

    // 调用 play
    await act(async () => {
      await useTTSAudioStore
        .getState()
        .play('这是一段待朗读的测试文本', { textId: 'test-direct-call' })
    })

    // 状态应当保持 idle，绝对不会进入 loading/playing，更不会抛错中断
    expect(useTTSAudioStore.getState().status).toBe('idle')
    expect(useTTSAudioStore.getState().playingTextId).toBe('')
  })

  it('在 TTS 按钮组前渲染翻译图标按钮，未安装翻译插件时小窗提示并支持跳转插件中心', async () => {
    const openOverlaySpy = vi.fn().mockResolvedValue(undefined)
    usePluginCenterStore.setState({
      modules: [
        {
          id: 'tts_m5_onnx',
          name: '极速语音合成与朗读',
          version: '1.0.0',
          category: 'media',
          capability_slot: 'voice_tts',
          author_code: 'official',
          availability: 'approved',
          total_bytes: 1000,
          install_state: 'active',
          description: 'TTS'
        }
      ],
      openOverlay: openOverlaySpy as any
    })

    render(<TTSActionGroup text="Hello world" textId="tr-missing-1" />)

    const translateBtn = screen.getByTestId('tts-quick-translate-btn')
    expect(translateBtn).toBeInTheDocument()

    // 确认翻译按钮位于 TTS 播放按钮之前
    const playBtn = screen.getByTitle('语音朗读')
    expect(
      translateBtn.compareDocumentPosition(playBtn) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    fireEvent.click(translateBtn)

    // 确认无居中遮罩（非模态浮窗，不遮挡原文）
    expect(screen.queryByTestId('quick-translate-backdrop')).toBeNull()
    const dialog = screen.getByTestId('quick-translate-dialog')
    expect(dialog).toBeInTheDocument()
    expect(dialog).toHaveAttribute('aria-modal', 'false')
    expect(screen.getByTestId('quick-translate-plugin-missing')).toBeInTheDocument()
    expect(screen.getByTestId('quick-translate-tts-wrapper')).toHaveAttribute(
      'data-tts-ready',
      'false'
    )

    // 点击前往插件中心安装，应关闭小窗并跳转到 general 槽位
    fireEvent.click(screen.getByTestId('quick-translate-open-plugin-center-btn'))
    expect(openOverlaySpy).toHaveBeenCalledWith({ focusSlot: 'general' })
    expect(screen.queryByTestId('quick-translate-dialog')).toBeNull()
  })

  it('翻译浮窗默认目标语言跟随软件界面语言，且支持顶部栏拖动与关闭', async () => {
    expect(resolveUiTargetLang('zh-CN')).toBe('zh-CN')
    expect(resolveUiTargetLang('en-US')).toBe('en')
    expect(resolveUiTargetLang('ja-JP')).toBe('ja')
    expect(resolveUiTargetLang('pt-PT')).toBe('pt')

    const translateTextMock = vi.fn().mockResolvedValue({
      success: true,
      translatedText: 'こんにちは',
      targetLang: 'ja',
      truncated: false,
      originalChars: 4,
      inputChars: 4,
      maxChars: QUICK_TRANSLATE_MAX_CHARS
    })
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      translation: {
        translateText: translateTextMock
      }
    }

    // 模拟当前软件界面语言为日语（ja-JP），即便原文为中文，默认目标语言也应为日语而非英语
    useSettingsStore.setState({ config: { language: 'ja-JP' } as any })
    usePluginCenterStore.setState({
      modules: [
        {
          id: 'tts_m5_onnx',
          name: '极速语音合成与朗读',
          version: '1.0.0',
          category: 'media',
          capability_slot: 'voice_tts',
          author_code: 'official',
          availability: 'approved',
          total_bytes: 1000,
          install_state: 'active',
          description: 'TTS'
        },
        {
          id: 'video_ai_bilingual_subtitle',
          name: '通用离线翻译',
          version: '1.0.0',
          category: 'ai-engine',
          capability_slot: 'tool',
          author_code: 'official',
          availability: 'approved',
          total_bytes: 1_358_125_916,
          install_state: 'active',
          description: 'Translation'
        }
      ]
    })

    render(<TTSActionGroup text="你好世界" textId="tr-ui-lang-1" />)
    fireEvent.click(screen.getByTestId('tts-quick-translate-btn'))

    expect(translateTextMock).toHaveBeenCalledWith({
      text: '你好世界',
      targetLang: 'ja'
    })
    expect(screen.getByTestId('quick-translate-lang-select')).toHaveValue('ja')

    // 验证顶部栏按住拖动会更新浮窗位置
    const dialog = screen.getByTestId('quick-translate-dialog')
    const initialLeft = parseInt(dialog.style.left, 10)
    const initialTop = parseInt(dialog.style.top, 10)
    const dragHandle = screen.getByTestId('quick-translate-drag-handle')

    fireEvent.mouseDown(dragHandle, { button: 0, clientX: 100, clientY: 100 })
    fireEvent.mouseMove(window, { clientX: 160, clientY: 145 })
    fireEvent.mouseUp(window)

    expect(parseInt(dialog.style.left, 10)).toBe(initialLeft + 60)
    expect(parseInt(dialog.style.top, 10)).toBe(initialTop + 45)

    // 点击关闭按钮关闭浮窗
    fireEvent.click(screen.getByTestId('quick-translate-close-btn'))
    expect(screen.queryByTestId('quick-translate-dialog')).toBeNull()
  })

  it('已安装翻译插件时按最大字符数截断调用翻译服务，完成后展示译文并点亮小窗内 TTS 按钮组', async () => {
    let resolveTranslate!: (val: any) => void
    const translateTextMock = vi.fn(
      () =>
        new Promise(resolve => {
          resolveTranslate = resolve
        })
    )
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      translation: {
        translateText: translateTextMock
      }
    }

    usePluginCenterStore.setState({
      modules: [
        {
          id: 'tts_m5_onnx',
          name: '极速语音合成与朗读',
          version: '1.0.0',
          category: 'media',
          capability_slot: 'voice_tts',
          author_code: 'official',
          availability: 'approved',
          total_bytes: 1000,
          install_state: 'active',
          description: 'TTS'
        },
        {
          id: 'video_ai_bilingual_subtitle',
          name: '通用离线翻译',
          version: '1.0.0',
          category: 'ai-engine',
          capability_slot: 'tool',
          author_code: 'official',
          availability: 'approved',
          total_bytes: 1_358_125_916,
          install_state: 'active',
          description: 'Translation'
        }
      ]
    })

    const longEnglishText = 'B'.repeat(QUICK_TRANSLATE_MAX_CHARS + 123)
    render(<TTSActionGroup text={longEnglishText} textId="tr-ok-1" />)

    fireEvent.click(screen.getByTestId('tts-quick-translate-btn'))

    // 截断提示出现，且仅传入最大字符数
    expect(screen.getByTestId('quick-translate-truncated-notice')).toBeInTheDocument()
    expect(translateTextMock).toHaveBeenCalledTimes(1)
    expect(translateTextMock.mock.calls[0][0].text.length).toBe(QUICK_TRANSLATE_MAX_CHARS)
    expect(translateTextMock.mock.calls[0][0].targetLang).toBe('zh-CN')

    // 翻译中：小窗内 TTS 尚未点亮，且不递归嵌套翻译按钮
    const dialog = screen.getByTestId('quick-translate-dialog')
    expect(within(dialog).queryByTestId('tts-quick-translate-btn')).toBeNull()
    expect(screen.getByTestId('quick-translate-tts-wrapper')).toHaveAttribute(
      'data-tts-ready',
      'false'
    )

    // 翻译完成：展示译文并点亮小窗内 TTS 按钮组
    await act(async () => {
      resolveTranslate({
        success: true,
        translatedText: '这是翻译后的中文结果',
        targetLang: 'zh-CN',
        truncated: true,
        originalChars: longEnglishText.length,
        inputChars: QUICK_TRANSLATE_MAX_CHARS,
        maxChars: QUICK_TRANSLATE_MAX_CHARS
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId('quick-translate-result')).toHaveTextContent('这是翻译后的中文结果')
      expect(screen.getByTestId('quick-translate-tts-wrapper')).toHaveAttribute(
        'data-tts-ready',
        'true'
      )
    })

    // 验证：点击译文小窗内的播放按钮只朗读译文，且不复用原文件的 filePath/fileFingerprint 缓存键；
    // 点击原文旁播放按钮才朗读原文
    const origPlay = useTTSAudioStore.getState().play
    const playSpy = vi.fn().mockResolvedValue(undefined)
    act(() => {
      useTTSAudioStore.setState({ play: playSpy as any })
    })

    try {
      const dialogPlayBtn = within(dialog).getByTitle('语音朗读')
      fireEvent.click(dialogPlayBtn)
      expect(playSpy).toHaveBeenCalledTimes(1)
      expect(playSpy.mock.calls[0][0]).toBe('这是翻译后的中文结果')
      expect(playSpy.mock.calls[0][1].filePath).toBeUndefined()
      expect(playSpy.mock.calls[0][1].fileFingerprint).toBeUndefined()
      expect(playSpy.mock.calls[0][1].textId).toBe('tr-ok-1-translated-zh-CN')
    } finally {
      act(() => {
        useTTSAudioStore.setState({ play: origPlay })
      })
    }
  })

  it('在千寻（search_free）模式下，原 TTS 与翻译控件替换为「需要朗读或多语言翻译？」并点击跳转萤核官网', () => {
    const g = globalThis as Record<string, unknown>
    const prevEdition = g.__FIREFLY_EDITION__
    g.__FIREFLY_EDITION__ = 'search_free'
    try {
      render(<TTSActionGroup text="测试文本" textId="search-free-cta-1" />)

      const ctaBtn = screen.getByTestId('search-free-tts-translate-cta')
      expect(ctaBtn).toBeInTheDocument()
      expect(ctaBtn).toHaveTextContent('需要朗读或多语言翻译？')
      expect(screen.queryByTestId('tts-action-placeholder')).toBeNull()
      expect(screen.queryByTestId('tts-quick-translate-btn')).toBeNull()

      fireEvent.click(ctaBtn)
      expect(mockOpenExternalLink).toHaveBeenCalledTimes(1)
      const calledUrl = String(mockOpenExternalLink.mock.calls[0][0])
      expect(calledUrl).toMatch(/^https:\/\/(aifolder\.iocn\.cn|www\.aifolder\.net)\/\?/)
      expect(calledUrl).toContain('utm_source=firefly_alight')
      expect(calledUrl).toContain('utm_medium=upgrade_banner')
    } finally {
      if (prevEdition === undefined) {
        delete g.__FIREFLY_EDITION__
      } else {
        g.__FIREFLY_EDITION__ = prevEdition
      }
    }
  })
})
