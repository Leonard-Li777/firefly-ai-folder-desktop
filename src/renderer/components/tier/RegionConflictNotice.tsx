/**
 * 跨区误装冲突友好提示条（Ticket 04 / Spec v1.7）
 *
 * 当安装包默认区域与当前网络/时区明显不一致且允许在登录前切换时展示，
 * 严禁暴露 app_env.json、RegionProbe 等内部工程术语，所有文案均为静态 t('...') 字面量。
 */

import React from 'react'
import { Globe2 } from 'lucide-react'
import { useVoerkaI18n } from '@voerkai18n/react'
import { i18nScope } from '@app/languages'
import type { AppRegion } from '../../lib/app-region'

export interface RegionConflictNoticeProps {
  visible: boolean
  suggestedRegion?: AppRegion | null
  className?: string
}

export const RegionConflictNotice: React.FC<RegionConflictNoticeProps> = ({
  visible,
  suggestedRegion,
  className = ''
}) => {
  const { t } = useVoerkaI18n(i18nScope)

  if (!visible) return null

  const message =
    suggestedRegion === 'intl'
      ? t(
          '检测到您当前网络与时区更适合使用国际版。若下载错了安装包，可直接在上方切换至国际版账号登录。'
        )
      : suggestedRegion === 'cn'
        ? t(
            '检测到您当前网络与时区更适合使用中国大陆版。若下载错了安装包，可直接在上方切换至中国大陆版账号登录。'
          )
        : t('检测到当前网络环境与当前版本区域不一致，您可在上方切换版本后再登录。')

  return (
    <div
      role="status"
      data-testid="region-conflict-notice"
      className={`flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-amber-900 dark:text-amber-200 ${className}`.trim()}
    >
      <Globe2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
      <span>{message}</span>
    </div>
  )
}
