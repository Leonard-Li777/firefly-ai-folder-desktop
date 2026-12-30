import React from 'react'
import { t } from '@app/languages'
import { getEditionPolicy } from '../../../shared/edition/index'
import {
  resolveFullEditionWebsiteUrl,
  shouldShowBilingualSubtitleHint
} from '../../../shared/full-edition-url'
import { getAppRegion } from '../../lib/app-region'

export interface BilingualSubtitleHintProps {
  videoLanguage?: string | null
  uiLanguage?: string | null
  onOpenExternal?: (url: string) => void
  className?: string
}

export const BilingualSubtitleHint: React.FC<BilingualSubtitleHintProps> = ({
  videoLanguage,
  uiLanguage,
  onOpenExternal,
  className
}) => {
  const upgradeSlot = getEditionPolicy().resolveUpgradeSlot('video_bilingual_subtitle')
  if (!upgradeSlot) return null
  if (!shouldShowBilingualSubtitleHint(videoLanguage, uiLanguage)) return null

  const targetUrl = resolveFullEditionWebsiteUrl({
    region: getAppRegion(),
    utmMedium: upgradeSlot.utmMedium
  })

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (onOpenExternal) {
      e.preventDefault()
      onOpenExternal(targetUrl)
    }
  }

  return (
    <a
      href={targetUrl}
      target="_blank"
      rel="noopener noreferrer"
      onClick={handleClick}
      data-testid="bilingual-subtitle-hint"
      className={
        className ??
        'inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground underline-offset-4 hover:underline transition-colors'
      }
    >
      <span>{t('萤核智能文件夹支持双语字幕')} ↗</span>
    </a>
  )
}
