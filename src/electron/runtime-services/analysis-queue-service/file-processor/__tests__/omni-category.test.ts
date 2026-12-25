import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  extractFileGroupCategoryName,
  mergePreservedUserIgnoredExtensions,
  resolveOmniMagikaCategory,
  sanitizeMagikaCategory
} from '../omni-category'

describe('omni-category pure functions', () => {
  it('resolveOmniMagikaCategory 按优先级提取并归一化 extensions 与 source', () => {
    const res = resolveOmniMagikaCategory({
      metadata: {
        magika: {
          label: 'png',
          mime_type: 'image/png',
          group: 'image',
          description: 'PNG image',
          score: 1.0,
          extensions: [' .PNG ', 'png', '', '.Png'],
          source: 'magic_header'
        }
      }
    })
    expect(res).toEqual({
      description: 'PNG image',
      extensions: ['png'],
      group: 'image',
      is_text: false,
      label: 'png',
      mime_type: 'image/png',
      score: 1.0,
      source: 'magic_header'
    })
  })

  it('resolveOmniMagikaCategory 支持带前导空白的 JSON 字符串并保留 user_ignored_extensions', () => {
    const res = resolveOmniMagikaCategory({
      perception: {
        magika:
          '   {"label":"webp","group":"image","mime_type":"image/webp","score":0.95,"extensions":[".webp"],"source":"magika_onnx","user_ignored_extensions":[".JPG","jpg"]}'
      }
    })
    expect(res?.label).toBe('webp')
    expect(res?.source).toBe('magika_onnx')
    expect(res?.user_ignored_extensions).toEqual(['jpg'])
  })

  it('sanitizeMagikaCategory 在 score < 0.8 时覆写 extensions 为磁盘后缀，>= 0.8 原样保留', () => {
    const high = {
      label: 'png',
      group: 'image',
      mime_type: 'image/png',
      description: '',
      is_text: false,
      score: 0.8,
      extensions: ['png']
    }
    expect(sanitizeMagikaCategory(high, 'C:\\a\\photo.txt')).toBe(high)

    const low = { ...high, score: 0.79 }
    expect(sanitizeMagikaCategory(low, 'C:\\a\\photo.TXT')?.extensions).toEqual(['txt'])
    expect(sanitizeMagikaCategory(low, 'C:\\a\\noext')?.extensions).toEqual([])
  })

  it('extractFileGroupCategoryName 兼容纯字符串、JSON 与畸形输入', () => {
    expect(extractFileGroupCategoryName('video')).toBe('video')
    expect(extractFileGroupCategoryName('{"group":"image","score":1}')).toBe('image')
    expect(extractFileGroupCategoryName('{broken')).toBe('{broken')
    expect(extractFileGroupCategoryName(null)).toBe('')
  })

  describe('mergePreservedUserIgnoredExtensions 完整真值表', () => {
    const existingWithIgnored = JSON.stringify({
      label: 'png',
      group: 'image',
      mime_type: 'image/png',
      score: 1.0,
      extensions: ['png'],
      user_ignored_extensions: ['jpg', '.TXT', 'jpg']
    })
    const existingValidNoIgnored = JSON.stringify({
      label: 'png',
      group: 'image',
      mime_type: 'image/png',
      score: 1.0,
      extensions: ['png']
    })
    const incomingValid = JSON.stringify({
      label: 'webp',
      group: 'image',
      mime_type: 'image/webp',
      score: 0.96,
      extensions: ['webp'],
      user_ignored_extensions: ['gif']
    })

    it('incoming 与 existing 均合法且 existing 含 user_ignored_extensions 时去重合并双侧', () => {
      const onMalformed = vi.fn()
      const merged = mergePreservedUserIgnoredExtensions(
        incomingValid,
        existingWithIgnored,
        onMalformed
      )
      expect(onMalformed).not.toHaveBeenCalled()
      const parsed = JSON.parse(merged!)
      expect(parsed.label).toBe('webp')
      expect(parsed.extensions).toEqual(['webp'])
      expect(parsed.user_ignored_extensions).toEqual(['gif', 'jpg', 'txt'])
    })

    it('支持带前导空白的 incoming JSON 并正确合并', () => {
      const merged = mergePreservedUserIgnoredExtensions(
        `  \n ${incomingValid}`,
        existingWithIgnored
      )
      const parsed = JSON.parse(merged!)
      expect(parsed.user_ignored_extensions).toEqual(['gif', 'jpg', 'txt'])
    })

    it('incoming 为 null / 空串 / 纯字符串 / 非对象 JSON / {} / 畸形 JSON 时，保留有效 existing（含仅含 Magika 证据的 existing）', () => {
      const invalidIncomings: Array<[string | null, boolean]> = [
        [null, false],
        ['', false],
        ['video', false],
        ['[1,2,3]', false],
        ['{}', false],
        ['{broken', true]
      ]

      for (const [incoming, shouldWarn] of invalidIncomings) {
        const onMalformed1 = vi.fn()
        expect(
          mergePreservedUserIgnoredExtensions(incoming, existingWithIgnored, onMalformed1)
        ).toBe(existingWithIgnored)
        expect(onMalformed1).toHaveBeenCalledTimes(shouldWarn ? 1 : 0)
        if (shouldWarn) {
          expect(onMalformed1).toHaveBeenCalledWith('incoming', expect.anything())
        }

        const onMalformed2 = vi.fn()
        expect(
          mergePreservedUserIgnoredExtensions(incoming, existingValidNoIgnored, onMalformed2)
        ).toBe(existingValidNoIgnored)
        expect(onMalformed2).toHaveBeenCalledTimes(shouldWarn ? 1 : 0)
      }
    })

    it('existing 为空、纯字符串或无忽略列表时直接返回合法 incoming', () => {
      const onMalformed = vi.fn()
      expect(mergePreservedUserIgnoredExtensions(incomingValid, null, onMalformed)).toBe(
        incomingValid
      )
      expect(mergePreservedUserIgnoredExtensions(incomingValid, 'video', onMalformed)).toBe(
        incomingValid
      )
      expect(onMalformed).not.toHaveBeenCalled()
    })

    it('existing 为畸形 JSON 时触发一次 onMalformed("existing") 并返回合法 incoming', () => {
      const onMalformed = vi.fn()
      expect(mergePreservedUserIgnoredExtensions(incomingValid, '{broken', onMalformed)).toBe(
        incomingValid
      )
      expect(onMalformed).toHaveBeenCalledTimes(1)
      expect(onMalformed).toHaveBeenCalledWith('existing', expect.anything())
    })
  })
})

