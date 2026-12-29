#!/usr/bin/env node
/**
 * 双版本清单 Codegen 与 CI 一致性校验脚本
 *
 * 从 TypeScript 单一真相源 `apps/desktop/src/shared/edition/edition-manifest.ts`
 * 自动生成 `apps/desktop/src/shared/resources/edition-manifest.json`（供 Node .js 构建/打包脚本原生 require），
 * 并在 `--check` 模式下校验：
 *   1. JSON 文件与 TS 单源零 diff；
 *   2. `schemaVersion === 1`；
 *   3. `full` 与 `search_free` 两个版本均完整覆盖 `ALL_EDITION_CAPABILITY_IDS`；
 *   4. 各 packagingVariant 的 `requiredFiles` 与生效排除集互斥。
 */

import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DESKTOP_ROOT = path.resolve(__dirname, '..')
const SOURCE_TS = path.join(DESKTOP_ROOT, 'src/shared/edition/edition-manifest.ts')
const OUTPUT_JSON = path.join(DESKTOP_ROOT, 'src/shared/resources/edition-manifest.json')

const require = createRequire(import.meta.url)
const ts = require('typescript')

function loadManifestFromTs() {
  if (!fs.existsSync(SOURCE_TS)) {
    throw new Error(`[codegen-edition-manifest] 源文件不存在: ${SOURCE_TS}`)
  }
  const sourceCode = fs.readFileSync(SOURCE_TS, 'utf8')
  const transpiled = ts.transpileModule(sourceCode, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    },
    fileName: SOURCE_TS
  })
  const sandboxExports = {}
  const sandboxModule = { exports: sandboxExports }
  const fn = vm.runInNewContext(
    `(function(exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { console, Object, Array, Set, Map, JSON },
    { filename: SOURCE_TS }
  )
  fn(
    sandboxExports,
    specifier => {
      throw new Error(
        `[codegen-edition-manifest] edition-manifest.ts 必须为零外部依赖的纯数据叶子模块，禁止导入: ${specifier}`
      )
    },
    sandboxModule,
    SOURCE_TS,
    path.dirname(SOURCE_TS)
  )
  return {
    EDITION_MANIFEST: sandboxModule.exports.EDITION_MANIFEST,
    ALL_EDITION_CAPABILITY_IDS: sandboxModule.exports.ALL_EDITION_CAPABILITY_IDS
  }
}

function globToRegExp(glob) {
  const escaped = String(glob)
    .replace(/\\/g, '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.*/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
  return new RegExp(`^${escaped}$`)
}

function validateManifest(manifest, allCapabilityIds) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('[check:edition-manifest] EDITION_MANIFEST 缺失或非对象')
  }
  if (manifest.schemaVersion !== 1) {
    throw new Error(
      `[check:edition-manifest] 不支持的 schemaVersion: ${String(manifest.schemaVersion)}（预期 1）`
    )
  }
  if (!Array.isArray(allCapabilityIds) || allCapabilityIds.length === 0) {
    throw new Error('[check:edition-manifest] ALL_EDITION_CAPABILITY_IDS 缺失或为空')
  }
  const requiredEditions = ['full', 'search_free']
  for (const edition of requiredEditions) {
    const profile = manifest.editions?.[edition]
    if (!profile) {
      throw new Error(`[check:edition-manifest] 缺少版本配置: editions.${edition}`)
    }
    const caps = profile.capabilities || {}
    for (const capId of allCapabilityIds) {
      if (typeof caps[capId] !== 'boolean') {
        throw new Error(
          `[check:edition-manifest] editions.${edition}.capabilities 缺少布尔声明: ${capId}`
        )
      }
    }
    const extraCaps = Object.keys(caps).filter(k => !allCapabilityIds.includes(k))
    if (extraCaps.length > 0) {
      throw new Error(
        `[check:edition-manifest] editions.${edition}.capabilities 包含未注册能力键: ${extraCaps.join(', ')}`
      )
    }

    // 校验 offline / app-only 变体存在且 requiredFiles 与 effectiveExcluded 互斥
    for (const variant of ['offline', 'app-only']) {
      const rule = profile.packagingVariants?.[variant]
      if (!rule) {
        throw new Error(
          `[check:edition-manifest] editions.${edition}.packagingVariants 缺少变体: ${variant}`
        )
      }
      const effectiveExcluded = [
        ...(profile.excludedAssetGlobs || []),
        ...(rule.excludedAssetGlobs || [])
      ]
      const requiredFiles = rule.requiredFiles || []
      for (const reqFile of requiredFiles) {
        const normalized = String(reqFile).replace(/\\/g, '/')
        for (const glob of effectiveExcluded) {
          if (globToRegExp(glob).test(normalized)) {
            throw new Error(
              `[check:edition-manifest] editions.${edition}.packagingVariants.${variant} 冲突: requiredFile "${reqFile}" 被 excludedGlob "${glob}" 命中`
            )
          }
        }
      }
    }
  }
}

function main() {
  const isCheckMode = process.argv.includes('--check')
  const { EDITION_MANIFEST, ALL_EDITION_CAPABILITY_IDS } = loadManifestFromTs()
  validateManifest(EDITION_MANIFEST, ALL_EDITION_CAPABILITY_IDS)

  const serialized = JSON.stringify(EDITION_MANIFEST, null, 2) + '\n'

  if (isCheckMode) {
    if (!fs.existsSync(OUTPUT_JSON)) {
      console.error(
        `❌ [check:edition-manifest] ${OUTPUT_JSON} 不存在，请先运行 pnpm run codegen:edition-manifest`
      )
      process.exit(1)
    }
    const currentText = fs.readFileSync(OUTPUT_JSON, 'utf8').replace(/\r\n/g, '\n')
    let parsedCurrent
    try {
      parsedCurrent = JSON.parse(currentText)
    } catch (err) {
      console.error(`❌ [check:edition-manifest] JSON 解析失败: ${err.message}`)
      process.exit(1)
    }
    validateManifest(parsedCurrent, ALL_EDITION_CAPABILITY_IDS)
    if (currentText !== serialized) {
      console.error(
        `❌ [check:edition-manifest] ${OUTPUT_JSON} 与 edition-manifest.ts 存在漂移，请运行 pnpm run codegen:edition-manifest 刷新！`
      )
      process.exit(1)
    }
    console.log(
      `✅ [check:edition-manifest] edition-manifest.json 校验通过（schemaVersion=1, ${ALL_EDITION_CAPABILITY_IDS.length} 项能力完整, 零 diff）`
    )
    return
  }

  fs.mkdirSync(path.dirname(OUTPUT_JSON), { recursive: true })
  fs.writeFileSync(OUTPUT_JSON, serialized, 'utf8')
  console.log(`✅ [codegen:edition-manifest] 已生成: ${OUTPUT_JSON}`)
}

main()
