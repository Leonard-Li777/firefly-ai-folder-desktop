/**
 * apps/desktop/src/electron/runtime-services/llm/task-specs/directory-plan.ts
 *
 * 目录规划重构任务 TaskSpec (directory-plan)
 * 规范依据：docs/specs/generative-engine-pocket-cpu-and-unified-abstraction-spec.md §4.3
 * 铁律：高阶复杂推理任务，仅允许 local (独显) 与 cloud 底座，cpu 底座坚决拦截
 */

import type { TaskSpec, FinishReason } from './types'
import { extractBalancedJsonObject, GenerativeEngineMode, loadPromptParagraph } from '@firefly/shared'
import { i18nScope } from '@app/languages'

export interface DirectoryPlanInput {
  targetFolder: string
  fileList: string[]
  depth?: number
}

export interface DirectoryPlanOutput {
  plan: Record<string, string[]>
  summary: string
}

export const directoryPlanTaskSpec: TaskSpec<DirectoryPlanInput, DirectoryPlanOutput> = {
  taskId: 'directory-plan',
  // 高阶多步骤规划任务：仅允许 local 深度独显版与 cloud 顶级版，cpu 极速版直接拦截
  allowedModes: ['local', 'cloud'],

  async systemPrompt(_mode: GenerativeEngineMode): Promise<string> {
    const lang = i18nScope.activeLanguage || 'zh-CN'
    return (await loadPromptParagraph('task-spec-directory-plan-system', lang)) || ''
  },

  async userPrompt(_mode: GenerativeEngineMode, input: DirectoryPlanInput): Promise<string> {
    const lang = i18nScope.activeLanguage || 'zh-CN'
    return (
      (await loadPromptParagraph('task-spec-directory-plan-user', lang, {
        targetFolder: input.targetFolder,
        fileList: input.fileList.slice(0, 100).join('\n')
      })) || ''
    )
  },

  async postValidate(rawOutput: string, finishReason: FinishReason): Promise<DirectoryPlanOutput> {
    if (finishReason === 'length') {
      throw new Error('目录规划生成被长度截断 (finishReason=length)')
    }

    const extracted = extractBalancedJsonObject<{
      plan?: Record<string, string[]>
      summary?: string
    }>(rawOutput)

    if (!extracted.success || !extracted.data?.plan) {
      throw new Error(`无法从输出中提取合法目录规划 JSON: ${extracted.error || 'plan 字段缺失'}`)
    }

    return {
      plan: extracted.data.plan,
      summary: extracted.data.summary || '已根据语义重新组织目录'
    }
  }
}
