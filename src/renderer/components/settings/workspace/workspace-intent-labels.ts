import type { WorkspaceConfigIntent } from '@firefly/types'
import { t } from '@app/languages'

/**
 * 获取场景意图的本地化友好展示名 (严格遵守 AGENTS.md Egress 阶段反查展示名铁律)
 * 抽离自 WorkspaceConfigPanel.tsx，避免 BasicAIEngineTab / ContentExtractionTab 因纯函数连带静态拉入整个面板组件。
 */
export function getIntentDisplayName(intent?: WorkspaceConfigIntent | string | null): string {
  switch (intent) {
    case 'fast_archive':
      return t('极速整理与文档')
    case 'visual_gallery':
      return t('创意图库与设计')
    case 'footage_studio':
      return t('影视与剪辑素材')
    case 'chaotic_inbox':
      return t('桌面与下载混合')
    case 'custom':
      return t('深度自定义')
    default:
      return t('未指定')
  }
}
