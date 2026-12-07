import React from 'react'
import { SettingsCategory } from '@firefly/types'
import { MaterialIcon } from '@/renderer/lib/utils'
import { PersistentTooltip } from '@/renderer/components/common/PersistentTooltip'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'

export interface FooterSecondaryBannerProps {
  secondaryBanner: 'error' | 'recommendation' | 'first_run_guide' | 'none' | null
  guideVariant: 'install_engine' | 'setup_model' | 'engine_offline' | 'none' | null
  isCpuMode: boolean
  errorIdSuffix: string
  finalErrorMessage: string
  onOpenSettings: (category: SettingsCategory) => void
  onOpenErrorDialog: () => void
  onEngineGuideClick: () => void
}

/**
 * Footer 左侧次级提示单槽位渲染子组件
 *
 * 严格按 secondaryBanner 枚举互斥输出（错误 / 模型推荐 / 首次引导），物理杜绝多行堆叠。
 */
export function FooterSecondaryBanner({
  secondaryBanner,
  guideVariant,
  isCpuMode,
  errorIdSuffix,
  finalErrorMessage,
  onOpenSettings,
  onOpenErrorDialog,
  onEngineGuideClick
}: FooterSecondaryBannerProps) {
  const { t } = useVoerkaI18n(i18nScope)

  switch (secondaryBanner) {
    case 'error':
      return (
        <div className="mt-0.5 min-w-0 max-w-[min(480px,100%)] block">
          <PersistentTooltip
            id={`ai_footer_error_${errorIdSuffix}`}
            content={t('AI服务出现异常，点击查看详情与修复方案')}
            position="top"
            visible={true}
            triggerClassName="max-w-full min-w-0"
          >
            <button
              className="text-xs leading-tight text-red-500 font-medium transition-all duration-200 hover:underline cursor-pointer flex items-center gap-1 text-left min-w-0 max-w-full"
              onClick={() =>
                isCpuMode ? onOpenSettings(SettingsCategory.AI_ENGINE_CONFIG) : onOpenErrorDialog()
              }
              title={t('点击查看AI服务错误详情')}
            >
              <MaterialIcon icon="error_outline" className="text-xs shrink-0 animate-pulse" />
              <span className="min-w-0 truncate">
                {finalErrorMessage}，{t('点击查看原因')}
              </span>
            </button>
          </PersistentTooltip>
        </div>
      )
    case 'recommendation':
      return (
        <button
          className="text-xs leading-tight text-red-500/90 font-medium transition-all duration-200 hover:underline cursor-pointer text-left block min-w-0 truncate max-w-[min(480px,100%)]"
          onClick={() => onOpenSettings(SettingsCategory.AI_ENGINE_CONFIG)}
          title={t('检测到您有高性能显卡，请切换更聪明的AI模型，立即设置')}
        >
          {t('检测到您有高性能显卡，请切换更聪明的AI模型，立即设置')}
        </button>
      )
    case 'first_run_guide':
      if (guideVariant === 'install_engine') {
        return (
          <button
            data-testid="engine-initial-setup-bar"
            className="text-[11px] leading-tight text-muted-foreground/80 hover:text-foreground hover:underline transition-colors cursor-pointer text-left block min-w-0 truncate max-w-[min(480px,100%)]"
            onClick={() => onOpenSettings(SettingsCategory.AI_ENGINE_CONFIG)}
            title={t('当前已内置基础智能整理，安装生成式引擎可进一步提升识别与整理效果')}
          >
            {t('当前已内置基础智能整理，安装生成式引擎可进一步提升识别与整理效果')}
          </button>
        )
      }
      if (guideVariant === 'setup_model') {
        return (
          <button
            data-testid="engine-initial-setup-bar"
            className="text-[11px] leading-tight text-muted-foreground/80 hover:text-foreground hover:underline transition-colors cursor-pointer text-left block min-w-0 truncate max-w-[min(480px,100%)]"
            onClick={() => onOpenSettings(SettingsCategory.AI_ENGINE_CONFIG)}
            title={t('可选增强功能：下载模型后可获得更精准的内容理解与智能整理体验')}
          >
            {t('可选增强功能：下载模型后可获得更精准的内容理解与智能整理体验')}
          </button>
        )
      }
      return (
        <button
          data-testid="engine-guide-bar"
          className="text-[11px] leading-tight text-muted-foreground/80 hover:text-foreground hover:underline transition-colors cursor-pointer text-left block min-w-0 truncate max-w-[min(480px,100%)]"
          onClick={onEngineGuideClick}
          title={t('当前使用内置基础引擎，启用生成式引擎可进一步增强分析效果')}
        >
          {t('当前使用内置基础引擎，启用生成式引擎可进一步增强分析效果')}
        </button>
      )
    default:
      return null
  }
}
