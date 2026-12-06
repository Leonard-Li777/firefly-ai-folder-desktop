/**
 * apps/desktop/src/electron/runtime-services/llm/task-specs/short-name.ts
 *
 * 智能文件名提炼任务 TaskSpec (short-name)
 * 规范依据：docs/specs/generative-engine-pocket-cpu-and-unified-abstraction-spec.md §4.3, §4.4
 */

import type { TaskSpec, FinishReason } from './types'
import {
  extractBalancedJsonObject,
  sanitizeFileNameStrict,
  GenerativeEngineMode,
  loadPromptParagraph
} from '@firefly/shared'
import { i18nScope, t } from '@app/languages'

export interface ShortNameInput {
  originalName: string
  extension?: string
  contentSnippet?: string
  tags?: string[]
}

export interface ShortNameOutput {
  name: string
  reason?: string
}

export const shortNameTaskSpec: TaskSpec<ShortNameInput, ShortNameOutput> = {
  taskId: 'short-name',
  allowedModes: ['cpu', 'local', 'cloud'],

  async systemPrompt(mode: GenerativeEngineMode): Promise<string> {
    const lang = i18nScope.activeLanguage || 'zh-CN'
    const id = mode === 'cpu' ? 'task-spec-short-name-system-cpu' : 'task-spec-short-name-system'
    return (await loadPromptParagraph(id, lang)) || ''
  },

  async userPrompt(_mode: GenerativeEngineMode, input: ShortNameInput): Promise<string> {
    const lang = i18nScope.activeLanguage || 'zh-CN'
    const extra: string[] = []
    if (input.extension) extra.push(`${t('格式扩展名')}: ${input.extension}`)
    if (input.tags && input.tags.length > 0) extra.push(`${t('语义标签')}: ${input.tags.join(', ')}`)
    if (input.contentSnippet) extra.push(`${t('正文摘要')}: ${input.contentSnippet.slice(0, 300)}`)
    return (
      (
        await loadPromptParagraph('task-spec-short-name-user', lang, {
          originalName: input.originalName,
          extraLines: extra.join('\n')
        })
      )?.trim() || ''
    )
  },

  async postValidate(rawOutput: string, finishReason: FinishReason): Promise<ShortNameOutput> {
    if (finishReason === 'length') {
      throw new Error('文件名生成被长度截断 (finishReason=length)')
    }

    const extracted = extractBalancedJsonObject<{ name?: string; reason?: string }>(rawOutput)
    if (!extracted.success || !extracted.data?.name) {
      throw new Error(`无法从输出中提取合法的文件名 JSON: ${extracted.error || 'name 缺失'}`)
    }

    // 执行严格 8 步安全净化管线
    const cleanName = sanitizeFileNameStrict(extracted.data.name, { finishReason })
    return {
      name: cleanName,
      reason: extracted.data.reason
    }
  }
}
