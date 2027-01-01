import React from 'react'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { MaterialIcon, cn } from '../../lib/utils'

export interface ExternalAiPasteDemoSkeletonProps {
  /** 业务场景：目录规则弹窗 or 外部 AI 目录结构向导 */
  scene: 'policy' | 'directory-tree'
  /** 用户在第 2 步点击的外部 AI 名称（可选，展示在模拟地址栏中） */
  selectedProviderName?: string
  compact?: boolean
  className?: string
}

/**
 * 第 3 步：引导用户在外部 AI 网页中粘贴提示词、发送并复制回复的骨架屏循环演示动画
 */
export const ExternalAiPasteDemoSkeleton: React.FC<ExternalAiPasteDemoSkeletonProps> = ({
  scene,
  selectedProviderName,
  compact = false,
  className
}) => {
  const { t } = useVoerkaI18n(i18nScope)

  const resultLabel = scene === 'policy' ? t('智能命名与目录规则') : t('目录结构方案')

  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || '')
  const pasteShortcut = isMac ? '⌘ + V' : 'Ctrl + V'

  return (
    <div
      data-testid="external-ai-paste-demo-skeleton"
      className={cn(
        'flex flex-col items-center justify-center w-full',
        compact ? 'gap-3' : 'gap-5',
        className
      )}
    >
      {/* 模拟外部 AI 浏览器窗口 */}
      <div
        className={cn(
          'w-full rounded-2xl border border-border/70 bg-card shadow-sm overflow-hidden flex flex-col',
          compact ? 'max-w-[560px]' : 'max-w-[640px]'
        )}
      >
        {/* 浏览器顶栏 */}
        <div className="flex items-center gap-2 px-3.5 py-2 border-b border-border/60 bg-muted/40">
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="h-2.5 w-2.5 rounded-full bg-rose-400/70" />
            <span className="h-2.5 w-2.5 rounded-full bg-amber-400/70" />
            <span className="h-2.5 w-2.5 rounded-full bg-emerald-400/70" />
          </div>
          <div className="flex-1 flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-background/80 border border-border/50 text-[11px] text-muted-foreground min-w-0">
            <MaterialIcon icon="language" className="text-xs text-primary/70 shrink-0" />
            <span className="truncate">
              {selectedProviderName
                ? t('{name} · 外部 AI 对话窗口', { name: selectedProviderName })
                : t('已打开的外部 AI 网页对话窗口')}
            </span>
          </div>
        </div>

        {/* 对话内容骨架舞台 */}
        <div
          className={cn(
            'relative flex flex-col justify-between bg-background/60',
            compact ? 'p-3.5 gap-3 min-h-[188px]' : 'p-5 gap-4 min-h-[230px]'
          )}
        >
          <div className="space-y-3">
            {/* 1. 用户发出的提示词气泡（粘贴发送后出现） */}
            <div className="flex justify-end external-ai-demo-user-msg">
              <div className="max-w-[78%] rounded-2xl rounded-tr-sm bg-primary/12 border border-primary/25 px-3 py-2 space-y-1.5">
                <div className="flex items-center gap-1.5 text-[10px] font-semibold text-primary">
                  <MaterialIcon icon="content_paste" className="text-xs" />
                  <span>{t('已粘贴第 1 步复制的提示词')}</span>
                </div>
                <div className="h-2 w-40 rounded-full bg-primary/30" />
                <div className="h-2 w-28 rounded-full bg-primary/20" />
              </div>
            </div>

            {/* 2. 外部 AI 生成的回复骨架气泡 */}
            <div className="flex items-start gap-2.5 external-ai-demo-ai-reply">
              <div className="h-6 w-6 rounded-lg bg-emerald-500/15 border border-emerald-500/25 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0 mt-0.5">
                <MaterialIcon icon="auto_awesome" className="text-sm" />
              </div>
              <div className="flex-1 max-w-[82%] rounded-2xl rounded-tl-sm bg-muted/50 border border-border/60 px-3.5 py-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold text-foreground/80">
                    {t('外部 AI 回复的{result}', { result: resultLabel })}
                  </span>
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 text-[10px] font-semibold external-ai-demo-copy-badge">
                    <MaterialIcon icon="content_copy" className="text-[11px]" />
                    <span>{t('复制回复')}</span>
                  </span>
                </div>
                <div className="space-y-1.5">
                  <div className="h-2 w-4/5 rounded-full bg-foreground/15" />
                  <div className="h-2 w-3/5 rounded-full bg-foreground/12 ml-3" />
                  <div className="h-2 w-2/3 rounded-full bg-foreground/12 ml-3" />
                </div>
              </div>
            </div>
          </div>

          {/* 底部模拟输入框 + 粘贴快捷键徽标 + 发送按钮 */}
          <div className="relative rounded-xl border border-primary/35 bg-card px-3 py-2 flex items-center justify-between gap-2 shadow-xs">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-primary/15 text-primary font-mono text-[10px] font-bold shrink-0 external-ai-demo-paste-pill">
                <MaterialIcon icon="content_paste_go" className="text-xs" />
                <span>{pasteShortcut}</span>
              </span>
              <div className="flex-1 h-2.5 rounded-full bg-muted overflow-hidden">
                <div className="h-full rounded-full bg-primary/45 external-ai-demo-input-fill" />
              </div>
            </div>
            <div className="h-6 px-2.5 rounded-lg bg-primary text-primary-foreground text-[10px] font-semibold inline-flex items-center gap-1 shrink-0 external-ai-demo-send-btn">
              <span>{t('发送')}</span>
              <MaterialIcon icon="send" className="text-[11px]" />
            </div>
          </div>
        </div>
      </div>

      {/* 三步简明操作要点 */}
      <div
        className={cn(
          'w-full grid grid-cols-1 sm:grid-cols-3 gap-2.5',
          compact ? 'max-w-[560px]' : 'max-w-[640px]'
        )}
      >
        <div className="rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5 flex items-start gap-2">
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary text-[11px] font-bold">
            1
          </span>
          <div className="text-[11px] leading-relaxed text-muted-foreground">
            {t('切到外部 AI 网页，按 {shortcut} 粘贴提示词并发送', { shortcut: pasteShortcut })}
          </div>
        </div>
        <div className="rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5 flex items-start gap-2">
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary text-[11px] font-bold">
            2
          </span>
          <div className="text-[11px] leading-relaxed text-muted-foreground">
            {t('等待生成完整结果，也可继续对话补充你的偏好')}
          </div>
        </div>
        <div className="rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5 flex items-start gap-2">
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary text-[11px] font-bold">
            3
          </span>
          <div className="text-[11px] leading-relaxed text-muted-foreground">
            {t('复制 AI 的回复内容，然后点击「我已获得外部AI回复的结果」')}
          </div>
        </div>
      </div>
    </div>
  )
}