describe('Worker 导入围栏：orchestrator-thread 传递闭包零 electron/BrowserWindow/better-sqlite3', () => {
  const FORBIDDEN_PACKAGES = ['electron', 'better-sqlite3']
  const FORBIDDEN_IDENTIFIERS = ['BrowserWindow']

  function extractRuntimeImportSpecifiers(source: string): string[] {
    const specifiers: string[] = []
    // 跳过 import type { ... } from '...' 与 export type { ... } from '...'
    const importRegex = /^\s*(?:import|export)\s+(?!type\b)[\s\S]*?\sfrom\s+['"]([^'"]+)['"]/gm
    let match: RegExpExecArray | null
    while ((match = importRegex.exec(source)) !== null) {
      specifiers.push(match[1])
    }
    const sideEffectRegex = /^\s*import\s+['"]([^'"]+)['"]/gm
    while ((match = sideEffectRegex.exec(source)) !== null) {
      specifiers.push(match[1])
    }
    const requireRegex = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g
    while ((match = requireRegex.exec(source)) !== null) {
      specifiers.push(match[1])
    }
    return specifiers
  }

  function resolveLocalTsFile(fromFile: string, specifier: string): string | null {
    if (!specifier.startsWith('.')) return null
    const base = path.resolve(path.dirname(fromFile), specifier)
    const candidates = [base, `${base}.ts`, `${base}.mts`, path.join(base, 'index.ts')]
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate
      }
    }
    return null
  }

  it('orchestrator-thread.ts 仅直连 omni-category.ts 且传递闭包不含 electron / BrowserWindow / better-sqlite3 / stage-shared', () => {
    const entryFile = path.resolve(__dirname, '../../worker-orchestrator/orchestrator-thread.ts')
    expect(fs.existsSync(entryFile)).toBe(true)

    const visited = new Set<string>()
    const queue = [entryFile]
    const visitedBasenames: string[] = []

    while (queue.length > 0) {
      const current = queue.shift()!
      if (visited.has(current)) continue
      visited.add(current)
      visitedBasenames.push(path.basename(current))

      const content = fs.readFileSync(current, 'utf-8')
      const specifiers = extractRuntimeImportSpecifiers(content)

      for (const spec of specifiers) {
        for (const forbidden of FORBIDDEN_PACKAGES) {
          expect(
            spec === forbidden || spec.startsWith(`${forbidden}/`),
            `${path.basename(current)} 严禁运行时导入 ${spec}`
          ).toBe(false)
        }
        expect(
          spec.includes('stage-shared'),
          `${path.basename(current)} 严禁经由 stage-shared 间接导入`
        ).toBe(false)

        const resolved = resolveLocalTsFile(current, spec)
        if (resolved && !visited.has(resolved)) {
          queue.push(resolved)
        }
      }

      // 检查非注释源码中是否出现运行时 BrowserWindow 引用
      const codeWithoutComments = content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      for (const ident of FORBIDDEN_IDENTIFIERS) {
        expect(
          new RegExp(`\\b${ident}\\b`).test(codeWithoutComments),
          `${path.basename(current)} 严禁出现 ${ident}`
        ).toBe(false)
      }
    }

    expect(visitedBasenames).toContain('omni-category.ts')
    expect(visitedBasenames).not.toContain('stage-shared.ts')
  })
})
