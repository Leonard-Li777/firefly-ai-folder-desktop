export interface ExternalAiProvider {
  id: string
  name: string
  desc: string
  url: string
  icon: string
  /** 默认展示的推荐服务商 */
  recommended?: boolean
  /** 支持免登录直接对话 */
  noLogin?: boolean
}

/** 目录规则弹窗空间紧凑：默认展示前 4 个推荐服务商 */
export const DEFAULT_MODAL_VISIBLE_EXTERNAL_AI_COUNT = 4
/** 整理页空间较宽裕：默认展示前 6 个常用服务商（含 Claude、Gemini 与免登录入口） */
export const DEFAULT_PAGE_VISIBLE_EXTERNAL_AI_COUNT = 6

/**
 * 外部 AI 助手统一入口配置（无厂商前缀；前 4 个为默认推荐项，其余点击「更多」展开）
 */
export function getExternalAiProviders(t: (key: string) => string): ExternalAiProvider[] {
  return [
    {
      id: 'doubao',
      name: t('豆包'),
      desc: t('国内直连，响应迅速'),
      url: 'https://www.doubao.com/chat/',
      icon: 'smart_toy',
      recommended: true
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      desc: t('深度推理，层次清晰'),
      url: 'https://chat.deepseek.com/',
      icon: 'psychology',
      recommended: true
    },
    {
      id: 'chatgpt',
      name: 'ChatGPT',
      desc: t('支持访客免登录直接对话'),
      url: 'https://chatgpt.com/',
      icon: 'bolt',
      recommended: true,
      noLogin: true
    },
    {
      id: 'duck-ai',
      name: 'Duck.ai',
      desc: t('匿名免登录，内置 Claude / GPT'),
      url: 'https://duck.ai/',
      icon: 'shield',
      recommended: true,
      noLogin: true
    },
    {
      id: 'claude',
      name: 'Claude',
      desc: t('结构化规划与逻辑极佳'),
      url: 'https://claude.ai/',
      icon: 'auto_stories'
    },
    {
      id: 'gemini',
      name: 'Gemini',
      desc: t('长文本理解与多维归纳'),
      url: 'https://gemini.google.com/',
      icon: 'auto_awesome'
    },
    {
      id: 'perplexity',
      name: 'Perplexity',
      desc: t('免登录直接问答，联网推理'),
      url: 'https://www.perplexity.ai/',
      icon: 'travel_explore',
      noLogin: true
    },
    {
      id: 'kimi',
      name: 'Kimi',
      desc: t('超长上下文，擅长批量文件'),
      url: 'https://kimi.moonshot.cn/',
      icon: 'description'
    },
    {
      id: 'qwen',
      name: t('千问'),
      desc: t('中文理解全面，免费易用'),
      url: 'https://chat.qwen.ai/',
      icon: 'forum'
    },
    {
      id: 'yuanbao',
      name: t('元宝'),
      desc: t('国内直连，支持双模型切换'),
      url: 'https://yuanbao.tencent.com/',
      icon: 'chat'
    }
  ]
}
