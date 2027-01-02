import {
  resetTooltipDismissed,
  type PersistentTooltipPosition
} from '../components/common/PersistentTooltip'

/** 单个序号引导徽标配置 */
export interface OnboardingBadgeConfig {
  readonly id: string
  readonly step: number
  /** 可选自定义展示符号（如 '★'），不传时默认展示 step 数字 */
  readonly badgeText?: string
  readonly position: PersistentTooltipPosition
  readonly zIndexClassName?: string
  readonly allowInSearchOverlay?: boolean
}

/**
 * 全站 10 个核心页面共 35 处持久序号引导注册表（SSOT）
 * - 统一收口 ID、固定流程序号、指向方向及叠层配置，防止跨页 ID 碰撞或步序漂移
 */
export const ONBOARDING_BADGES = {
  // 1. 真实目录页（3 处）
  REAL_DIR_AI_FILL: {
    id: 'badge-real-dir-ai-fill',
    step: 1,
    position: 'left'
  },
  REAL_DIR_SELECT_ALL: {
    id: 'badge-real-dir-select-all',
    step: 2,
    position: 'bottom'
  },
  REAL_DIR_BATCH_ANALYZE: {
    id: 'badge-real-dir-batch-analyze',
    step: 3,
    position: 'bottom'
  },

  // 2. 已分析页面（12 处）
  ANALYZED_VIEW_SETTINGS_TRIGGER: {
    id: 'badge-analyzed-view-settings-trigger',
    step: 1,
    position: 'bottom'
  },
  ANALYZED_VIEW_SETTINGS_SCALE: {
    id: 'badge-analyzed-view-settings-scale',
    step: 2,
    position: 'left',
    zIndexClassName: 'z-[10000]'
  },
  ANALYZED_VIEW_SETTINGS_GROUP: {
    id: 'badge-analyzed-view-settings-group',
    step: 3,
    position: 'left',
    zIndexClassName: 'z-[10000]'
  },
  ANALYZED_QUEUE_CLOSE: {
    id: 'badge-analyzed-queue-close',
    step: 4,
    position: 'left',
    zIndexClassName: 'z-[60]'
  },
  ANALYZED_QUEUE_FOOTER: {
    id: 'badge-analyzed-queue-footer',
    step: 5,
    position: 'top',
    zIndexClassName: 'z-[40]'
  },
  ANALYZED_HEADER_SEARCH: {
    id: 'badge-analyzed-header-search',
    step: 6,
    position: 'bottom'
  },
  ANALYZED_METRICS_SUMMARY_TAB: {
    id: 'badge-analyzed-metrics-summary-tab',
    step: 7,
    position: 'top'
  },
  ANALYZED_METRICS_SUMMARY_TTS: {
    id: 'badge-analyzed-metrics-summary-tts',
    step: 8,
    position: 'left'
  },
  ANALYZED_VIDEO_TIMELINE_TAGS_TAB: {
    id: 'badge-analyzed-video-timeline-tags-tab',
    step: 9,
    position: 'top'
  },
  ANALYZED_VIDEO_TIMELINE_ALL_TAGS: {
    id: 'badge-analyzed-video-timeline-all-tags',
    step: 10,
    position: 'top'
  },
  ANALYZED_VIDEO_TIMELINE_AV_TAB: {
    id: 'badge-analyzed-video-timeline-av-tab',
    step: 11,
    position: 'top'
  },
  ANALYZED_VIDEO_TIMELINE_FULLTEXT: {
    id: 'badge-analyzed-video-timeline-fulltext',
    step: 12,
    position: 'top'
  },

  // 3. 搜索页面（1 处）
  SEARCH_SIMILARITY_SLIDER: {
    id: 'badge-search-similarity-slider',
    step: 1,
    position: 'bottom',
    zIndexClassName: 'z-[40]',
    allowInSearchOverlay: true
  },

  // 4. 批量更名页面（1 处）
  BATCH_RENAME_POOL_ALL: {
    id: 'badge-batch-rename-pool-all',
    step: 1,
    position: 'top'
  },

  // 5. 批量标签页面（1 处）
  BATCH_TAG_FIRST_FILE: {
    id: 'badge-batch-tag-first-file',
    step: 1,
    position: 'bottom'
  },

  // 6. 批量清理页面（1 处）
  BATCH_DUPLICATE_SIMILARITY: {
    id: 'badge-batch-duplicate-similarity',
    step: 1,
    position: 'top'
  },

  // 7. 智能聚类页面（3 处）
  SMART_CLUSTER_SIMILARITY: {
    id: 'badge-smart-cluster-similarity',
    step: 1,
    position: 'top'
  },
  SMART_CLUSTER_POLISH_NAMES: {
    id: 'badge-smart-cluster-polish-names',
    step: 2,
    position: 'bottom'
  },
  SMART_CLUSTER_SAVE_VDIR: {
    id: 'badge-smart-cluster-save-vdir',
    step: 3,
    position: 'bottom'
  },

  // 8. 整理页面（Mode Select 2 处 + External AI Stage 3 处 + Structure Stage 1 处 + Done Stage 3 处）
  ORGANIZE_MODE_SELECT_SIDEBAR_TOGGLE: {
    id: 'badge-organize-mode-select-sidebar-toggle',
    step: 1,
    badgeText: '★',
    position: 'right'
  },
  ORGANIZE_MODE_SELECT_BACK: {
    id: 'badge-organize-mode-select-back',
    step: 1,
    badgeText: '★',
    position: 'bottom'
  },
  ORGANIZE_EXTERNAL_AI_COPY_PROMPT: {
    id: 'badge-organize-external-ai-copy-prompt',
    step: 1,
    position: 'bottom'
  },
  ORGANIZE_EXTERNAL_AI_GOT_REPLY: {
    id: 'badge-organize-external-ai-got-reply',
    step: 2,
    position: 'bottom'
  },
  ORGANIZE_EXTERNAL_AI_SUBMIT_TREE: {
    id: 'badge-organize-external-ai-submit-tree',
    step: 3,
    position: 'bottom'
  },
  ORGANIZE_STRUCTURE_START_ORGANIZE: {
    id: 'badge-organize-structure-start-organize',
    step: 1,
    position: 'bottom'
  },
  ORGANIZE_DONE_THRESHOLD: {
    id: 'badge-organize-done-threshold',
    step: 1,
    position: 'top'
  },
  ORGANIZE_DONE_DEEP_RESCUE: {
    id: 'badge-organize-done-deep-rescue',
    step: 2,
    position: 'top'
  },
  ORGANIZE_DONE_SAVE_VDIR: {
    id: 'badge-organize-done-save-vdir',
    step: 3,
    position: 'bottom'
  },

  // 9. 虚拟目录页面（3 处）
  VDIR_LIST_ITEM_MENU: {
    id: 'badge-vdir-list-item-menu',
    step: 1,
    badgeText: '★',
    position: 'right'
  },
  VDIR_HEADER_LAYOUT: {
    id: 'badge-vdir-header-layout',
    step: 2,
    badgeText: '★',
    position: 'bottom'
  },
  VDIR_DIMENSION_TAB: {
    id: 'badge-vdir-dimension-tab',
    step: 3,
    badgeText: '★',
    position: 'bottom'
  },

  // 10. 导出页面（1 处）
  EXPORT_DIMENSION_TAB: {
    id: 'badge-export-dimension-tab',
    step: 1,
    badgeText: '★',
    position: 'bottom'
  }
} as const satisfies Record<string, OnboardingBadgeConfig>

export type OnboardingBadgeKey = keyof typeof ONBOARDING_BADGES

/** 重置全部 35 处序号引导的已读状态并通知同窗口重绘 */
export function resetAllOnboardingBadges(): void {
  Object.values(ONBOARDING_BADGES).forEach(badge => {
    resetTooltipDismissed(badge.id)
  })
}
