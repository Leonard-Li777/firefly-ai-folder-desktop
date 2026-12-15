import React from 'react'
import { X, Sparkles, AlertCircle } from 'lucide-react'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { cn } from '../../lib/utils'
import { Button } from '../ui/button'

/**
 * Footer 上方通栏提示条视觉语气
 * - amber：温和引导/待补全/高性能模型推荐（默认）
 * - error：AI 服务运行报错
 */
export type FooterNoticeBannerTone = 'amber' | 'error'

/**
 * Footer 上方通栏提示条操作按钮配置
 */
export interface FooterNoticeBannerAction {
  label: string
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void
  disabled?: boolean
  title?: string
  testId?: string
  onMouseEnter?: () => void
  onFocus?: () => void
}

/**
 * Footer 上方共用通栏提示组件 Props
 *
 * 供「待补全文件提示（EnvRecoveryBanner）」、「生成式引擎未就绪引导」、「高性能显卡模型推荐」
 * 与「AI 服务异常提示」统一复用，保持一致的通栏布局、按钮排布与关闭交互，避免 Footer 内部双行拥挤。
 */
export interface FooterNoticeBannerProps {
  /** 主提示文案 */
  message: string
  /** 悬停完整文案提示（默认回落 message） */
  messageTitle?: string
  /** 视觉语气（amber | error，默认 amber） */
  tone?: FooterNoticeBannerTone
  /** 左侧图标（默认按 tone 自动选择 Sparkles / AlertCircle） */
  icon?: React.ReactNode
  /** 左侧紧随文案的操作按钮列表（outline 按钮形态） */
  actions?: FooterNoticeBannerAction[]
  /** 是否展示「知道了」下划线关闭按钮（默认 true） */
  showDismissText?: boolean
  /** 「知道了」按钮 data-testid */
  dismissTextTestId?: string
  /** 「知道了」按钮 title 提示 */
  dismissTextTitle?: string
  /** 右侧关闭 X 按钮 data-testid */
  closeButtonTestId?: string
  /** 点击「知道了」或右侧 X 时的关闭回调 */
  onDismiss: (e?: React.MouseEvent) => void
  /** 容器 data-testid */
  testId?: string
  className?: string
}

export const FooterNoticeBanner: React.FC<FooterNoticeBannerProps> = ({
  message,
  messageTitle,
  tone = 'amber',
  icon,
  actions = [],
  showDismissText = true,
  dismissTextTestId,
  dismissTextTitle,
  closeButtonTestId,
  onDismiss,
  testId,
  className
}) => {
  const { t } = useVoerkaI18n(i18nScope)
  const isError = tone === 'error'

  const containerToneClass = isError
    ? 'border-b border-red-200/70 dark:border-red-800/50 bg-red-50/95 dark:bg-red-950/40 text-red-700 dark:text-red-200'
    : 'border-b border-amber-200/60 dark:border-amber-800/40 bg-amber-50/95 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200'

  const actionButtonToneClass = isError
    ? 'border-red-400/60 text-red-700 dark:text-red-200 hover:bg-red-100 dark:hover:bg-red-900/50'
    : 'border-amber-400/60 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/50'

  const dismissTextToneClass = isError
    ? 'text-red-700 dark:text-red-300'
    : 'text-amber-700 dark:text-amber-300'

  const defaultIcon = isError ? (
    <AlertCircle className="w-3.5 h-3.5 shrink-0 text-red-500 animate-pulse motion-reduce:animate-none" />
  ) : (
    <Sparkles className="w-3.5 h-3.5 shrink-0 text-amber-500" />
  )

  return (
    <div
      data-testid={testId}
      role={isError ? 'alert' : 'status'}
      className={cn(
        'w-full flex items-center justify-between gap-2 px-6 py-1.5 text-xs',
        containerToneClass,
        'backdrop-blur-sm select-none',
        className
      )}
    >
      <div className="flex items-center gap-2 min-w-0 flex-1">
        {icon ?? defaultIcon}
        <span className="truncate" title={messageTitle ?? message}>
          {message}
        </span>

        {/* 操作区：左对齐，紧随文案（操作项 = 按钮形态，知道了 = 下划线） */}
        {(actions.length > 0 || showDismissText) && (
          <div className="flex items-center gap-2 shrink-0 ml-1">
            {actions.map(action => (
              <Button
                key={action.testId ?? action.label}
                variant="outline"
                size="sm"
                disabled={action.disabled}
                data-testid={action.testId}
                title={action.title}
                onMouseEnter={action.onMouseEnter}
                onFocus={action.onFocus}
                onClick={action.onClick}
                className={cn(
                  'h-6 px-2 text-xs rounded gap-1 cursor-pointer shadow-2xs shrink-0 whitespace-nowrap',
                  actionButtonToneClass
                )}
              >
                {action.label}
              </Button>
            ))}
            {showDismissText && (
              <button
                type="button"
                data-testid={dismissTextTestId}
                title={dismissTextTitle}
                onClick={onDismiss}
                className={cn(
                  'text-xs underline underline-offset-2 hover:opacity-80 cursor-pointer px-1 shrink-0 whitespace-nowrap',
                  dismissTextToneClass
                )}
              >
                {t('知道了')}
              </button>
            )}
          </div>
        )}
      </div>

      {/* 关闭：唯一右对齐元素 */}
      <button
        type="button"
        data-testid={closeButtonTestId}
        onClick={onDismiss}
        aria-label={t('关闭')}
        title={t('关闭')}
        className="p-1 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted/80 transition-colors cursor-pointer shrink-0"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}

export default FooterNoticeBanner
