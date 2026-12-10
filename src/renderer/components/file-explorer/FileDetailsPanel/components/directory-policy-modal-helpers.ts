import type {
  DirectoryPolicyFieldErrorCode,
  DirectoryPolicyParseResult,
  DirectoryPolicyRulePack,
  DirectoryProfileView
} from '@firefly/types'

export type PolicyFieldSelection = {
  namingPattern: boolean
  namingTemplate: boolean
  analysisStrategy: boolean
}

export function buildSelectedPolicyPack(
  parseResult: DirectoryPolicyParseResult | null,
  selected: PolicyFieldSelection
): DirectoryPolicyRulePack | null {
  if (!parseResult || parseResult.parseError) return null
  const pack: DirectoryPolicyRulePack = {}
  if (selected.namingPattern && parseResult.fields.namingPattern.valid) {
    pack.namingPattern = parseResult.fields.namingPattern.value
  }
  if (selected.namingTemplate && parseResult.fields.namingTemplate.valid) {
    pack.namingTemplate = parseResult.fields.namingTemplate.value
  }
  if (selected.analysisStrategy && parseResult.fields.analysisStrategy.valid) {
    pack.analysisStrategy = parseResult.fields.analysisStrategy.value
  }
  return pack.namingPattern || pack.namingTemplate || pack.analysisStrategy ? pack : null
}

export type TranslateFn = (key: string, params?: Record<string, any>) => string

export interface EngineErrorState {
  message: string
  showSettings?: boolean
}

export function createFallbackProfileView(dirPath: string): DirectoryProfileView {
  return {
    directoryPath: dirPath,
    phase: 'cold_start',
    dataSource: 'probe',
    isSampled: true,
    totalFileCount: 0,
    analyzedFileCount: 0,
    fileTypeDistribution: {},
    topTags: [],
    updatedAt: new Date().toISOString()
  }
}

export function renderLocalSamplePreview(
  template: string,
  sampleCoreName: string,
  labels: { author: string; tag: string; meta: string },
  ext = 'pdf'
): { name: string; tooLong: boolean } {
  const now = new Date()
  const ymd = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const rendered = template
    .replace(/\{SMART_NAME\}/g, sampleCoreName)
    .replace(/\{ORIG_NAME\}/g, sampleCoreName)
    .replace(/\{EXT\}/g, ext)
    .replace(/\{MOD:[^}]+\}/g, ymd)
    .replace(/\{CRE:[^}]+\}/g, ymd)
    .replace(/\{SEQ(?::\d+)?\}/g, '001')
    .replace(/\{SIZE\}/g, '1.2MB')
    .replace(/\{AUTHOR\}/g, labels.author)
    .replace(/\{LANG\}/g, 'zh')
    .replace(/\{QUALITY_SCORE\}/g, '9')
    .replace(/\{TAG:[^}]+\}/g, labels.tag)
    .replace(/\{META:[^}]+\}/g, labels.meta)
  const finalName = rendered.toLowerCase().endsWith(`.${ext}`) ? rendered : `${rendered}.${ext}`
  return { name: finalName, tooLong: Array.from(finalName).length > 120 }
}

export function formatPolicyFieldError(
  t: TranslateFn,
  code?: DirectoryPolicyFieldErrorCode
): string {
  switch (code) {
    case 'INVALID_NAMING_PATTERN':
      return t('命名格式不符合规范，请检查非法字符、括号闭合或首尾分隔符')
    case 'PATTERN_TOO_LONG':
      return t('命名格式长度不能超过 200 字')
    case 'TEMPLATE_MISSING_CORE':
      return t('附加属性模板必须包含核心文件名占位符')
    case 'TEMPLATE_ILLEGAL_LITERAL':
      return t('附加属性模板包含系统不允许的文件名字符或保留词')
    case 'INVALID_TEMPLATE_PLACEHOLDER':
      return t('包含不支持的占位符写法')
    case 'TEMPLATE_UNKNOWN_TAG_DIMENSION':
      return t('附加属性模板中的维度标签未匹配到系统受控编码')
    case 'TEMPLATE_TOO_LONG':
      return t('附加属性模板过长或占位符过多')
    case 'STRATEGY_FORBIDDEN_PATTERN':
      return t('分析重点包含不允许的控制格式，请改用纯自然语言描述')
    case 'STRATEGY_TOO_LONG':
      return t('分析重点不能超过 200 字')
    default:
      return t('该字段格式不符合要求')
  }
}

export function mapPolicyEngineError(t: TranslateFn, errorCode?: string): EngineErrorState {
  switch (errorCode) {
    case 'MODE_NOT_SUPPORTED':
      return {
        message: t('当前未开启生成式引擎（处于标准分析模式），请在设置中开启或切到外部助手。'),
        showSettings: true
      }
    case 'ENGINE_UNAVAILABLE':
      return {
        message: t('未检测到已就绪的生成式引擎，请检查本地引擎或云端模型配置，或切到外部助手。'),
        showSettings: true
      }
    case 'ENGINE_BUSY':
      return { message: t('文件分析队列正在使用本机算力，可稍后再试或一键切到外部助手。') }
    case 'GENERATION_ABORTED':
      return { message: t('已取消本次生成。') }
    case 'GENERATION_TIMEOUT':
      return { message: t('引擎生成超时，可重试或切到外部助手。') }
    case 'VALIDATION_FAILED':
      return { message: t('生成结果未通过格式校验，建议重试或切到外部助手。') }
    default:
      return {
        message: t('生成式引擎调用出错，请检查引擎状态或切到外部助手。'),
        showSettings: true
      }
  }
}
