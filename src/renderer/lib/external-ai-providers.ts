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

/**
 * 外部 AI 助手统一入口配置（无厂商前缀；优先展示国内与海外免登录可用入口）
 */
export function getExternalAiProviders(t: (key: string) => string): ExternalAiProvider[] {
  return [
    {
      id: 'qwen',
      name: t('千问'),
      desc: t('国内直连，支持游客免登录直接对话'),
      url: 'https://chat.qwen.ai/',
      icon: 'forum',
      recommended: true,
      noLogin: true
    },
    {
      id: 'metaso',
      name: t('秘塔 AI'),
      desc: t('国内直连免登录，结构化归纳强'),
      url: 'https://metaso.cn/',
      icon: 'manage_search',
      recommended: true,
      noLogin: true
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
      id: 'copilot',
      name: 'Copilot',
      desc: t('微软官方，免登录浏览器直接对话'),
      url: 'https://copilot.microsoft.com/',
      icon: 'assistant',
      noLogin: true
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
      id: 'grok',
      name: 'Grok',
      desc: t('支持免登录直接提问'),
      url: 'https://grok.com/',
      icon: 'rocket_launch',
      noLogin: true
    },
    {
      id: 'doubao',
      name: t('豆包'),
      desc: t('国内直连，响应迅速'),
      url: 'https://www.doubao.com/chat/',
      icon: 'smart_toy'
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      desc: t('深度推理，层次清晰'),
      url: 'https://chat.deepseek.com/',
      icon: 'psychology'
    },
    {
      id: 'kimi',
      name: 'Kimi',
      desc: t('超长上下文，擅长批量文件'),
      url: 'https://kimi.moonshot.cn/',
      icon: 'description'
    },
    {
      id: 'yuanbao',
      name: t('元宝'),
      desc: t('国内直连，支持双模型切换'),
      url: 'https://yuanbao.tencent.com/',
      icon: 'chat'
    },
    {
      id: 'nano-ai',
      name: t('纳米 AI'),
      desc: t('国内直连，多模型搜索问答'),
      url: 'https://www.n.cn/',
      icon: 'hub'
    },
    {
      id: 'z-ai',
      name: t('智谱 Z.ai'),
      desc: t('智谱 GLM 大模型对话平台'),
      url: 'https://chat.z.ai/',
      icon: 'memory'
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
    }
  ]
}
