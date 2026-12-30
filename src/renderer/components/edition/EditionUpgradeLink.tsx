import React from 'react'
import i18nScope, { t } from '@app/languages'
import { getEditionPolicy, type EditionUpgradeSlotId } from '../../../shared/edition/index'
import { resolveFullEditionWebsiteUrl } from '../../../shared/full-edition-url'
import { openExternalLink } from '../../lib/external-link'
import { getAppRegion } from '../../lib/app-region'
import { resolveDevMarketingUrl } from '../../lib/marketing-link'
import { cn } from '../../lib/utils'

export type EditionUpgradeLinkVariant = 'muted-inline' | 'banner' | 'toolbar-title'

export interface EditionUpgradeLinkProps {
  /** 清单中声明的升级槽位 ID（`edition-manifest.json::upgradeSlots`） */
  slot: EditionUpgradeSlotId
  /** 视觉呈现形态：克制轻量，绝不弹窗或阻断操作 */
  variant?: EditionUpgradeLinkVariant
  /** 可选自定义文案，默认使用清单中的 `i18nKey` 经 `t()` 翻译 */
  label?: React.ReactNode
  className?: string
  'data-testid'?: string
  children?: React.ReactNode
}

/**
 * 静态字面量 i18n 映射（严禁对变量调用 `t(slotConfig.i18nKey)`，保障 voerkai18n 构建期 AST 提取）
 */
function resolveSlotDefaultLabel(slot: EditionUpgradeSlotId): string {
  switch (slot) {
    case 'workspace_more_directories':
      return t('更多目录管理与多工作区请体验完整版')
    case 'file_list_batch_organize':
      return t('批量智能整理与虚拟目录请体验完整版')
    case 'preview_fine_grained_nsfw':
      return t('更多精细敏感内容分级标签请体验完整版')
    case 'video_bilingual_subtitle':
      return t('双语字幕翻译请体验完整版')
    case 'about_dialog_full_edition':
      return t('了解萤核智能文件夹完整版')
    case 'settings_compare_full_edition':
      return t('对比完整版全部能力')
  }
}

/**
 * 统一跨版本官网升级引导槽位：
 * - `full` 版：`resolveUpgradeSlot(slot)` 恒返回 `null`，本组件零渲染；
 * - `search_free` 版：拼接 `utmMedium` + `locale`，并经 `resolveDevMarketingUrl` 处理后由外部浏览器打开。
 */
export const EditionUpgradeLink: React.FC<EditionUpgradeLinkProps> = ({
  slot,
  variant = 'muted-inline',
  label,
  className,
  'data-testid': testId,
  children
}) => {
  const slotConfig = getEditionPolicy().resolveUpgradeSlot(slot)
  if (!slotConfig) {
    return null
  }

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation()
    const locale = i18nScope?.activeLanguage || undefined
    const rawUrl = resolveFullEditionWebsiteUrl({
      region: getAppRegion(),
      utmMedium: slotConfig.utmMedium,
      locale
    })
    const finalUrl = resolveDevMarketingUrl(new URL(rawUrl)).toString()
    void openExternalLink(finalUrl)
  }

  const displayText = children ?? label ?? resolveSlotDefaultLabel(slot)

  if (variant === 'banner') {
    return (
      <div
        data-upgrade-slot={slot}
        data-testid={testId}
        className={cn(
          'flex items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground',
          className
        )}
      >
        <span className="truncate">{displayText}</span>
        <button
          type="button"
          onClick={handleClick}
          className="shrink-0 font-medium text-primary hover:underline cursor-pointer"
        >
          {t('了解完整版')}
        </button>
      </div>
    )
  }

  if (variant === 'toolbar-title') {
    return (
      <button
        type="button"
        onClick={handleClick}
        data-upgrade-slot={slot}
        data-testid={testId}
        className={cn(
          'inline-flex items-center gap-1 text-[11px] text-muted-foreground/80 hover:text-foreground transition-colors cursor-pointer',
          className
        )}
      >
        {displayText}
      </button>
    )
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      data-upgrade-slot={slot}
      data-testid={testId}
      className={cn(
        'inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground underline-offset-2 hover:underline transition-colors cursor-pointer',
        className
      )}
    >
      {displayText}
    </button>
  )
}
