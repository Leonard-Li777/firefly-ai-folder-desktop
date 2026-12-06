/**
 * apps/desktop/src/electron/runtime-services/llm/task-specs/tag.ts
 *
 * 语义打标任务 TaskSpec (tag)
 * 规范依据：docs/specs/generative-engine-pocket-cpu-and-unified-abstraction-spec.md §4.3, §4.4
 * 必须遵守 controlled-concepts-guide.md G1/G2 准入门禁
 */

import type { TaskSpec, FinishReason } from './types'
import {
  extractBalancedJsonObject,
  isCandidateWordAdmissible,
  isControlledConcept,
  concept,
  GenerativeEngineMode,
  loadPromptParagraph
} from '@firefly/shared'
import { i18nScope, t } from '@app/languages'

export interface TagTaskInput {
  fileName: string
  contentSnippet?: string
  existingTags?: string[]
}

export interface TagItem {
  tag: string
  code: string
  isControlled: boolean
}

export interface TagTaskOutput {
  tags: string[]
  conceptCodes: string[]
  items?: TagItem[]
}

export const tagTaskSpec: TaskSpec<TagTaskInput, TagTaskOutput> = {
  taskId: 'tag',
  allowedModes: ['cpu', 'local', 'cloud'],

  async systemPrompt(mode: GenerativeEngineMode): Promise<string> {
    const lang = i18nScope.activeLanguage || 'zh-CN'
    const id = mode === 'cpu' ? 'task-spec-tag-system-cpu' : 'task-spec-tag-system'
    return (await loadPromptParagraph(id, lang)) || ''
  },

  async userPrompt(_mode: GenerativeEngineMode, input: TagTaskInput): Promise<string> {
    const lang = i18nScope.activeLanguage || 'zh-CN'
    const contentSnippetLine = input.contentSnippet
      ? `${t('正文摘要')}: ${input.contentSnippet.slice(0, 400)}`
      : ''
    return (
      (
        await loadPromptParagraph('task-spec-tag-user', lang, {
          fileName: input.fileName,
          contentSnippetLine
        })
      )?.trim() || ''
    )
  },

  async postValidate(rawOutput: string, finishReason: FinishReason): Promise<TagTaskOutput> {
    if (finishReason === 'length') {
      throw new Error('标签生成被长度截断 (finishReason=length)')
    }

    const extracted = extractBalancedJsonObject<{ tags?: string[] }>(rawOutput)
    if (!extracted.success || !Array.isArray(extracted.data?.tags)) {
      throw new Error(`无法从输出中提取合法标签列表: ${extracted.error || 'tags 缺失'}`)
    }

    // 强制执行 controlled-concepts-guide.md G1/G2 准入把关与过滤，并映射为受控本体码
    const admittedTags: string[] = []
    const conceptCodes: string[] = []
    const items: TagItem[] = []

    for (const rawTag of extracted.data.tags) {
      if (typeof rawTag !== 'string') continue
      const tag = rawTag.trim()
      if (!tag) continue

      // G1/G2 准入校验：拦截停用词、坏码位、未受控虚词与非实体短语
      const check = isCandidateWordAdmissible(tag)
      if (check.admissible) {
        admittedTags.push(tag)
        const isControlled = isControlledConcept(tag)
        const code = isControlled ? concept(tag as any) : `_ext.${tag.replace(/[\s\t\n]+/g, '_')}`
        conceptCodes.push(code)
        items.push({ tag, code, isControlled })
      }
    }

    return {
      tags: admittedTags,
      conceptCodes,
      items
    }
  }
}
