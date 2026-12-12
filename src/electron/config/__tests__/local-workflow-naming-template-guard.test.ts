import * as fs from 'fs'
import * as path from 'path'
import { describe, it, expect } from 'vitest'
import {
  validateNamingTemplateField,
  isValidNamingPattern,
  isControlledTagCode,
  getCanonicalConceptName,
  concept
} from '@firefly/shared'
import { LOCAL_WORKFLOW_SOURCE } from '../local-workflow-source'
import { NamingDSLEngine } from '../../runtime-services/filesystem/naming-dsl-engine/naming-dsl-engine'
import {
  localizeNamingTemplateSlots,
  restoreNamingTemplateTagCodes
} from '../../../renderer/lib/localize-naming-template'

const EXTRA_CONFIGS_DIR = path.resolve(__dirname, '../../../../build/extraResources/configs')

const SUPPORTED_LANGS = [
  'zh-CN',
  'en-US',
  'ja-JP',
  'fr-FR',
  'de-DE',
  'es-ES',
  'ko-KR',
  'pt-PT',
  'ru-RU',
  'ar-EG'
]

describe('全量工作流配置 naming_template 与 naming_pattern 合规守卫', () => {
  const workflows =
    typeof LOCAL_WORKFLOW_SOURCE === 'function'
      ? (LOCAL_WORKFLOW_SOURCE as any)()
      : LOCAL_WORKFLOW_SOURCE

  it('LOCAL_WORKFLOW_SOURCE 全部工作流的 naming_template 必须使用受控 code ({TAG:builtin.xxx}) 且通过系统 12 类占位符强校验', () => {
    expect(workflows.length).toBeGreaterThanOrEqual(91)

    for (const wf of workflows) {
      const tpl: string = wf.naming_template
      expect(tpl, `${wf.id} 缺少 naming_template`).toBeTruthy()

      const validation = validateNamingTemplateField(tpl)
      expect(
        validation.valid,
        `${wf.id} naming_template="${tpl}" 校验失败: ${validation.errorCode}`
      ).toBe(true)

      // 严禁残留旧占位符写法 {date}/{topic}/{desc}
      expect(tpl, `${wf.id} 残留非法占位符`).not.toMatch(/\{(?:date|topic|desc)\}/i)

      // 严禁出现 [_{TAG:...}] 在空标签时残留 [_]
      expect(tpl, `${wf.id} 存在 [_{ 括号包裹分隔符风险`).not.toContain('[_')

      // 所有 {TAG:...} 必须为受控 code（由 concept('维度名') 生成），严禁硬编码自然语言
      const tagMatches = Array.from(tpl.matchAll(/\{TAG:([^}]+)\}/g))
      for (const m of tagMatches) {
        const tagKey = m[1]
        expect(
          isControlledTagCode(tagKey),
          `${wf.id} {TAG:${tagKey}} 必须使用 concept('...') 受控 code`
        ).toBe(true)
        expect(
          getCanonicalConceptName(tagKey),
          `${wf.id} 受控 code ${tagKey} 无法反查规范中文名`
        ).toBeTruthy()
      }

      // 占位符 <= 5，本地化显示后长度简短可控
      const placeholders = tpl.match(/\{[^}]+\}/g) || []
      expect(placeholders.length, `${wf.id} 占位符超过 5 个`).toBeLessThanOrEqual(5)
      const localized = localizeNamingTemplateSlots(tpl)
      expect(localized, `${wf.id} 本地化显示后不应残留受控 code`).not.toMatch(
        /\{TAG:(?:builtin|hownet|omw)\./
      )

      // 1) 空标签/空元数据上下文渲染：不得残留未替换的 {...} 或空壳 [_]
      const renderedEmpty = NamingDSLEngine.renderTemplate(
        tpl,
        {
          id: 1,
          path: 'D:\\demo\\sample.pdf',
          name: 'sample.pdf',
          smartName: '测试文档',
          createdAt: '2026-12-10T10:00:00Z',
          modifiedAt: '2026-12-10T10:00:00Z'
        },
        1
      )
      expect(renderedEmpty, `${wf.id} 渲染结果不应包含未展开占位符`).not.toMatch(/\{[^}]+\}/)
      expect(renderedEmpty, `${wf.id} 渲染结果不应包含残留 [_]`).not.toContain('[_]')
      expect(renderedEmpty, `${wf.id} 渲染结果应保留核心智能名`).toContain('测试文档')

      // 2) 携带受控 dimensionCode 标签上下文渲染：应能按 code 命中并输出标签值
      if (tagMatches.length > 0) {
        const firstCode = tagMatches[0][1]
        const sampleByCode: Record<string, string> = {
          'builtin.document_subdivision': 'sample.docx',
          'builtin.image_quality_level': 'sample.jpg',
          'builtin.shot_size': 'sample.jpg',
          'builtin.screenshot_categories': 'sample.png'
        }
        const sampleFile = sampleByCode[firstCode] || 'sample.txt'
        const renderedWithTag = NamingDSLEngine.renderTemplate(
          tpl,
          {
            id: 2,
            path: `D:\\demo\\${sampleFile}`,
            name: sampleFile,
            smartName: '测试文档',
            createdAt: '2026-12-10T10:00:00Z',
            modifiedAt: '2026-12-10T10:00:00Z',
            dimensionTags: [
              {
                dimensionCode: firstCode,
                tagValue: '示例标签'
              }
            ]
          },
          1
        )
        expect(renderedWithTag, `${wf.id} 按 code=${firstCode} 渲染未命中标签`).toContain(
          '示例标签'
        )
      }
    }
  })

  it('localizeNamingTemplateSlots 优先按 aliasMap 显示当前语言 tag_aliases，保存时可经 restoreNamingTemplateTagCodes 无损还原受控 code', () => {
    const byCode = `[{TAG:${concept('文件用途')}}]{SMART_NAME}_{MOD:YYYYMMDD}`
    expect(localizeNamingTemplateSlots(byCode)).toBe('[{TAG:文件用途}]{SMART_NAME}_{MOD:YYYYMMDD}')
    expect(localizeNamingTemplateSlots('[{TAG:文件用途}]{SMART_NAME}')).toBe(
      '[{TAG:文件用途}]{SMART_NAME}'
    )

    const videoTpl = `[{TAG:${concept('画质等级')}}]{SMART_NAME}_{TAG:${concept('景别')}}_{CRE:YYYYMMDD}`
    const arAliasMap: Record<string, string> = {
      [concept('画质等级')]: 'مستوى جودة الصورة',
      [concept('景别')]: 'حجم اللقطة'
    }
    const localizedAr = localizeNamingTemplateSlots(videoTpl, { aliasMap: arAliasMap })
    expect(localizedAr).toBe(
      '[{TAG:مستوى جودة الصورة}]{SMART_NAME}_{TAG:حجم اللقطة}_{CRE:YYYYMMDD}'
    )

    const restored = restoreNamingTemplateTagCodes(localizedAr, arAliasMap)
    expect(restored).toBe(videoTpl)
    expect(validateNamingTemplateField(restored).valid).toBe(true)
  })

  it('LOCAL_WORKFLOW_SOURCE 全部工作流的 naming_pattern 合法且不与日期占位符重复', () => {
    for (const wf of workflows) {
      expect(
        isValidNamingPattern(wf.naming_pattern),
        `${wf.id} naming_pattern="${wf.naming_pattern}" 不合法`
      ).toBe(true)
      expect(wf.naming_pattern, `${wf.id} naming_pattern 不应硬编码 YYYYMMDD`).not.toContain(
        'YYYYMMDD'
      )
    }
  })

  it('全部 10 语言生成的 local_workflow_*.json 均已同步对齐为受控 code，零 {date}_{topic}_{desc} 残留', () => {
    for (const lang of SUPPORTED_LANGS) {
      const filePath = path.join(EXTRA_CONFIGS_DIR, `local_workflow_${lang}.json`)
      expect(fs.existsSync(filePath), `缺少 ${filePath}`).toBe(true)
      const list = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Array<{
        id: string
        naming_template: string
        naming_pattern: string
      }>
      expect(list.length).toBe(workflows.length)

      for (const item of list) {
        const check = validateNamingTemplateField(item.naming_template)
        expect(
          check.valid,
          `[${lang}] ${item.id} naming_template="${item.naming_template}" 校验失败: ${check.errorCode}`
        ).toBe(true)
        expect(item.naming_template, `[${lang}] ${item.id} 存在 [_{ 风险`).not.toContain('[_')
        const tagMatches = Array.from(item.naming_template.matchAll(/\{TAG:([^}]+)\}/g))
        for (const m of tagMatches) {
          expect(
            isControlledTagCode(m[1]),
            `[${lang}] ${item.id} {TAG:${m[1]}} 必须为受控 code`
          ).toBe(true)
        }
      }
    }
  })
})
