/**
 * 4段式紧凑 TTS 操作胶囊按钮组
 * apps/desktop/src/renderer/components/common/TTSActionGroup.tsx
 *
 * 按钮结构：
 * [ 播放/暂停 (含进度微标) | 收藏音色 ▾ | 语速 ▾ | 查看音频文件 ]
 */

import React, { useState, useRef, useEffect, useMemo } from 'react'
import { MaterialIcon, cn } from '../../lib/utils'
import { useVoerkaI18n } from '@voerkai18n/react'
import i18nScope from '@app/languages'
import { useTTSAudioStore } from '../../stores/tts-audio-store'
import { triggerTTSFlyAnimation } from '../../lib/tts-fly-animation'
import { useSettingsStore } from '../../stores/settings-store'
import { usePluginCenterStore } from '../../stores/plugin-center-store'
import { SettingsCategory } from '@firefly/types'
import {
  getVoiceById,
  getVoiceBySid,
  PRESET_VOICES,
  type VoiceMeta,
  DEFAULT_VOICE_ID,
  DEFAULT_FAVORITE_VOICE_IDS
} from '../../constants/tts-voices'
import { getLocalizedVoiceDisplayName } from '../../constants/tts-voice-i18n'
import { QuickTranslateButton } from './QuickTranslatePopover'
import { getEditionPolicy } from '../../../shared/edition/index'
import { resolveFullEditionWebsiteUrl } from '../../../shared/full-edition-url'
import { getAppRegion } from '../../lib/app-region'
import { openExternalLink } from '../../lib/external-link'

export interface TTSActionGroupProps {
  /** 待朗读文本内容 */
  text: string
  /** 文本唯一标识符（用于互斥匹配与会话追踪） */
  textId: string
  /** 关联文件物理路径（用于工作区定位与默认磁盘缓存） */
  filePath?: string
  /** 关联文件内容指纹（用于跨工作区内容隔离） */
  fileFingerprint?: string
  /** 关联字段标识（如 summary, ocr, lrc, asr, multimodalContent 等） */
  fieldName?: string
  /** 导出时的默认文件名 */
  defaultFileName?: string
  /** 自定义显示标题（如智能文件名，未传入时自动从 filePath/smart_name 派生） */
  title?: string
  /** 是否为 LRC 歌词格式（自动剥离时间戳） */
  isLrc?: boolean
  /** 容器额外样式类 */
  className?: string
  /** 是否使用微型紧凑模式 */
  compact?: boolean
  /** 是否在 TTS 按钮组前显示快速翻译图标按钮（默认开启；翻译小窗内部关闭以避免递归嵌套） */
  showTranslate?: boolean
}

const SPEED_OPTIONS = [0.75, 1.0, 1.25, 1.5, 2.0]

