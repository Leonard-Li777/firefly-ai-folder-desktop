/**
 * apps/desktop/src/electron/runtime-services/llm/task-specs/quality-score.ts
 *
 * 文件质量评分任务 TaskSpec (quality-score)
 * 规范依据：docs/specs/generative-engine-pocket-cpu-and-unified-abstraction-spec.md §4.3, §4.4
 */

import type { TaskSpec, FinishReason } from './types'
import { extractBalancedJsonObject, GenerativeEngineMode, loadPromptParagraph } from '@firefly/shared'
import { i18nScope, t } from '@app/languages'

export interface QualityScoreInput {
  fileName: string
  contentSnippet?: string
  metrics?: Record<string, unknown>
}

export interface QualityScoreOutput {
  score: number // 1..5
  reason?: string
}

export const qualityScoreTaskSpec: TaskSpec<QualityScoreInput, QualityScoreOutput> = {
  taskId: 'quality-score',
  allowedModes: ['cpu', 'local', 'cloud'],

  async systemPrompt(mode: GenerativeEngineMode): Promise<string> {
    const lang = i18nScope.activeLanguage || 'zh-CN'
    const id =
      mode === 'cpu' ? 'task-spec-quality-score-system-cpu' : 'task-spec-quality-score-system'
    return (await loadPromptParagraph(id, lang)) || ''
  },

  async userPrompt(_mode: GenerativeEngineMode, input: QualityScoreInput): Promise<string> {
    const lang = i18nScope.activeLanguage || 'zh-CN'
    const contentSnippetLine = input.contentSnippet
      ? `${t('正文摘要')}: ${input.contentSnippet.slice(0, 300)}`
      : ''
    return (
      (
        await loadPromptParagraph('task-spec-quality-score-user', lang, {
          fileName: input.fileName,
          contentSnippetLine
        })
      )?.trim() || ''
    )
  },

  async postValidate(rawOutput: string, finishReason: FinishReason): Promise<QualityScoreOutput> {
    if (finishReason === 'length') {
      throw new Error('质量评分生成被长度截断 (finishReason=length)')
    }

    const extracted = extractBalancedJsonObject<{ score?: number | string; reason?: string }>(
      rawOutput
    )
    if (!extracted.success) {
      throw new Error(`无法从输出中提取合法评分 JSON: ${extracted.error}`)
    }

    const rawScore = Number(extracted.data?.score)
    if (isNaN(rawScore) || !Number.isInteger(rawScore) || rawScore < 1 || rawScore > 5) {
      throw new Error(`评分必须为 1 到 5 之间的整数，实际得到: ${extracted.data?.score}`)
    }

    return {
      score: rawScore,
      reason: extracted.data?.reason
    }
  }
}
