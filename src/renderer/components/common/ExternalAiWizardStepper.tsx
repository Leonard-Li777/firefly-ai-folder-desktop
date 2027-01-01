import React from 'react'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { MaterialIcon, cn } from '../../lib/utils'

export type ExternalAiWizardStep = 1 | 2 | 3 | 4

export interface ExternalAiWizardStepperProps {
  currentStep: ExternalAiWizardStep
  onStepChange?: (step: ExternalAiWizardStep) => void
  compact?: boolean
  className?: string
}

interface WizardStepItem {
  step: ExternalAiWizardStep
  label: string
}

/**
 * 外部 AI 4 步引导 Stepper 指示器（供目录规则弹窗与外部 AI 目录结构向导共用）
 * - 支持点击任意步骤切换，已完成步骤显示勾选态，当前步骤高亮
 */
export const ExternalAiWizardStepper: React.FC<ExternalAiWizardStepperProps> = ({
  currentStep,
  onStepChange,
  compact = false,
  className
}) => {
  const { t } = useVoerkaI18n(i18nScope)

  const steps: WizardStepItem[] = [
    { step: 1, label: t('复制提示词') },
    { step: 2, label: t('打开外部 AI') },
    { step: 3, label: t('粘贴并获取回复') },
    { step: 4, label: t('粘贴导入结果') }
  ]

  return (
    <nav
      aria-label={t('外部 AI 引导步骤')}
      data-testid="external-ai-wizard-stepper"
      className={cn(
        'flex items-center w-full select-none',
        compact ? 'gap-1.5' : 'gap-2',
        className
      )}
    >
      {steps.map((item, idx) => {
        const isActive = currentStep === item.step
        const isCompleted = currentStep > item.step
        const isClickable = Boolean(onStepChange)

        return (
          <React.Fragment key={item.step}>
            <button
              type="button"
              disabled={!isClickable}
              title={item.label}
              aria-current={isActive ? 'step' : undefined}
              data-testid={`external-ai-stepper-step-${item.step}`}
              onClick={() => onStepChange?.(item.step)}
              className={cn(
                'group flex items-center gap-2 rounded-xl border transition-all min-w-0 shrink',
                compact ? 'px-2.5 py-1.5 text-xs' : 'px-3 py-2 text-xs',
                isActive
                  ? 'border-primary/50 bg-primary/10 text-primary font-semibold shadow-xs'
                  : isCompleted
                    ? 'border-emerald-500/30 bg-emerald-500/5 text-foreground hover:border-primary/40 hover:bg-primary/5'
                    : 'border-border/60 bg-muted/20 text-muted-foreground hover:border-border hover:text-foreground',
                isClickable ? 'cursor-pointer' : 'cursor-default'
              )}
            >
              <span
                className={cn(
                  'inline-flex shrink-0 items-center justify-center rounded-full h-5 w-5 text-[11px] font-bold transition-colors',
                  isActive
                    ? 'bg-primary text-primary-foreground'
                    : isCompleted
                      ? 'bg-emerald-600 text-white dark:bg-emerald-500 dark:text-emerald-950'
                      : 'bg-muted text-muted-foreground group-hover:bg-primary/15 group-hover:text-primary'
                )}
              >
                {isCompleted ? <MaterialIcon icon="check" className="text-[13px]" /> : item.step}
              </span>
              <span className="truncate whitespace-nowrap">{item.label}</span>
            </button>

            {idx < steps.length - 1 && (
              <div
                aria-hidden="true"
                className={cn(
                  'h-[2px] flex-1 min-w-[12px] rounded-full transition-colors',
                  currentStep > item.step ? 'bg-emerald-500/50' : 'bg-border/70'
                )}
              />
            )}
          </React.Fragment>
        )
      })}
    </nav>
  )
}