export const TTSActionGroup: React.FC<TTSActionGroupProps> = ({
  text,
  textId,
  filePath,
  fileFingerprint,
  fieldName,
  defaultFileName,
  title,
  isLrc = false,
  className,
  compact = false,
  showTranslate = true
}) => {
  const { t } = useVoerkaI18n(i18nScope)
  // 从设置中心统一订阅配置，确保与设置面板收藏列表修改实时同步
  const config = useSettingsStore(s => s.config)

  // 严密门控：未安装或未激活任何 TTS 插件时，系统完全不呈现相关 UI，零开销安全跳过
  const modules = usePluginCenterStore(s => s.modules)
  const hasActiveTTS = useMemo(() => {
    return (modules || []).some(
      m =>
        (m.capability_slot === 'voice_tts' || m.id === 'tts_moss_onnx' || m.id === 'tts_m5_onnx') &&
        m.install_state === 'active'
    )
  }, [modules])

  // R-30：整店订阅改稳定细粒度 selector，无关 TTS store 字段更新不再触发本组件重渲染
  const playingTextId = useTTSAudioStore(s => s.playingTextId)
  const status = useTTSAudioStore(s => s.status)
  const currentSentenceIndex = useTTSAudioStore(s => s.currentSentenceIndex)
  const totalSentences = useTTSAudioStore(s => s.totalSentences)
  const currentSid = useTTSAudioStore(s => s.currentSid)
  const currentVoiceId = useTTSAudioStore(s => s.currentVoiceId)
  const speed = useTTSAudioStore(s => s.speed)
  const allVoices = useTTSAudioStore(s => s.allVoices)
  const refreshVoices = useTTSAudioStore(s => s.refreshVoices)
  const play = useTTSAudioStore(s => s.play)
  const pause = useTTSAudioStore(s => s.pause)
  const resume = useTTSAudioStore(s => s.resume)
  const setSid = useTTSAudioStore(s => s.setSid)
  const setVoiceId = useTTSAudioStore(s => s.setVoiceId)
  const setSpeed = useTTSAudioStore(s => s.setSpeed)
  const locateAudio = useTTSAudioStore(s => s.locateAudio)
  const exportAudio = useTTSAudioStore(s => s.exportAudio)
  const bufferedDuration = useTTSAudioStore(s => s.bufferedDuration)
  const targetBufferDuration = useTTSAudioStore(s => s.targetBufferDuration)

  // 仅在已激活 TTS 插件时拉取最新音色库（未激活时跳过，避免无效调用）
  useEffect(() => {
    if (hasActiveTTS) {
      refreshVoices().catch(() => {})
    }
  }, [hasActiveTTS, refreshVoices])

  // 下拉菜单显隐控制
  const [showVoiceMenu, setShowVoiceMenu] = useState(false)
  const [showSpeedMenu, setShowSpeedMenu] = useState(false)
  const [toastMessage, setToastMessage] = useState<string | null>(null)

  const voiceRef = useRef<HTMLDivElement>(null)
  const speedRef = useRef<HTMLDivElement>(null)

  // 点击外部自动收起下拉
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (voiceRef.current && !voiceRef.current.contains(e.target as Node)) {
        setShowVoiceMenu(false)
      }
      if (speedRef.current && !speedRef.current.contains(e.target as Node)) {
        setShowSpeedMenu(false)
      }
    }
    document.addEventListener('mousedown', handleOutsideClick)
    return () => document.removeEventListener('mousedown', handleOutsideClick)
  }, [])

  // Toast 自动消退
  useEffect(() => {
    if (toastMessage) {
      const timer = setTimeout(() => setToastMessage(null), 3000)
      return () => clearTimeout(timer)
    }
  }, [toastMessage])

  // 当前按钮组是否正在播放当前文本
  const isThisActive = playingTextId === textId
  const isPlaying = isThisActive && status === 'playing'
  const isLoading = isThisActive && status === 'loading'
  const isPaused = isThisActive && status === 'paused'
  const isExporting = isThisActive && status === 'exporting'

  // 解析收藏音色列表（以用户配置的收藏音色为准，严格清洗历史纯数字旧配置并去重防御）
  const favoriteVoices = useMemo(() => {
    const fromConfig = (config as any)?.ttsFavoriteVoices
    let ids: string[] = DEFAULT_FAVORITE_VOICE_IDS
    if (Array.isArray(fromConfig) && fromConfig.length > 0) {
      const hasLegacyNumbers = fromConfig.some(
        (v: any) =>
          typeof v === 'number' || (!isNaN(Number(v)) && !allVoices.some(p => p.id === String(v)))
      )
      if (!hasLegacyNumbers) {
        ids = fromConfig.map(String)
      }
    }
    const seen = new Set<string>()
    const result: VoiceMeta[] = []
    for (const id of ids) {
      const v = getVoiceById(id, allVoices)
      if (v && !seen.has(v.id)) {
        seen.add(v.id)
        result.push(v)
      }
    }
    return result.length > 0 ? result : [allVoices[0] || PRESET_VOICES[0]]
  }, [(config as any)?.ttsFavoriteVoices, allVoices])

  // 解析生效发音人：正在播放当前文本时跟随全局 currentVoiceId，否则优先从用户配置的默认音色兜底
  const activeVoice = useMemo(() => {
    if (isThisActive && currentVoiceId) {
      return getVoiceById(currentVoiceId, allVoices)
    }
    const configVoice = (config as any)?.ttsDefaultVoiceSid || (config as any)?.ttsDefaultVoiceId
    const fallbackId =
      currentVoiceId ||
      (configVoice
        ? isNaN(Number(configVoice))
          ? String(configVoice)
          : getVoiceById(Number(configVoice), allVoices)?.id
        : undefined) ||
      DEFAULT_VOICE_ID
    return getVoiceById(fallbackId, allVoices)
  }, [
    isThisActive,
    currentVoiceId,
    (config as any)?.ttsDefaultVoiceSid,
    (config as any)?.ttsDefaultVoiceId,
    allVoices
  ])

  // 解析生效语速：正在播放当前文本时跟随全局 speed，否则优先从用户配置的默认语速兜底
  const activeSpeed = useMemo(() => {
    if (isThisActive && speed) {
      return speed
    }
    return (config as any)?.ttsSpeed ?? speed ?? 1.0
  }, [isThisActive, speed, (config as any)?.ttsSpeed])

  // 萤核千寻（search_free）无本地 TTS 与翻译插件，改为轻量引导跳转萤核官网
  if (!getEditionPolicy().hasCapability('text_preview_tts')) {
    return (
      <button
        type="button"
        data-testid="search-free-tts-translate-cta"
        onClick={e => {
          e.stopPropagation()
          void openExternalLink(
            resolveFullEditionWebsiteUrl({ region: getAppRegion(), utmMedium: 'upgrade_banner' })
          )
        }}
        className={cn(
          'inline-flex items-center gap-0.5 text-muted-foreground/55 hover:text-primary hover:underline underline-offset-2 transition-colors cursor-pointer select-none whitespace-nowrap',
          compact ? 'text-[11px] px-1 py-0.5' : 'text-xs px-1.5 py-0.5',
          className
        )}
      >
        <span>{t('需要朗读或多语言翻译？')}</span>
      </button>
    )
  }

  // 两级门禁：
  // 1) 用户在设置中主动关闭语音功能（ttsEnabled=false）→ 完全隐藏，不显示任何占位
  //    （避免「已主动关闭」却提示「待安装」的语义冲突）。
  // 2) ttsEnabled 开启但插件未就绪（未安装或未激活）→ 呈现「待安装/启动」小字占位，
  //    让用户知晓此处有语音功能位，而非空白。
  const ttsEnabled = (config as any)?.ttsEnabled ?? true
  if (!ttsEnabled) {
    return null
  }
  const translatedBaseTitle = title?.trim() || (filePath ? filePath.split(/[\\/]/).pop() : '')
  const translatedTitle = translatedBaseTitle ? `${translatedBaseTitle} (${t('译文')})` : undefined

  const translateButtonNode = showTranslate ? (
    <QuickTranslateButton
      text={text}
      compact={compact}
      renderTtsControls={(translatedText, targetLang) => (
        <TTSActionGroup
          text={translatedText}
          textId={`${textId}-translated-${targetLang}`}
          fieldName={
            fieldName ? `${fieldName}_translated_${targetLang}` : `translated_${targetLang}`
          }
          defaultFileName={defaultFileName ? `${defaultFileName}_${targetLang}` : undefined}
          title={translatedTitle}
          compact={compact}
          showTranslate={false}
        />
      )}
    />
  ) : null

  if (!hasActiveTTS) {
    return (
      <div className={cn('inline-flex items-center gap-1.5 select-none', className)}>
        {translateButtonNode}
        <div
          data-testid="tts-action-placeholder"
          title={t('语音播放待安装或启动，请在插件中心开启')}
          className={cn(
            'inline-flex items-center gap-1 select-none cursor-default',
            compact ? 'px-1.5 py-0.5' : 'px-2 py-1'
          )}
        >
          <MaterialIcon
            icon="volume_off"
            className="text-[13px] text-muted-foreground/70 flex-shrink-0"
          />
          <span className="text-[10px] text-muted-foreground/70 whitespace-nowrap">
            {t('语音播放待安装/启动')}
          </span>
        </div>
      </div>
    )
  }

  // 播放/暂停主逻辑
  const handleTogglePlay = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!text || !text.trim()) return

    if (isPlaying) {
      await pause()
    } else if (isPaused) {
      await resume()
    } else {
      // 触发飞入顶部全局播放栏的视角引导动画
      const btn = e.currentTarget as HTMLElement
      triggerTTSFlyAnimation(btn)

      await play(text, {
        textId,
        filePath,
        fileFingerprint,
        fieldName,
        displayName: activeVoice.displayName,
        title,
        isLrc,
        voiceId: activeVoice.id,
        sid: activeVoice.sid,
        speed: activeSpeed
      })
    }
  }

  // 在文件夹中定位音频文件
  const handleLocate = async (e: React.MouseEvent) => {
    e.stopPropagation()
    const success = await locateAudio({
      filePath,
      fileFingerprint,
      fieldName,
      displayName: activeVoice.displayName,
      voiceId: currentVoiceId,
      sid: currentSid,
      speed
    })
    if (success) {
      setToastMessage(t('已在文件夹中定位音频文件'))
    } else {
      setToastMessage(t('音频文件尚未生成，播放后将自动缓存'))
    }
  }

  // 直达设置页
  const handleOpenSettings = (e: React.MouseEvent) => {
    e.stopPropagation()
    setShowVoiceMenu(false)
    useSettingsStore.getState().openSettings(SettingsCategory.TTS)
  }

  return (
    <div className={cn('relative inline-flex items-center gap-1.5 select-none', className)}>
      {translateButtonNode}
      {/* 5段式操作胶囊 */}
      <div className="inline-flex items-center rounded-md border border-border/80 bg-background/90 shadow-2xs backdrop-blur-xs text-xs divide-x divide-border/60 hover:border-border transition-colors">
        {/* 1. 播放/暂停控制按钮 */}
        <button
          type="button"
          onClick={handleTogglePlay}
          disabled={!text || !text.trim() || isLoading}
          title={
            isLoading
              ? bufferedDuration >= 1.0
                ? t('正在缓冲语音，已就绪 {current}s / {target}s...', {
                    current: Math.min(
                      Math.round(bufferedDuration),
                      Math.round(targetBufferDuration)
                    ),
                    target: Math.round(targetBufferDuration)
                  })
                : t('正在准备语音，请稍候...')
              : isPlaying
                ? t('暂停朗读')
                : isPaused
                  ? t('继续朗读')
                  : t('语音朗读')
          }
          className={cn(
            'flex items-center gap-1 px-2 py-1 text-foreground hover:bg-muted/60 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer',
            isPlaying && 'text-primary font-medium'
          )}
        >
          {isLoading ? (
            <MaterialIcon icon="refresh" className="text-[14px] animate-spin text-primary" />
          ) : isPlaying ? (
            <MaterialIcon icon="pause" className="text-[14px] text-primary" />
          ) : (
            <MaterialIcon icon="play_arrow" className="text-[14px]" />
          )}

          {!compact && (
            <span className="text-[11px] whitespace-nowrap">
              {isLoading
                ? bufferedDuration >= 1.0
                  ? `${Math.min(Math.round(bufferedDuration), Math.round(targetBufferDuration))}s/${Math.round(targetBufferDuration)}s`
                  : t('准备中...')
                : (isPlaying || isPaused) && totalSentences > 0
                  ? `${currentSentenceIndex + 1}/${totalSentences}`
                  : isPlaying
                    ? t('播放中')
                    : isPaused
                      ? t('暂停')
                      : t('朗读')}
            </span>
          )}
        </button>

        {/* 2. 收藏音色下拉菜单 */}
        <div className="relative" ref={voiceRef}>
          <button
            type="button"
            onClick={e => {
              e.stopPropagation()
              const nextShow = !showVoiceMenu
              setShowVoiceMenu(nextShow)
              setShowSpeedMenu(false)
              if (nextShow) {
                refreshVoices().catch(() => {})
              }
            }}
            title={t('切换朗读发音人')}
            className="flex items-center gap-0.5 px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors cursor-pointer"
          >
            <span className="truncate max-w-[64px]">
              {getLocalizedVoiceDisplayName(activeVoice, t)}
            </span>
            <MaterialIcon icon="arrow_drop_down" className="text-[12px] opacity-70" />
          </button>

          {showVoiceMenu && (
            <div className="absolute left-0 top-full mt-1.5 z-50 min-w-[150px] rounded-md border border-border bg-popover p-1 shadow-md text-xs">
              <div className="px-2 py-1 text-[10px] text-muted-foreground font-medium border-b border-border/40">
                {t('收藏音色')}
              </div>
              <div className="py-1 max-h-48 overflow-y-auto">
                {favoriteVoices.map(voice => (
                  <button
                    key={voice.id}
                    type="button"
                    onClick={e => {
                      e.stopPropagation()
                      setVoiceId(voice.id)
                      setShowVoiceMenu(false)
                    }}
                    className={cn(
                      'w-full flex items-center justify-between px-2 py-1 text-left rounded-sm hover:bg-accent hover:text-accent-foreground cursor-pointer text-xs',
                      currentVoiceId === voice.id && 'font-medium text-primary bg-primary/10'
                    )}
                  >
                    <span className="truncate max-w-[96px]">
                      {getLocalizedVoiceDisplayName(voice, t)}
                    </span>
                    <span className="text-[10px] text-muted-foreground ml-2 shrink-0">
                      {voice.isCustom
                        ? t('自定义')
                        : voice.lang === 'zh'
                          ? t('中文')
                          : voice.lang === 'ja'
                            ? t('日文')
                            : 'EN'}
                    </span>
                  </button>
                ))}
              </div>
              <div className="border-t border-border/40 pt-1 mt-1">
                <button
                  type="button"
                  onClick={handleOpenSettings}
                  className="w-full flex items-center gap-1 px-2 py-1 text-left rounded-sm hover:bg-accent text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <MaterialIcon icon="settings" className="text-[12px]" />
                  <span>{t('管理音色与设置...')}</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 3. 语速倍率下拉菜单 */}
        <div className="relative" ref={speedRef}>
          <button
            type="button"
            onClick={e => {
              e.stopPropagation()
              setShowSpeedMenu(!showSpeedMenu)
              setShowVoiceMenu(false)
            }}
            title={t('调节朗读语速')}
            className="flex items-center gap-0.5 px-1.5 py-1 text-[11px] font-mono text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors cursor-pointer"
          >
            <span>{activeSpeed.toFixed(2).replace(/\.?0+$/, '')}x</span>
            <MaterialIcon icon="arrow_drop_down" className="text-[12px] opacity-70" />
          </button>

          {showSpeedMenu && (
            <div className="absolute left-0 top-full mt-1.5 z-50 min-w-[70px] rounded-md border border-border bg-popover p-1 shadow-md text-xs">
              {SPEED_OPTIONS.map(val => (
                <button
                  key={val}
                  type="button"
                  onClick={e => {
                    e.stopPropagation()
                    setSpeed(val)
                    setShowSpeedMenu(false)
                  }}
                  className={cn(
                    'w-full px-2 py-1 text-center font-mono rounded-sm hover:bg-accent cursor-pointer',
                    activeSpeed === val && 'text-primary font-bold bg-primary/10'
                  )}
                >
                  {val}x
                </button>
              ))}
            </div>
          )}
        </div>

        {/* 4. 在文件夹中定位音频文件 */}
        <button
          type="button"
          onClick={handleLocate}
          disabled={!text || !text.trim()}
          title={t('在文件夹中定位音频文件')}
          className="flex items-center justify-center p-1 text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors disabled:opacity-40 cursor-pointer"
        >
          <MaterialIcon icon="folder_open" className="text-[14px]" />
        </button>
      </div>

      {/* 轻量 Toast 浮层 */}
      {toastMessage && (
        <div className="absolute right-0 top-full mt-2 z-50 px-3 py-1.5 bg-foreground text-background text-xs rounded-md shadow-lg whitespace-nowrap animate-in fade-in slide-in-from-top-1 duration-200">
          {toastMessage}
        </div>
      )}
    </div>
  )
}
