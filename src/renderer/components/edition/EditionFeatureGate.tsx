import React from 'react'
import type { EditionCapabilityId } from '../../../shared/edition/index'
import { cn } from '../../lib/utils'
import { useEditionCapability } from './useEditionCapability'

export type EditionFeatureGateMode = 'hide' | 'disable'

export interface EditionFeatureGateProps {
  /** 要门控的能力 ID（来自 edition-manifest.json capabilities） */
  capability: EditionCapabilityId
  /**
   * 门控模式：
   * - `hide`（默认）：不挂载 children，确保零 useEffect / 零 IPC 副作用，仅渲染 `fallback ?? null`
   * - `disable`：仅用于无挂载副作用的纯展示/按钮控件，添加禁用态样式与 `aria-disabled="true"`
   */
  mode?: EditionFeatureGateMode
  /** 在 `mode="hide"` 且无能力时渲染的替代内容（例如 `<EditionUpgradeLink />`） */
  fallback?: React.ReactNode
  /** 仅在 `mode="disable"` 外层包装容器上附加的类名 */
  className?: string
  children: React.ReactNode
}

export const EditionFeatureGate: React.FC<EditionFeatureGateProps> = ({
  capability,
  mode = 'hide',
  fallback = null,
  className,
  children
}) => {
  const allowed = useEditionCapability(capability)

  if (allowed) {
    return <>{children}</>
  }

  if (mode === 'disable') {
    return (
      <div
        aria-disabled="true"
        data-edition-gated="disabled"
        data-edition-capability={capability}
        className={cn('pointer-events-none opacity-50 select-none', className)}
      >
        {children}
      </div>
    )
  }

  return <>{fallback}</>
}
