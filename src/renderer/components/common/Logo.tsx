import React from 'react'
import { MaterialIcon } from '../../lib/utils'
import { t } from '@app/languages'
import { isSearchFreeEdition } from '@shared/edition'

export const Logo = () => {
  const isSearchFree = isSearchFreeEdition()
  return (
    <div className="flex items-center space-x-2 flex-shrink-0">
      <MaterialIcon icon="folder_special" className="text-primary text-2xl" />
      <span className="text-base font-semibold text-foreground dark:text-foreground">
        {isSearchFree ? t('萤核千寻') : t('萤核智能文件夹')}
        <span className="ml-1 text-xs font-normal opacity-60">v{__APP_VERSION__}</span>
      </span>
    </div>
  )
}
