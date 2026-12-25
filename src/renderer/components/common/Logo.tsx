import React from 'react'
import { MaterialIcon } from '../../lib/utils'
import { t } from '@app/languages'
import { getEditionPolicy } from '@shared/edition/index'

export const Logo = () => {
  const hasOrganize = getEditionPolicy().hasCapability('organize')
  return (
    <div className="flex items-center space-x-2 flex-shrink-0">
      <MaterialIcon icon="folder_special" className="text-primary text-2xl" />
      <span className="text-base font-semibold text-foreground dark:text-foreground">
        {hasOrganize ? t('萤核智能文件夹') : t('萤核千寻')}
        <span className="ml-1 text-xs font-normal opacity-60">v{__APP_VERSION__}</span>
      </span>
    </div>
  )
}
