import { defineConfig } from 'electron-vite'
import { fileViewerRenderers } from '@file-viewer/vite-plugin'
import react from '@vitejs/plugin-react'
import voerkai18nVitePlugin from '@voerkai18n/plugins/vite'
import obfuscator from 'vite-plugin-javascript-obfuscator'
import tailwindcss from '@tailwindcss/vite'
import { cssLogicalRtlPlugin } from './scripts/vite-plugin-css-logical-rtl.mjs'
import { patchOcctCspPlugin } from './scripts/vite-plugin-patch-occt-csp.mjs'
import { patchLibredwgCspPlugin } from './scripts/vite-plugin-patch-libredwg-csp.mjs'
import { patchGltfDracoPlugin } from './scripts/vite-plugin-patch-gltf-draco.mjs'
import path from 'path'
import fs from 'fs'
import { createRequire, builtinModules } from 'module'
import ts from 'typescript'
import {
  getRendererDevPortSlot,
  getOccupiedTcpPortsSync,
  selectAvailablePortInSlotSync
} from './pro/packages/shared/src/utils/port-utils'
import { buildProKeyMainDefine } from './pro/scripts/pro-key-define'
import { FULL_ONLY_EXTERNAL_DEPENDENCIES } from './src/shared/edition/edition-manifest'

const FULL_ONLY_DEP_SET = new Set<string>(FULL_ONLY_EXTERNAL_DEPENDENCIES)

function extractPackageNameFromSpecifier(spec: string): string | null {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('\0')) {
    return null
  }
  return spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
}

// search_free 全链路仅 Full 依赖阻断插件（Spec §2.3.1 / Ticket 07）：
// 覆盖 main / preload / renderer，将任何漏网的 FULL_ONLY_EXTERNAL_DEPENDENCIES 重定向至
// 运行时延迟抛错虚拟桩（仅在实际调用/构造时抛出 EDITION_NOT_SUPPORTED，避免顶层导入崩溃）。
function createSearchFreeFullOnlyStubPlugin() {
  const STUB_PREFIX = '\0search-free-full-only-stub:'
  return {
    name: 'strip-search-free-full-only-deps',
    enforce: 'pre' as const,
    resolveId(source: string) {
      if (process.env.FIREFLY_EDITION !== 'search_free') return null
      const pkgName = extractPackageNameFromSpecifier(source)
      if (pkgName && FULL_ONLY_DEP_SET.has(pkgName)) {
        return `${STUB_PREFIX}${pkgName}`
      }
      return null
    },
    load(id: string) {
      if (!id.startsWith(STUB_PREFIX)) return null
      const pkgName = id.slice(STUB_PREFIX.length)
      return {
        code: [
          `const __pkg = ${JSON.stringify(pkgName)};`,
          `function __editionNotSupported() {`,
          `  const err = new Error('EDITION_NOT_SUPPORTED: "' + __pkg + '" is not available in search_free edition');`,
          `  err.code = 'EDITION_NOT_SUPPORTED';`,
          `  throw err;`,
          `}`,
          `const __stub = new Proxy(function () { __editionNotSupported(); }, {`,
          `  apply() { __editionNotSupported(); },`,
          `  construct() { __editionNotSupported(); },`,
          `  get(_target, prop) {`,
          `    if (prop === '__esModule') return true;`,
          `    if (prop === 'default') return __stub;`,
          `    if (prop === Symbol.toStringTag) return 'SearchFreeEditionStub';`,
          `    if (prop === 'then') return undefined;`,
          `    return __stub;`,
          `  }`,
          `});`,
          `export default __stub;`
        ].join('\n'),
        syntheticNamedExports: true
      }
    }
  }
}

const require = createRequire(import.meta.url)
const jszipMinPath = require.resolve('jszip/dist/jszip.min.js')

// 确保 electron-vite bytecode 保护插件能 100% 精准定位 Electron 二进制执行文件
try {
  const electronBinPath = require('electron')
  if (typeof electronBinPath === 'string' && fs.existsSync(electronBinPath)) {
    process.env.ELECTRON_EXEC_PATH = electronBinPath
    const electronModuleDir = path.dirname(require.resolve('electron'))
    const pathFile = path.join(electronModuleDir, 'path.txt')
    if (!fs.existsSync(pathFile)) {
      const relPath = path.relative(path.join(electronModuleDir, 'dist'), electronBinPath)
      fs.writeFileSync(pathFile, relPath)
    }
  }
} catch (e) {
  console.warn('[electron.vite.config] 检测 Electron 执行路径时提示:', e)
}

// 动态解析 packages 目录：优先从 pro/packages/ 解析，兼容本地与旧路径
const resolvePackageSrc = (pkgName: string, subPath = 'src'): string => {
  const proPkgDir = path.resolve(__dirname, `pro/packages/${pkgName}/${subPath}`)
  if (fs.existsSync(proPkgDir)) {
    return proPkgDir
  }
  const rootPkgDir = path.resolve(__dirname, `../../packages/${pkgName}/${subPath}`)
  if (fs.existsSync(rootPkgDir)) {
    return rootPkgDir
  }
  return proPkgDir
}

const resolvePackageJson = (pkgName: string): string => {
  const proPkgJson = path.resolve(__dirname, `pro/packages/${pkgName}/package.json`)
  if (fs.existsSync(proPkgJson)) {
    return proPkgJson
  }
  return path.resolve(__dirname, `../../packages/${pkgName}/package.json`)
}

// 动态解析 node_modules 包（如 react, react-dom），优先本地 node_modules
const resolveNodeModule = (moduleName: string): string => {
  const localMod = path.resolve(__dirname, `node_modules/${moduleName}`)
  if (fs.existsSync(localMod)) {
    return localMod
  }
  const rootMod = path.resolve(__dirname, `../../node_modules/${moduleName}`)
  if (fs.existsSync(rootMod)) {
    return rootMod
  }
  try {
    const resolved = require.resolve(moduleName)
    if (fs.existsSync(resolved)) {
      return fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved)
    }
  } catch {}
  return moduleName
}

// 动态解析 jieba-wasm 的 wasm 文件路径，兼容 pnpm 不同 hoisting 策略
const sharedPkgJsonPath = resolvePackageJson('shared')
const requireFromShared = fs.existsSync(sharedPkgJsonPath)
  ? createRequire(sharedPkgJsonPath)
  : require
let jiebaWasmPath = ''
try {
  const jiebaMainPath = requireFromShared.resolve('jieba-wasm')
  jiebaWasmPath = path.resolve(path.dirname(jiebaMainPath), 'jieba_rs_wasm_bg.wasm')
} catch {
  try {
    const fallbackPath = require.resolve('jieba-wasm')
    jiebaWasmPath = path.resolve(path.dirname(fallbackPath), 'jieba_rs_wasm_bg.wasm')
  } catch {}
}

/**
 * 模块解析扩展名顺序：优先命中 TypeScript 源码，剥夺同名旧 .js 编译产物的劫持能力
 */
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.json']

/**
 * 递归扫描并清理 src 源码目录下由于 tsc 等工具误生成的 .js/.js.map/.d.ts/.d.ts.map 残留物
 * 只有在同目录下存在同名的 .ts 或 .tsx 文件时，才认定该文件为渗漏产物并安全删除
 */
function cleanInSourceArtifacts(dir: string): void {
  if (!fs.existsSync(dir)) return
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        cleanInSourceArtifacts(fullPath)
      } else if (entry.isFile()) {
        const name = entry.name
        let baseName = ''
        let isArtifact = false
        if (name.endsWith('.d.ts.map')) {
          baseName = name.slice(0, -'.d.ts.map'.length)
          isArtifact = true
        } else if (name.endsWith('.js.map')) {
          baseName = name.slice(0, -'.js.map'.length)
          isArtifact = true
        } else if (name.endsWith('.d.ts')) {
          baseName = name.slice(0, -'.d.ts'.length)
          isArtifact = true
        } else if (name.endsWith('.js') && !name.endsWith('.min.js')) {
          baseName = name.slice(0, -'.js'.length)
          isArtifact = true
        } else if (name.endsWith('.jsx')) {
          baseName = name.slice(0, -'.jsx'.length)
          isArtifact = true
        }

        if (isArtifact && baseName) {
          const siblingTs = path.join(dir, `${baseName}.ts`)
          const siblingTsx = path.join(dir, `${baseName}.tsx`)
          if (fs.existsSync(siblingTs) || fs.existsSync(siblingTsx)) {
            try {
              fs.unlinkSync(fullPath)
              console.warn(
                `🧹 [vite-cleaner] 自动清除源码渗漏编译产物: ${path.relative(__dirname, fullPath)}`
              )
            } catch (err) {
              console.error(`❌ [vite-cleaner] 清理残留文件失败 ${fullPath}:`, err)
            }
          }
        }
      }
    }
  } catch (err) {
    console.error(`❌ [vite-cleaner] 扫描源码目录异常 ${dir}:`, err)
  }
}

export default defineConfig(({ command, mode }) => {
  // 启动即时消杀：确保配置加载时立即清除任何潜伏的源码级 .js/.d.ts 残留
  cleanInSourceArtifacts(path.resolve(__dirname, 'src'))
  const proPackagesDir = path.resolve(__dirname, 'pro/packages')
  if (fs.existsSync(proPackagesDir)) {
    cleanInSourceArtifacts(proPackagesDir)
  }

  const isProd = command === 'build' || ['production', 'canary'].includes(mode)
  const isFastBuild =
    !(
      process.env.CI === 'true' ||
      process.env.CI === '1' ||
      process.env.GITHUB_ACTIONS === 'true'
    ) &&
    (process.env.FF_FAST_BUILD === '1' || process.env.FF_FAST_BUILD === 'true')
  console.log({ command, mode, isProd, isFastBuild })

  // 构建产物目录隔离：make（command=build）与 start:debug（command=serve）绝不共用同一构建根。
  // - dev 态写入 out_build_dev，正式构建与 electron-forge 打包写入 out_build（发布包内目录名保持不变）
  // - 可用 FF_OUT_DIR 显式覆盖（CI 不传即沿用默认，行为与改造前一致）
  const outDirName = process.env.FF_OUT_DIR || (command === 'serve' ? 'out_build_dev' : 'out_build')
  process.env.FF_OUT_DIR = outDirName
  // package.json 的 main 字段是静态值（out_build/main/main.js），dev 态必须显式告知 electron-vite
  // 真正的入口文件，否则它会校验/启动旧的生产构建产物。electron-vite 命中 ELECTRON_ENTRY 时会跳过 main 校验。
  if (command === 'serve' && !process.env.ELECTRON_ENTRY) {
    process.env.ELECTRON_ENTRY = `${outDirName}/main/main.js`
  }
  console.log(`📦 [electron-vite] 构建产物目录: ${outDirName}`)

  /**
   * 源码里的 `require('x')` 在 electron-vite 构建中不会被 rollup 解析（TS 源码走 ESM 管线），
   * 字面量会原样留在产物里：
   *   - 相对形态 `require('./x')` → 打包后指向 out_build/main/xxx 这种根本不存在的文件；
   *   - 裸模块形态 `require('jszip')` / `require('@firefly/electron-llamaIndex-service')`
   *     → 若该包在 external 名单外(ship 依赖)则产物里没有实体，打包态 MODULE_NOT_FOUND。
   * 实测：相对形态 37 处悬空；裸模块形态误伤过 jszip / electron-updater / llamaIndex 服务。
   *
   * 这里统一改导入方式：把 require 改写为顶层静态 import 的命名空间别名。
   * 调用点都在函数体内（运行时才执行），静态 import 不会引入 TDZ 问题；仅跳过行内/行首注释。
   * 裸模块只有在「构建期能真实解析到」时才改写，解析不到的（可选依赖/条件依赖）保持原样，
   * 避免把 try/catch 里的可选依赖变成硬构建失败。
   */
  const rewriteRelativeRequire = {
    name: 'ff-rewrite-relative-require',
    enforce: 'pre' as const,
    async transform(this: any, code: string, id: string) {
      if (id.includes('node_modules')) return null
      if (!/\.(ts|tsx|mts)$/.test(id) || !code.includes('require(')) return null
      const injects: string[] = []
      const bareResolutionCache = new Map<string, boolean>()
      const cjsTargetCache = new Map<string, boolean>()
      let aliasIndex = 0
      let rewritten = 0

      /**
       * 判定裸模块是否为 CommonJS 目标（`module.exports` 即导出本体，可能是构造函数或可调用函数）。
       * 这类包必须改写为 default import：命名空间导入会把构造器包成 `{ default: ctor }`，
       * 调用点再 `new` / 直接调用就会抛 `X is not a constructor` / `X is not a function`。
       * 实测误伤 adm-zip（new）、better-sqlite3（new）、sharp（调用）三个包。
       */
      const isCjsTarget = async (spec: string): Promise<boolean> => {
        const cached = cjsTargetCache.get(spec)
        if (cached !== undefined) return cached
        let isCjs = false
        try {
          const resolved = await this.resolve(spec, id, { skipSelf: true })
          let resolvedId = resolved?.id
          // 对 external 包（如 better-sqlite3 / sharp 或 dev 态 externalizeDeps）使用 Node createRequire 解析真实入口文件
          if (!resolvedId || resolved?.external || !path.isAbsolute(resolvedId)) {
            try {
              const localRequire = createRequire(id)
              resolvedId = localRequire.resolve(spec)
            } catch {
              // 无法解析到物理文件（如 Node 内置模块）
            }
          }
          const cleanId = resolvedId ? resolvedId.split('?')[0] : undefined
          // 仅对真实文件路径判定；Node 内置模块与 .ts/.mts/.mjs 源码包保持命名空间形态
          if (cleanId && path.isAbsolute(cleanId) && !/\.(ts|tsx|mts|mjs)$/.test(cleanId)) {
            if (/\.cjs$/.test(cleanId)) {
              isCjs = true
            } else {
              // 就近向上查找 package.json 的 type 字段：非 "module" 即按 CJS 处理
              let dir = path.dirname(cleanId)
              let pkgType: string | undefined
              for (;;) {
                const pkgFile = path.join(dir, 'package.json')
                if (fs.existsSync(pkgFile)) {
                  try {
                    pkgType = (JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as { type?: string })
                      .type
                  } catch {
                    pkgType = undefined
                  }
                  break
                }
                const parent = path.dirname(dir)
                if (parent === dir) break
                dir = parent
              }
              if (pkgType === 'module') {
                isCjs = false
              } else if (pkgType === 'commonjs') {
                isCjs = true
              } else {
                // type 缺失时：探测前 4KB 是否显式使用 ESM 语法（兼容无 type 字段的早期 ESM 包）
                let looksLikeEsm = false
                try {
                  const fd = fs.openSync(cleanId, 'r')
                  try {
                    const buf = Buffer.alloc(4096)
                    const bytesRead = fs.readSync(fd, buf, 0, 4096, 0)
                    const head = buf.subarray(0, bytesRead).toString('utf8')
                    const hasEsmSyntax =
                      /^\s*(import\s+(?:[\s\S]*?\s+from\s+)?['"]|export\s+(?:default|async\s+function|const|let|var|function|class|type|\{|\*))/m.test(
                        head
                      )
                    const hasCjsExports = /\b(module\.exports|exports\.[A-Za-z_$])\b/.test(head)
                    looksLikeEsm = hasEsmSyntax && !hasCjsExports
                  } finally {
                    fs.closeSync(fd)
                  }
                } catch {
                  looksLikeEsm = false
                }
                isCjs = !looksLikeEsm
              }
            }
          }
        } catch {
          isCjs = false
        }
        cjsTargetCache.set(spec, isCjs)
        return isCjs
      }

      const canResolveBare = async (spec: string): Promise<boolean> => {
        if (bareResolutionCache.has(spec)) return bareResolutionCache.get(spec)!
        let resolvable = false
        try {
          resolvable = !!(await this.resolve(spec, id, { skipSelf: true }))
        } catch {
          resolvable = false
        }
        bareResolutionCache.set(spec, resolvable)
        return resolvable
      }

      const isE2EBuild = process.env.FF_E2E_MODE === '1'
      const scriptKind = id.endsWith('.tsx')
        ? ts.ScriptKind.TSX
        : id.endsWith('.mts')
          ? ts.ScriptKind.MTS
          : ts.ScriptKind.TS
      const sourceFile = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, scriptKind)

      // 精确识别真值 __FF_E2E__ 守卫（如 __FF_E2E__ 或 typeof __FF_E2E__ !== 'undefined' && __FF_E2E__），
      // 排除取反 (!__FF_E2E__) 与非条件对象字面量，并支持单行无花括号及换行花括号写法。
      const isTruthyE2EGuard = (expr: ts.Expression): boolean => {
        let current = expr
        while (ts.isParenthesizedExpression(current)) {
          current = current.expression
        }
        if (ts.isIdentifier(current)) {
          return current.text === '__FF_E2E__'
        }
        if (
          ts.isBinaryExpression(current) &&
          current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        ) {
          return isTruthyE2EGuard(current.left) || isTruthyE2EGuard(current.right)
        }
        return false
      }

      const requireCalls: Array<{
        start: number
        end: number
        spec: string
        quote: string
      }> = []

      const visit = (node: ts.Node): void => {
        // 仅在非 E2E 构建时跳过 __FF_E2E__ 真值条件分支内的按需 require 改写，
        // 避免 enforce:'pre' 在 define 替换前提前升格为顶层静态 import；
        // FF_E2E_MODE=1 时照常改写，防止打包产物残留悬空相对 require。
        if (!isE2EBuild && ts.isIfStatement(node) && isTruthyE2EGuard(node.expression)) {
          if (node.elseStatement) {
            visit(node.elseStatement)
          }
          return
        }

        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'require' &&
          node.arguments.length === 1 &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          const arg = node.arguments[0]
          const argText = code.slice(arg.getStart(sourceFile), arg.getEnd())
          const quote = argText[0] === '"' ? '"' : "'"
          requireCalls.push({
            start: node.getStart(sourceFile),
            end: node.getEnd(),
            spec: arg.text,
            quote
          })
          return
        }

        ts.forEachChild(node, visit)
      }

      visit(sourceFile)
      if (requireCalls.length === 0) return null

      const replacements: Array<{ start: number; end: number; alias: string }> = []
      for (const call of requireCalls) {
        const { spec, quote } = call
        const isRelative = spec.startsWith('.')
        const isAbsolute = spec.startsWith('/')
        const isNodeBuiltin = spec.startsWith('node:')
        const isElectron = spec === 'electron'
        let shouldRewrite = isRelative
        if (!isRelative && !isAbsolute && !isNodeBuiltin && !isElectron) {
          // 裸模块：只有在构建期能真实解析到时才改写，避免把可选依赖变成硬失败
          shouldRewrite = await canResolveBare(spec)
        }
        if (shouldRewrite) {
          const alias = `__ffReq${aliasIndex++}`
          // CJS 包走 default import（保住 `module.exports` 本体），ESM 包维持命名空间导入
          const useDefaultImport =
            !isRelative && !isAbsolute && !isNodeBuiltin && (await isCjsTarget(spec))
          injects.push(
            useDefaultImport
              ? `import ${alias} from ${quote}${spec}${quote}`
              : `import * as ${alias} from ${quote}${spec}${quote}`
          )
          rewritten++
          replacements.push({ start: call.start, end: call.end, alias })
        }
      }

      if (rewritten === 0) return null
      replacements.sort((a, b) => a.start - b.start)
      let out = ''
      let cursor = 0
      for (const rep of replacements) {
        out += code.slice(cursor, rep.start) + rep.alias
        cursor = rep.end
      }
      out += code.slice(cursor)
      const result = `${out}\n${injects.join('\n')}\n`
      console.log(
        `[vite-config] 🔗 已将 ${rewritten} 处 require 改写为静态 import: ${path.relative(__dirname, id)}`
      )
      return { code: result, map: null }
    }
  }
  // 是否禁用主进程代码变化后的自动重启和前端热更新（用于调试场景，避免频繁重启）
  const noMainRestart = process.env.NO_MAIN_RESTART === 'true'

  // 确保 voerkai18n 插件能找到正确的语言目录，特别是在从 monorepo 根目录运行构建时
  // voerkai18n 插件使用 INIT_CWD 或 cwd() 来查找 package.json
  process.env.INIT_CWD = __dirname

  // 手动加载环境变量（优先当前 desktop 目录，回退至 monorepo 根目录）
  // 规则：.env 为基础变量，.env.${mode} 为环境专属变量并覆盖同名键
  const envDir = fs.existsSync(path.resolve(__dirname, '.env'))
    ? __dirname
    : path.resolve(__dirname, '../../')
  const envFiles = ['.env', `.env.${mode}`]

  // 内置轻量环境配置文件解析器，避免对外部 dotenv 包的硬依赖
  const parseEnvContent = (content: string): Record<string, string> => {
    const result: Record<string, string> = {}
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const idx = line.indexOf('=')
      if (idx === -1) continue
      const key = line.slice(0, idx).trim()
      let val = line.slice(idx + 1).trim()
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1)
      }
      result[key] = val
    }
    return result
  }

  const env: Record<string, string> = {}
  envFiles.forEach(file => {
    const filePath = path.resolve(envDir, file)
    if (fs.existsSync(filePath)) {
      const parsed = parseEnvContent(fs.readFileSync(filePath, 'utf-8'))
      Object.assign(env, parsed)
    }
  })
  // 读取 .env.worktree（由 create-worktree.js 自动生成，优先级最高）
  // 用于隔离多 Worktree 并发时的 Renderer Dev Server 端口（38100 主仓库，38110+ 各分支 Worktree）
  const worktreeEnvPath = path.resolve(__dirname, '.env.worktree')
  if (fs.existsSync(worktreeEnvPath)) {
    const worktreeEnv = parseEnvContent(fs.readFileSync(worktreeEnvPath, 'utf-8'))
    Object.assign(env, worktreeEnv)
    console.log(`🔧 [electron-vite] 已加载 Worktree 专属配置: ${worktreeEnvPath}`)
  }

  // 构建环境标识：区域 - 环境 - Worktree/分支名
  // 供渲染进程 Footer 在开发模式下显示，便于区分多 Worktree 并发的当前实例
  const detectWorktreeBranch = (): string => {
    const sanitize = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase()
    if (process.env.WORKTREE_NAME && process.env.WORKTREE_NAME.trim()) {
      return sanitize(process.env.WORKTREE_NAME.trim())
    }
    try {
      let currentDir = __dirname
      for (let i = 0; i < 4; i++) {
        const gitPath = path.join(currentDir, '.git')
        if (fs.existsSync(gitPath)) {
          const stat = fs.statSync(gitPath)
          if (stat.isFile()) {
            // worktree 检出目录的 .git 为文件，内容指向主仓库 worktrees/<name>
            const content = fs.readFileSync(gitPath, 'utf-8').trim()
            const match = content.match(/worktrees[/\\]([^/\r\n\\]+)/i)
            if (match && match[1]) return sanitize(match[1])
            return sanitize(path.basename(currentDir))
          }
          // 主仓库（.git 为目录）：检查目录本身是否位于 worktrees 下
          const topMatch = currentDir.match(/worktrees[/\\]([^/\r\n\\]+)/i)
          if (topMatch && topMatch[1]) return sanitize(topMatch[1])
          return 'main'
        }
        const parent = path.dirname(currentDir)
        if (parent === currentDir) break
        currentDir = parent
      }
    } catch {
      // ignore
    }
    return 'main'
  }
  const buildEnvLabel = ['development', 'canary', 'production'].includes(mode) ? mode : env.APP_ENV
  const regionLabel = (process.env.BUILD_REGION || 'UNIVERSAL').toUpperCase()
  const __BUILD_LABEL__ = `${regionLabel} - ${buildEnvLabel} - ${detectWorktreeBranch()}`

  const rawCliPort = process.env.PORT?.trim()
  const parsedCliPort = rawCliPort ? parseInt(rawCliPort, 10) : NaN
  const hasExplicitNonSlotPort =
    Number.isInteger(parsedCliPort) &&
    parsedCliPort >= 1 &&
    parsedCliPort <= 65535 &&
    parsedCliPort % 10 !== 0

  const rawBasePort = parseInt(process.env.PORT || env.PORT || '38100', 10)
  const basePort =
    Number.isInteger(rawBasePort) && rawBasePort >= 1 && rawBasePort <= 65535 ? rawBasePort : 38100

  let devPort: number
  if (hasExplicitNonSlotPort) {
    devPort = parsedCliPort
  } else {
    // 统一 Vite 平台有界子槽位：主仓 38100 与特性分支 (如 pay 38110) 按平台 +0/+3/+6 切分，严禁跨槽位越界
    const slot = getRendererDevPortSlot(basePort, process.platform)
    if (command === 'serve') {
      const occupiedPorts = getOccupiedTcpPortsSync(process.platform)
      const selectedPort = selectAvailablePortInSlotSync({
        slot,
        occupiedPorts
      })
      if (selectedPort === null) {
        throw new Error(
          `[electron-vite] 当前平台 (${process.platform}) 的 Renderer Dev Server 子槽位 [${slot.basePort}~${slot.maxPort}] 已全部被占用（基准槽位 ${basePort}），请释放占用进程或通过非 10 倍数 PORT 环境变量显式指定端口。`
        )
      }
      devPort = selectedPort
    } else {
      devPort = slot.basePort
    }
  }
  process.env.PORT = String(devPort)
  console.log(`🌐 [electron-vite] Renderer Dev Server 绑定端口: ${devPort}`)

  // 获取 package.json 的版本号
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8'))

  // 动态解析 @pro 路径：存在 pro/src 时指向闭源 Pro 模块，不存在时回退至 src/shared/pro-stub 存根
  const resolveProAlias = (): string => {
    const proSrcDir = path.resolve(__dirname, 'pro/src')
    const proStubDir = path.resolve(__dirname, 'src/shared/pro-stub')
    if (fs.existsSync(proSrcDir)) {
      console.log(`🔒 [Vite] 开启 Pro 专业版模块解析: ${proSrcDir}`)
      return proSrcDir
    }
    console.log(`🌐 [Vite] 未发现 Pro 模块，降级解析至开源存根: ${proStubDir}`)
    return proStubDir
  }
  const proAliasDir = resolveProAlias()

  const baseBundledDeps = [
    '@firefly/shared',
    '@firefly/types',
    '@firefly/core-engine',
    '@firefly/electron-llamaIndex-service',
    '@firefly/server',
    '@firefly/i18n-content',
    'clsx',
    'tailwind-merge',
    '@voerkai18n/runtime',
    '@voerkai18n/react',
    '@voerkai18n/formatters'
  ]

  const productionBundledDeps = [
    'ajv',
    'electron-conf',
    'react',
    'react-dom',
    'react-router-dom',
    '@radix-ui/react-alert-dialog',
    '@radix-ui/react-checkbox',
    '@radix-ui/react-dialog',
    '@radix-ui/react-label',
    '@radix-ui/react-radio-group',
    '@radix-ui/react-select',
    '@radix-ui/react-slot',
    '@radix-ui/react-switch',
    '@radix-ui/react-tabs',
    '@posthog/react',
    'lucide-react',
    'zustand',
    'zod',
    'canvas-confetti',
    'fix-path',
    'shell-path',
    'shell-env',
    'execa',
    'fs-extra',
    'chokidar',
    'textract',
    'unzipper',
    'posthog-node',
    // 'exifr',
    'libreoffice-convert',
    'node-machine-id',
    'llamaindex',
    'setimmediate',
    'jschardet',
    // 纯 JS 运行时依赖：源码以 require/import 裸模块引用，external 化后打包态在 ASAR 里解析不到实体
    // （jszip 被 offline-package/archive 链路使用，electron-updater 是自动更新唯一入口，unzipper 用于
    //  file-download-service 的单通道流式解压）→ 交给 rollup 内联，彻底消除 MODULE_NOT_FOUND
    'jszip',
    'electron-updater',
    'undici',
    'uuid',
    'yauzl'
  ]

  const bundledDeps = isProd ? [...baseBundledDeps, ...productionBundledDeps] : baseBundledDeps

  const assetsDir = fs.existsSync(path.resolve(__dirname, 'assets'))
    ? path.resolve(__dirname, 'assets')
    : path.resolve(__dirname, '../../assets')

  return {
    main: {
      publicDir: assetsDir,
      // 主进程切换为 esbuild 压缩，与原 terser 配置等价剥离 console/debugger 与注释
      esbuild:
        isProd && !isFastBuild
          ? {
              drop: ['console', 'debugger'],
              legalComments: 'none'
            }
          : undefined,
      plugins: [
        rewriteRelativeRequire,
        // unzipper 内联后其未使用的 Open.s3 分支含可选 require('@aws-sdk/client-s3')，
        // 桌面端仅使用 unzipper.Open.file()，将可选 S3 依赖桩化避免向 ASAR 泄漏悬空裸模块引用
        {
          name: 'stub-unzipper-optional-s3',
          enforce: 'pre' as const,
          resolveId(source: string) {
            if (source === '@aws-sdk/client-s3') {
              return '\0stub-unzipper-optional-s3'
            }
            return null
          },
          load(id: string) {
            if (id === '\0stub-unzipper-optional-s3') {
              return 'export default {};'
            }
            return null
          }
        },
        // IO-02 生产构建硬剥离：即使入口存在条件引用，生产打包也不把 dev-only 插桩层打入产物
        {
          name: 'strip-dev-sync-io-instrument',
          enforce: 'pre' as const,
          resolveId(source: string) {
            if (isProd && /(?:^|[\\/])infra[\\/]fs[\\/]instrument(?:\.[mc]?[jt]s)?$/.test(source)) {
              return '\0noop-sync-io-instrument'
            }
            return null
          },
          load(id: string) {
            if (id === '\0noop-sync-io-instrument') {
              return 'export {}'
            }
            return null
          }
        },
        {
          name: 'copy-jieba-wasm',
          // 在 Rollup 落盘后拷贝 wasm 到 <outDirName>/main/，确保 emptyOutDir: true 时不被清空
          closeBundle() {
            if (!jiebaWasmPath || !fs.existsSync(jiebaWasmPath)) return
            const destDir = path.resolve(__dirname, outDirName, 'main')
            if (!fs.existsSync(destDir)) {
              fs.mkdirSync(destDir, { recursive: true })
            }
            const dest = path.join(destDir, 'jieba_rs_wasm_bg.wasm')
            fs.copyFileSync(jiebaWasmPath, dest)
            console.log(`[vite-config] ✅ 已拷贝 jieba_rs_wasm_bg.wasm`)
          }
        },
        {
          // 构建期统一门禁与外置依赖清单导出：
          // 1) 严禁设置 enforce: 'post'，确保在 vite:bytecode (enforce:'post') 转换 protected chunk 之前采集明文 AST 与字面量；
          // 2) 输出至 out_build/ 外部的 build/.external-requires.json，免疫 bla-agents 覆写 out_build/；
          // 3) 保留悬空相对 require 构建期硬门禁。
          name: 'ff-main-bundle-audit',
          apply: 'build',
          enforce: 'pre',
          buildStart() {
            // 每次构建启动前先删除陈旧的 build/.external-requires.json，杜绝 full -> search_free 串联串味
            const staleManifestPath = path.resolve(__dirname, 'build', '.external-requires.json')
            try {
              if (fs.existsSync(staleManifestPath)) {
                fs.unlinkSync(staleManifestPath)
              }
            } catch (err) {
              console.warn(
                `[vite-config] ⚠️ 清理陈旧 .external-requires.json 失败: ${(err as Error).message}`
              )
            }
          },
          generateBundle(_options, bundle) {
            const dangling: string[] = []
            const builtins = new Set([
              ...builtinModules,
              ...builtinModules.map(m => `node:${m}`),
              'electron',
              'original-fs'
            ])
            const packagesMap: Record<string, Set<string>> = {}
            const protectedChunks = new Set<string>()
            const bundleFileSet = new Set(Object.keys(bundle).map(k => k.replace(/\\/g, '/')))

            // 使用 TypeScript 词法扫描器跳过注释/字符串字面量，仅提取真实的相对 require('./...') 调用
            const collectRelativeRequires = (code: string): string[] => {
              const specs: string[] = []
              const scanner = ts.createScanner(
                ts.ScriptTarget.Latest,
                /* skipTrivia */ true,
                ts.LanguageVariant.Standard,
                code
              )
              let prevKind = ts.SyntaxKind.Unknown
              let kind = scanner.scan()
              while (kind !== ts.SyntaxKind.EndOfFileToken) {
                if (
                  kind === ts.SyntaxKind.Identifier &&
                  scanner.getTokenText() === 'require' &&
                  prevKind !== ts.SyntaxKind.DotToken &&
                  prevKind !== ts.SyntaxKind.QuestionDotToken &&
                  prevKind !== ts.SyntaxKind.FunctionKeyword
                ) {
                  const next1 = scanner.scan()
                  if (next1 === ts.SyntaxKind.OpenParenToken) {
                    const next2 = scanner.scan()
                    if (next2 === ts.SyntaxKind.StringLiteral) {
                      const spec = scanner.getTokenValue()
                      const next3 = scanner.scan()
                      if (
                        next3 === ts.SyntaxKind.CloseParenToken &&
                        (spec.startsWith('./') || spec.startsWith('../'))
                      ) {
                        specs.push(spec)
                      }
                      prevKind = next3
                      kind = scanner.scan()
                      continue
                    }
                    prevKind = next2
                    kind = scanner.scan()
                    continue
                  }
                  prevKind = next1
                  kind = scanner.scan()
                  continue
                }
                prevKind = kind
                kind = scanner.scan()
              }
              return specs
            }

            // 排除 Rollup CJS 产出的合法内部 chunk 互引（以及 vite:bytecode 注入的 loader/.jsc）
            const isResolvedInBundle = (chunkFile: string, spec: string): boolean => {
              const baseDir = path.posix.dirname(chunkFile)
              const target = path.posix.normalize(
                baseDir === '.' ? spec : path.posix.join(baseDir, spec)
              )
              if (target === '..' || target.startsWith('../')) return false
              if (target === 'bytecode-loader.cjs') return true
              return (
                bundleFileSet.has(target) ||
                bundleFileSet.has(`${target}.js`) ||
                bundleFileSet.has(`${target}.cjs`) ||
                bundleFileSet.has(`${target}.mjs`) ||
                bundleFileSet.has(`${target}.json`) ||
                bundleFileSet.has(`${target}/index.js`) ||
                (target.endsWith('.js') && bundleFileSet.has(target.replace(/\.js$/, '.jsc'))) ||
                (target.endsWith('.jsc') && bundleFileSet.has(target.replace(/\.jsc$/, '.js')))
              )
            }

            const recordExternalPkg = (spec: string, chunkFile: string) => {
              if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('\0')) {
                return
              }
              const normSpec = spec.replace(/\\/g, '/')
              // Rollup 的 chunk.imports / dynamicImports 包含内部 chunk 文件名（不带 ./ 前缀），必须排除
              if (bundleFileSet.has(normSpec)) return
              if (builtins.has(spec)) return
              const pkg = spec.startsWith('@')
                ? spec.split('/').slice(0, 2).join('/')
                : spec.split('/')[0]
              if (!pkg || builtins.has(pkg)) return
              if (!packagesMap[pkg]) packagesMap[pkg] = new Set()
              packagesMap[pkg].add(chunkFile)
            }

            for (const [fileName, output] of Object.entries(bundle)) {
              const normalized = fileName.replace(/\\/g, '/')
              if (output.type !== 'chunk') {
                if (/^protected-.*\.jsc$/.test(normalized)) {
                  protectedChunks.add(normalized)
                }
                continue
              }
              if (/^protected-.*\.js$/.test(normalized)) {
                protectedChunks.add(normalized.replace(/\.js$/, '.jsc'))
              }

              // 1) 悬空相对 require 检查（跳过注释字面量，并放行 Rollup CJS 产出的合法内部 chunk 互引）
              const unresolvedRel = collectRelativeRequires(output.code).filter(
                spec => !isResolvedInBundle(normalized, spec)
              )
              if (unresolvedRel.length > 0) {
                const sample = Array.from(new Set(unresolvedRel)).slice(0, 3).join(', ')
                dangling.push(`${normalized} ×${unresolvedRel.length} (${sample})`)
              }

              // 2) Rollup AST 外置依赖（覆盖静态 import 与动态 import()）
              for (const imp of [...(output.imports || []), ...(output.dynamicImports || [])]) {
                recordExternalPkg(imp, normalized)
              }
              // 3) 代码内 require('...') 与 import('...') 字面量兜底
              for (const m of output.code.matchAll(
                /(?:\brequire|\bimport)\(\s*(['"])([^'"]+)\1\s*\)/g
              )) {
                recordExternalPkg(m[2], normalized)
              }
            }

            const manifestDir = path.resolve(__dirname, 'build')
            fs.mkdirSync(manifestDir, { recursive: true })
            const manifestPath = path.join(manifestDir, '.external-requires.json')
            const currentEdition =
              process.env.FIREFLY_EDITION === 'search_free' ? 'search_free' : 'full'
            const buildId =
              process.env.ALIGHT_BUILD_ID ||
              process.env.GITHUB_SHA ||
              process.env.BUILD_ID ||
              `build-${Date.now()}`
            const serializedPackages: Record<string, string[]> = {}
            for (const pkg of Object.keys(packagesMap).sort()) {
              serializedPackages[pkg] = Array.from(packagesMap[pkg]).sort()
            }
            fs.writeFileSync(
              manifestPath,
              JSON.stringify(
                {
                  schemaVersion: 2,
                  edition: currentEdition,
                  buildId,
                  generatedAt: new Date().toISOString(),
                  protectedChunks: Array.from(protectedChunks).sort(),
                  packages: serializedPackages
                },
                null,
                2
              ),
              'utf8'
            )

            if (currentEdition === 'search_free') {
              const leakedFullOnly = Object.keys(serializedPackages).filter(pkg =>
                FULL_ONLY_DEP_SET.has(pkg)
              )
              if (leakedFullOnly.length > 0) {
                this.error(`[search_free] main 产物泄漏仅 Full 依赖: ${leakedFullOnly.join(', ')}`)
              }
            }

            if (dangling.length > 0) {
              const detail = dangling.join('、')
              if (process.env.FF_STRICT_REQUIRE_GUARD !== '0') {
                this.error(`main 产物中残留悬空相对 require：${detail}`)
              } else {
                console.warn(
                  `[vite-config] ⚠️ main 产物中仍有悬空相对 require（已由 FF_STRICT_REQUIRE_GUARD=0 临时放行）：${detail}`
                )
              }
            }
          }
        },
        {
          name: 'clean-in-source-artifacts',
          buildStart() {
            cleanInSourceArtifacts(path.resolve(__dirname, 'src'))
            const proPackagesDir = path.resolve(__dirname, 'pro/packages')
            if (fs.existsSync(proPackagesDir)) {
              cleanInSourceArtifacts(proPackagesDir)
            }
          }
        },
        createSearchFreeFullOnlyStubPlugin(),
        {
          // search_free 构建期隔离：electron-llamaIndex-service 桶文件同时导出共享 infra 与生成式单例，
          // full-generative-adapter 已被编译期 DCE 剔除，此处通过 resolveId/load 将 LlamaIndexAIService
          // 重定向至空虚拟模块，彻底阻断 Rollup 将 LlamaIndexAIService / llama-service-lifecycle 拉入主进程闭包（Spec §3.1 / Ticket 03）
          name: 'strip-search-free-generative-barrel',
          enforce: 'pre' as const,
          resolveId(source: string, importer?: string) {
            if (process.env.FIREFLY_EDITION !== 'search_free') return null
            const normalizedSource = source.replace(/\\/g, '/').toLowerCase()
            const normalizedImporter = (importer || '').replace(/\\/g, '/').toLowerCase()
            if (
              normalizedSource === './llamaindexaiservice' ||
              normalizedSource.endsWith('/llamaindexaiservice') ||
              normalizedSource.endsWith('/llamaindexaiservice.ts') ||
              (normalizedImporter.includes('electron-llamaindex-service') &&
                normalizedSource.includes('llama-service-lifecycle'))
            ) {
              return '\0search-free-empty-generative'
            }
            return null
          },
          load(id: string) {
            if (id === '\0search-free-empty-generative') {
              return 'export const LlamaIndexAIService = undefined;\n'
            }
            return null
          }
        },
        {
          name: 'emit-main-bundle-module-ids',
          generateBundle(_options: unknown, bundle: Record<string, any>) {
            const chunks: Record<string, string[]> = {}
            for (const [fileName, output] of Object.entries(bundle)) {
              if (output && output.type === 'chunk' && output.modules) {
                chunks[fileName] = Object.keys(output.modules)
                  .map(id => {
                    const clean = id.split('?')[0].replace(/^\0/, '')
                    const rel = path.isAbsolute(clean) ? path.relative(__dirname, clean) : clean
                    return rel.replace(/\\/g, '/')
                  })
                  .sort()
              }
            }
            const manifest = {
              schemaVersion: 1,
              edition: process.env.FIREFLY_EDITION === 'search_free' ? 'search_free' : 'full',
              chunks
            }
            const targetPath = path.resolve(__dirname, outDirName, 'main', 'bundle-module-ids.json')
            fs.mkdirSync(path.dirname(targetPath), { recursive: true })
            fs.writeFileSync(targetPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
          }
        }
      ],
      define: {
        __IS_DEV__: JSON.stringify(!isProd),
        __IS_PROD__: JSON.stringify(isProd),
        __FIREFLY_EDITION__: JSON.stringify(
          process.env.FIREFLY_EDITION === 'search_free' ? 'search_free' : 'full'
        ),
        __BUILD_CHANNEL__: JSON.stringify(
          isProd ? 'production' : mode === 'canary' || mode === 'staging' ? 'staging' : 'dev'
        ),
        __AI_ENGINE__: JSON.stringify(process.env.AI_ENGINE || env.AI_ENGINE || 'llama.cpp'),
        __APP_VERSION__: JSON.stringify(pkg.version),
        // 单一通用母包构建（Spec §2.1 / ADR-0083）：默认不注入 __BUILD_REGION__（保持 undefined），
        // 由主进程区域状态机在运行时决议区域，严禁在构建期写死 CN/INTL
        __BUILD_REGION__: 'undefined',
        __BUILD_LABEL__: JSON.stringify(__BUILD_LABEL__),
        // E2E DCE 门控（Spec §4.5 build:e2e-packaged=true / build:prod=false）
        __FF_E2E__: JSON.stringify(process.env.FF_E2E_MODE === '1'),
        'process.env.APP_ENV': JSON.stringify(env.APP_ENV || mode),
        'process.env.AI_ENGINE': JSON.stringify(
          process.env.AI_ENGINE || env.AI_ENGINE || 'llama.cpp'
        ),
        'process.env.SUPABASE_URL': JSON.stringify(env.SUPABASE_URL || env.VITE_SUPABASE_URL || ''),
        // Spec §4.5：APP_SECRET_KEY 取值修正，优先读运行时环境变量，回退至 .env（防止测试包触发 FATAL: Missing APP_SECRET_KEY）
        'process.env.APP_SECRET_KEY': JSON.stringify(
          process.env.APP_SECRET_KEY || env.APP_SECRET_KEY || ''
        ),
        'process.env.SUPABASE_ANON_KEY': JSON.stringify(
          env.SUPABASE_ANON_KEY || env.VITE_SUPABASE_ANON_KEY || ''
        ),
        'process.env.VITE_POSTHOG_HOST': JSON.stringify(env.VITE_POSTHOG_HOST || ''),
        'process.env.VITE_POSTHOG_KEY': JSON.stringify(env.VITE_POSTHOG_KEY || ''),
        'process.env.ENABLE_POSTHOG': JSON.stringify(
          env.ENABLE_POSTHOG || process.env.ENABLE_POSTHOG || 'false'
        ),
        'process.env.LICENSE_PUBLIC_KEY': JSON.stringify(env.LICENSE_PUBLIC_KEY || ''),
        // Pro 匿名管道 AEAD 握手密钥分片与 EXPECTED_KEY_EPOCH（仅限 main.define；严禁注入 preload / renderer）
        ...(fs.existsSync(path.resolve(__dirname, 'pro/src'))
          ? buildProKeyMainDefine({
              isProd,
              command,
              env: { ...env, ...process.env }
            })
          : {})
      },
      resolve: {
        extensions: SOURCE_EXTENSIONS,
        alias: {
          '@': path.resolve(__dirname, 'src'),
          '@app': path.resolve(__dirname, 'src'),
          '@lib': path.resolve(__dirname, 'src/renderer/lib'),
          '@renderer': path.resolve(__dirname, 'src/renderer'),
          '@hooks': path.resolve(__dirname, 'src/renderer/hooks'),
          '@components': path.resolve(__dirname, 'src/renderer/components'),
          '@stores': path.resolve(__dirname, 'src/renderer/stores'),
          '@assets': path.resolve(__dirname, 'src/renderer/assets'),
          '@core': resolvePackageSrc('core-engine'),
          '@type': path.resolve(__dirname, 'src/types'),
          '@shared': path.resolve(__dirname, 'src/shared'),
          '@runtime': path.resolve(__dirname, 'src/electron/runtime-services'),
          '@firefly/shared': resolvePackageSrc('shared'),
          '@firefly/types': resolvePackageSrc('types'),
          '@firefly/core-engine': resolvePackageSrc('core-engine'),
          '@firefly/electron-llamaIndex-service': resolvePackageSrc('electron-llamaIndex-service'),
          '@firefly/server': resolvePackageSrc('server'),
          '@firefly/i18n-content': resolvePackageSrc('i18n-content'),
          '@pro': proAliasDir,
          '@pro/*': path.resolve(proAliasDir, '*'),
          ...(fs.existsSync(path.resolve(__dirname, 'node_modules/yauzl/index.js'))
            ? { yauzl: fs.realpathSync(path.resolve(__dirname, 'node_modules/yauzl/index.js')) }
            : {}),
          ...(fs.existsSync(path.resolve(__dirname, 'node_modules/fix-path/index.js'))
            ? {
                'fix-path': fs.realpathSync(
                  path.resolve(__dirname, 'node_modules/fix-path/index.js')
                )
              }
            : {}),
          ...(fs.existsSync(path.resolve(__dirname, 'node_modules/shell-path/index.js'))
            ? {
                'shell-path': fs.realpathSync(
                  path.resolve(__dirname, 'node_modules/shell-path/index.js')
                )
              }
            : {}),
          ...(fs.existsSync(path.resolve(__dirname, 'node_modules/shell-env/index.js'))
            ? {
                'shell-env': fs.realpathSync(
                  path.resolve(__dirname, 'node_modules/shell-env/index.js')
                )
              }
            : {}),
          ...(fs.existsSync(path.resolve(__dirname, 'node_modules/chokidar/index.js'))
            ? {
                chokidar: fs.realpathSync(path.resolve(__dirname, 'node_modules/chokidar/index.js'))
              }
            : {}),
          ...(fs.existsSync(path.resolve(__dirname, 'node_modules/fs-extra/lib/index.js'))
            ? {
                'fs-extra': fs.realpathSync(
                  path.resolve(__dirname, 'node_modules/fs-extra/lib/index.js')
                )
              }
            : {}),
          react: resolveNodeModule('react'),
          'react-dom': resolveNodeModule('react-dom')
        }
      },
      build: {
        emptyOutDir: command === 'build',
        outDir: `${outDirName}/main`,
        // 显式禁用主进程 sourcemap，防止构建期注入的密钥分片通过 .map 泄露（Spec §3.4 / AC-5）
        sourcemap: false,
        // 当 NO_MAIN_RESTART=true 时禁用 watch，避免代码变化后自动重启应用
        watch: noMainRestart
          ? null
          : {
              // 在 Windows 上使用普通模式，排除多语言生成产物与渲染层文案变动，避免触发主进程重启与热更新卡死
              chokidar: {
                ignored: [
                  '**/node_modules/**',
                  `**/${outDirName}/**`,
                  '**/dist/**',
                  '**/.git/**',
                  '**/languages/messages/idMap.json',
                  '**/languages/translates/**',
                  '**/packages/shared/src/languages/messages/**',
                  '**/apps/desktop/src/languages/messages/**',
                  '**/pro/scripts/**',
                  '**/pro/build/extraResources/**'
                ]
              }
            },
        externalizeDeps: {
          exclude: bundledDeps
        },
        bytecode:
          isProd &&
          !isFastBuild &&
          process.env.IS_INTEGRATION_TEST !== 'true' &&
          process.env.TEST !== 'true'
            ? {
                chunkAlias: 'protected',
                transformArrowFunctions: false
              }
            : false,
        commonjsOptions: {
          strictRequires: true,
          defaultIsModuleExports: 'auto',
          // 防止 Rollup 将 undici/lib/util/runtime-features.js 内部的懒加载 require('node:sqlite')
          // 静态提升至主进程 chunk 顶层，导致 Linux (Electron 32 / Node 20.18，无 node:sqlite) 启动即崩溃
          ignore: ['node:sqlite']
        },
        minify: isProd && !isFastBuild ? 'esbuild' : false,
        lib: {
          // 多入口：主进程入口 + 图标提取子进程入口
          // icon-extractor-worker 作为独立入口编译为 out_build/main/icon-extractor-worker.js，
          // 供主进程通过 child_process.fork() 拉起，将 Windows Shell COM 调用隔离出主进程
          entry: {
            main: 'src/electron/main/index.ts',
            'icon-extractor-worker': 'src/electron/main/icon-extractor-worker.ts',
            'analysis-orchestrator-worker':
              'src/electron/runtime-services/analysis-queue-service/worker-orchestrator/orchestrator-thread.ts',
            // Stage2 S-B（工单 05）：utilityProcess 独立写进程入口，
            // 编译为 out_build/main/analysis-db-writer-process.js 供 AnalysisDbWriterProcess 拉起
            'analysis-db-writer-process':
              'src/electron/runtime-services/analysis-queue-service/worker-orchestrator/writer-process-entry.ts',
            // Stage2 S-C（工单 06）：验收工具入口，编译为 out_build/main/analysis-db-writer-host.js
            // 供真机验收探针以真实编译产物驱动宿主与写集执行器（混沌注入/量化对照）
            'analysis-db-writer-host':
              'src/electron/runtime-services/analysis-queue-service/worker-orchestrator/writer-process-host-export.ts',
            // 离线总包解包 worker_threads 入口（此前缺失 → 打包态只能回落到源码 .ts 路径，必然找不到）：
            // 编译为 out_build/main/bundle-extractor-worker.js，供 BundleExtractorDispatcher 拉起
            'bundle-extractor-worker':
              'src/electron/runtime-services/modular-resource/workers/bundle-extractor-worker.ts',
            // P1-3 模块目录字节统计 worker_threads 入口：编译为 out_build/main/module-size-worker.js
            'module-size-worker':
              'src/electron/runtime-services/modular-resource/workers/module-size-worker.ts'
          },
          formats: ['cjs']
        },
        rollupOptions: {
          output: {
            // main 入口固定输出 main.js（package.json 的 main 字段依赖此文件名），
            // 其余入口按入口名输出，保证 worker 产物文件名与 fork() 路径可预测
            entryFileNames: chunkInfo => (chunkInfo.name === 'main' ? 'main.js' : '[name].js'),
            manualChunks(id): string | void {
              // 将 i18n-content 逐条段落动态导入按语种合并（保留各语种 index.ts 在主入口以维持按语种懒加载），
              // 避免吐出 ~1,670 个碎块 chunk 被 CI BLA 加固按文件逐个注入样板代码导致 ASAR 暴涨
              const i18nParagraphMatch = id.match(
                /[\\/]i18n-content[\\/](?:src|dist)[\\/]languages[\\/]paragraphs[\\/]([^\\/]+)[\\/](?!index(?:\.[cm]?[jt]s)?$)[^\\/]+$/
              )
              if (i18nParagraphMatch) {
                return `i18n-paragraphs-${i18nParagraphMatch[1]}`
              }
              if (!isProd) return
              const normalizedId = id.replace(/\\/g, '/')
              if (
                normalizedId.includes('apps/server') ||
                normalizedId.includes('packages/shared') ||
                normalizedId.includes('packages/electron-llamaIndex-service') ||
                normalizedId.includes('pro/packages/server') ||
                normalizedId.includes('pro/packages/shared') ||
                normalizedId.includes('pro/packages/electron-llamaIndex-service') ||
                normalizedId.includes('pro/src/omni/pro-handshake') ||
                normalizedId.includes('license-service') ||
                normalizedId.includes('license-utils')
              ) {
                // @pitfall: pro/src/omni/pro-handshake 必须留在 'protected' chunk 经 vite:bytecode 编译为 .jsc，严禁移出导致 8B 密钥分片明文落入 out_build/main/main.js
                return 'protected'
              }
            }
          },
          external: [
            'electron',
            'electron-log',
            'better-sqlite3',
            'sharp',
            'extract-file-icon',
            'pdf-poppler',
            'canvas',
            'exiftool-vendored',
            'exiftool-vendored.exe',
            'llamaindex',
            '@llamaindex/openai',
            'node-llama-cpp',
            'bindings',
            'mongodb',
            'kerberos',
            'path',
            'fs',
            'os',
            'crypto',
            'stream',
            'util',
            'events',
            'onnxruntime-node',
            // music-metadata 是纯 ESM 包（type: module），commonjs 插件无法处理，
            // 必须声明为 external，由 Node.js 运行时通过动态 import() 加载
            'music-metadata',
            // fsevents 是 macOS 专属的原生文件监听模块，仅在 macOS 上由 chokidar 使用，
            // Windows/Linux 上 chokidar 使用 fs.watch 等替代方案，
            // 必须声明为 external 以防止打包器将其原生二进制文件（.node）错误地捆绑进构建产物，
            // 否则在 Windows 上运行时会报 "not a valid Win32 application" 错误
            'fsevents'
          ].filter(
            dep => process.env.FIREFLY_EDITION !== 'search_free' || !FULL_ONLY_DEP_SET.has(dep)
          )
        }
      }
    },
    preload: {
      define: {
        __IS_DEV__: JSON.stringify(!isProd),
        __IS_PROD__: JSON.stringify(isProd),
        __FIREFLY_EDITION__: JSON.stringify(
          process.env.FIREFLY_EDITION === 'search_free' ? 'search_free' : 'full'
        ),
        __APP_VERSION__: JSON.stringify(pkg.version),
        __BUILD_LABEL__: JSON.stringify(__BUILD_LABEL__),
        // E2E DCE 门控（Spec §4.5）：与 main 保持一致，确保 preload 中的 __e2e_probe_bridge 在 build:prod 时被 DCE 剥离
        __FF_E2E__: JSON.stringify(process.env.FF_E2E_MODE === '1'),
        'process.env.APP_ENV': JSON.stringify(env.APP_ENV || mode)
      },
      resolve: {
        extensions: SOURCE_EXTENSIONS,
        alias: {
          '@': path.resolve(__dirname, 'src'),
          '@app': path.resolve(__dirname, 'src'),
          '@lib': path.resolve(__dirname, 'src/renderer/lib'),
          '@renderer': path.resolve(__dirname, 'src/renderer'),
          '@hooks': path.resolve(__dirname, 'src/renderer/hooks'),
          '@components': path.resolve(__dirname, 'src/renderer/components'),
          '@stores': path.resolve(__dirname, 'src/renderer/stores'),
          '@assets': path.resolve(__dirname, 'src/renderer/assets'),
          '@type': path.resolve(__dirname, 'src/types'),
          '@shared': path.resolve(__dirname, 'src/shared'),
          '@runtime': path.resolve(__dirname, 'src/electron/runtime-services'),
          '@firefly/shared': resolvePackageSrc('shared', 'src/index.browser'),
          '@firefly/types': resolvePackageSrc('types'),
          '@firefly/core-engine': resolvePackageSrc('core-engine'),
          '@firefly/electron-llamaIndex-service': resolvePackageSrc('electron-llamaIndex-service'),
          '@firefly/server': resolvePackageSrc('server'),
          '@firefly/i18n-content': resolvePackageSrc('i18n-content'),
          '@pro': proAliasDir,
          '@pro/*': path.resolve(proAliasDir, '*'),
          ...(fs.existsSync(path.resolve(__dirname, 'node_modules/yauzl/index.js'))
            ? { yauzl: fs.realpathSync(path.resolve(__dirname, 'node_modules/yauzl/index.js')) }
            : {}),
          ...(fs.existsSync(path.resolve(__dirname, 'node_modules/fix-path/index.js'))
            ? {
                'fix-path': fs.realpathSync(
                  path.resolve(__dirname, 'node_modules/fix-path/index.js')
                )
              }
            : {}),
          ...(fs.existsSync(path.resolve(__dirname, 'node_modules/shell-path/index.js'))
            ? {
                'shell-path': fs.realpathSync(
                  path.resolve(__dirname, 'node_modules/shell-path/index.js')
                )
              }
            : {}),
          ...(fs.existsSync(path.resolve(__dirname, 'node_modules/shell-env/index.js'))
            ? {
                'shell-env': fs.realpathSync(
                  path.resolve(__dirname, 'node_modules/shell-env/index.js')
                )
              }
            : {}),
          ...(fs.existsSync(path.resolve(__dirname, 'node_modules/chokidar/index.js'))
            ? {
                chokidar: fs.realpathSync(path.resolve(__dirname, 'node_modules/chokidar/index.js'))
              }
            : {}),
          ...(fs.existsSync(path.resolve(__dirname, 'node_modules/fs-extra/lib/index.js'))
            ? {
                'fs-extra': fs.realpathSync(
                  path.resolve(__dirname, 'node_modules/fs-extra/lib/index.js')
                )
              }
            : {}),
          react: resolveNodeModule('react'),
          'react-dom': resolveNodeModule('react-dom')
        }
      },
      plugins: [createSearchFreeFullOnlyStubPlugin(), rewriteRelativeRequire],
      build: {
        emptyOutDir: command === 'build',
        sourcemap: !isProd,
        outDir: `${outDirName}/preload`,
        // 当 NO_MAIN_RESTART=true 时禁用 watch，避免代码变化后自动重启应用
        watch: noMainRestart
          ? null
          : {
              chokidar: {
                ignored: [
                  '**/node_modules/**',
                  `**/${outDirName}/**`,
                  '**/dist/**',
                  '**/.git/**',
                  '**/languages/messages/idMap.json',
                  '**/languages/translates/**',
                  '**/pro/packages/shared/src/languages/messages/**',
                  '**/apps/desktop/src/languages/messages/**'
                ]
              }
            },
        externalizeDeps: {
          exclude: bundledDeps
        },
        bytecode: false,
        commonjsOptions: {
          strictRequires: true,
          defaultIsModuleExports: 'auto',
          // 防止 Rollup 将 undici/lib/util/runtime-features.js 内部的懒加载 require('node:sqlite')
          // 静态提升至主进程 chunk 顶层，导致 Linux (Electron 32 / Node 20.18，无 node:sqlite) 启动即崩溃
          ignore: ['node:sqlite']
        },
        lib: {
          entry: 'src/electron/preload.ts',
          formats: ['cjs']
        },
        rollupOptions: {
          external: ['electron'],
          output: {
            // 防御性冗余配置：强制将所有动态依赖内联至单文件，防止未来误引产生外部 chunk
            inlineDynamicImports: true
          }
        }
      }
    },
    renderer: {
      root: path.resolve(__dirname),
      worker: {
        format: 'es'
      },
      optimizeDeps: {
        // jieba-wasm 浏览器版通过 new URL('jieba_rs_wasm_bg.wasm', import.meta.url) 定位 wasm，
        // 若被 Vite 预构建进 .vite/deps/ 会丢失相对 wasm 文件导致初始化失败
        exclude: ['jieba-wasm'],
        include: [
          'jszip',
          'jszip > jszip/dist/jszip.min.js',
          'localforage',
          'lodash',
          '@file-viewer/renderer-cad',
          '@file-viewer/renderer-3d',
          '@file-viewer/renderer-dicom',
          '@file-viewer/renderer-drawing',
          '@file-viewer/renderer-mindmap',
          '@file-viewer/renderer-typst',
          '@file-viewer/renderer-eda',
          '@file-viewer/renderer-data',
          '@file-viewer/renderer-epub',
          '@file-viewer/renderer-geo',
          '@file-viewer/renderer-signature'
        ]
      },
      publicDir: path.resolve(__dirname, 'public'),
      plugins: [
        rewriteRelativeRequire,
        tailwindcss(),
        cssLogicalRtlPlugin(),
        voerkai18nVitePlugin(),
        react(),
        isProd && {
          // 清理 Vite 从 public/file-viewer 预拷贝进 out_build/renderer/file-viewer 的已打 CSP 补丁脚本，
          // 避免 @file-viewer/vite-plugin >=3.4 在 closeBundle 校验字节一致性时误报 Asset owners conflict；
          // 随后由 closeBundle(order: 'post') 阶段的 patchOcctCspPlugin / patchLibredwgCspPlugin 重新原地打补丁。
          name: 'ff-clear-csp-patched-viewer-assets',
          apply: 'build',
          closeBundle: {
            order: 'pre',
            sequential: true,
            handler() {
              const viewerRoot = path.resolve(__dirname, outDirName, 'renderer', 'file-viewer')
              for (const rel of [
                path.join('wasm', 'model', 'occt-import-js.js'),
                path.join('wasm', 'cad', 'libredwg-web.js')
              ]) {
                const target = path.join(viewerRoot, rel)
                if (fs.existsSync(target)) {
                  try {
                    fs.unlinkSync(target)
                  } catch (err) {
                    console.warn(
                      `[vite-config] ⚠️ 预清理 CSP 补丁产物失败 (${target}): ${(err as Error).message}`
                    )
                  }
                }
              }
            }
          }
        },
        isProd && // 如果开启会导致开发模式启动非常慢
          fileViewerRenderers({
            preset: 'standard',
            autoPresets: false,
            renderers: [
              'cad',
              '3d',
              'dicom',
              'drawing',
              'mindmap',
              'typst',
              'eda',
              'data',
              'epub',
              'geo',
              'signature'
            ],
            scan: false,
            copyAssets: { baseDir: 'file-viewer' },
            chunkStrategy: 'renderer',
            inject: false
          }),
        {
          // 拦截 @file-viewer/vite-plugin 异步 closeBundle 回灌的版本化 CAD WASM 与 .map
          name: 'ff-prune-renderer-viewer-redundancy',
          apply: 'build',
          closeBundle: {
            order: 'post',
            sequential: true,
            handler() {
              const viewerRoot = path.resolve(__dirname, outDirName, 'renderer', 'file-viewer')
              if (!fs.existsSync(viewerRoot)) return
              const cadDir = path.join(viewerRoot, 'wasm', 'cad')
              if (fs.existsSync(cadDir)) {
                for (const entry of fs.readdirSync(cadDir, { withFileTypes: true })) {
                  if (entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name)) {
                    fs.rmSync(path.join(cadDir, entry.name), { recursive: true, force: true })
                  }
                }
              }
              const removeMaps = (dir: string) => {
                for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                  const full = path.join(dir, entry.name)
                  if (entry.isDirectory()) removeMaps(full)
                  else if (entry.name.endsWith('.map')) {
                    try {
                      fs.unlinkSync(full)
                    } catch (err) {
                      console.warn(
                        `[vite-config] ⚠️ 清理渲染产物 .map 失败 (${full}): ${(err as Error).message}`
                      )
                    }
                  }
                }
              }
              removeMaps(viewerRoot)
            }
          }
        },
        patchOcctCspPlugin({
          publicDir: path.resolve(__dirname, 'public'),
          outViewerDir: path.resolve(__dirname, outDirName, 'renderer', 'file-viewer')
        }),
        patchLibredwgCspPlugin({
          publicDir: path.resolve(__dirname, 'public'),
          outViewerDir: path.resolve(__dirname, outDirName, 'renderer', 'file-viewer')
        }),
        patchGltfDracoPlugin({
          publicDir: path.resolve(__dirname, 'public'),
          outViewerDir: path.resolve(__dirname, outDirName, 'renderer', 'file-viewer')
        }),
        createSearchFreeFullOnlyStubPlugin()
      ].filter(Boolean) as any,
      // 当 NO_MAIN_RESTART=true 时禁用 HMR 热更新
      // 强制 IPv4 地址避免 Windows 下 IPv6 (::1) 绑定权限问题
      // 使用配置的开发服务器端口避免 Windows 端口排除范围
      server: {
        host: '127.0.0.1',
        port: devPort,
        strictPort: true,
        fs: {
          allow: [
            path.resolve(__dirname),
            path.resolve(__dirname, '../..'),
            path.resolve(__dirname, '../../..')
          ]
        },
        watch: {
          ignored: [
            '**/node_modules/**',
            `**/${outDirName}/**`,
            '**/dist/**',
            '**/.git/**',
            '**/languages/messages/idMap.json',
            '**/languages/translates/**'
          ]
        },
        ...(noMainRestart ? { hmr: false } : {})
      },
      define: {
        __IS_DEV__: JSON.stringify(!isProd),
        __IS_PROD__: JSON.stringify(isProd),
        // 开发态 (command === 'serve') 下 Vite /@vite/env (env.mjs) 会执行 window[key] = value，
        // 而 preload.ts 已通过 contextBridge.exposeInMainWorld('__FIREFLY_EDITION__', ...) 挂载只读属性，
        // 两者冲突会抛出 Uncaught TypeError: Cannot assign to read only property '__FIREFLY_EDITION__'。
        // 仅在 build 态保留编译期 define（用于 Rollup DCE），开发态由 preload 只读透传。
        ...(command === 'build'
          ? {
              __FIREFLY_EDITION__: JSON.stringify(
                process.env.FIREFLY_EDITION === 'search_free' ? 'search_free' : 'full'
              )
            }
          : {}),
        __BUILD_CHANNEL__: JSON.stringify(
          isProd ? 'production' : mode === 'canary' || mode === 'staging' ? 'staging' : 'dev'
        ),
        __AI_ENGINE__: JSON.stringify(process.env.AI_ENGINE || env.AI_ENGINE || 'llama.cpp'),
        __APP_VERSION__: JSON.stringify(pkg.version),
        __BUILD_LABEL__: JSON.stringify(__BUILD_LABEL__),

        'process.env.APP_ENV': JSON.stringify(env.APP_ENV || mode),
        'process.env.AI_ENGINE': JSON.stringify(
          process.env.AI_ENGINE || env.AI_ENGINE || 'llama.cpp'
        ),
        VITE_POSTHOG_HOST: JSON.stringify(env.VITE_POSTHOG_HOST || ''),
        VITE_POSTHOG_KEY: JSON.stringify(env.VITE_POSTHOG_KEY || ''),
        VITE_ENABLE_POSTHOG: JSON.stringify(
          env.ENABLE_POSTHOG || process.env.ENABLE_POSTHOG || 'false'
        )
      },
      resolve: {
        extensions: SOURCE_EXTENSIONS,
        alias: [
          { find: '@', replacement: path.resolve(__dirname, 'src') },
          { find: '@app', replacement: path.resolve(__dirname, 'src') },
          { find: '@src', replacement: path.resolve(__dirname, 'src') },
          { find: '@renderer', replacement: path.resolve(__dirname, 'src/renderer') },
          { find: '@hooks', replacement: path.resolve(__dirname, 'src/renderer/hooks') },
          { find: '@components', replacement: path.resolve(__dirname, 'src/renderer/components') },
          { find: '@ui', replacement: path.resolve(__dirname, 'src/renderer/components/ui') },
          { find: '@lib', replacement: path.resolve(__dirname, 'src/renderer/lib') },
          { find: '@utils', replacement: path.resolve(__dirname, 'src/renderer/lib/utils') },
          { find: '@stores', replacement: path.resolve(__dirname, 'src/renderer/stores') },
          { find: '@assets', replacement: path.resolve(__dirname, 'src/renderer/assets') },
          { find: '@type', replacement: path.resolve(__dirname, 'src/types') },
          { find: '@shared', replacement: path.resolve(__dirname, 'src/shared') },
          { find: '@pro', replacement: proAliasDir },
          { find: '@pro/*', replacement: path.resolve(proAliasDir, '*') },
          {
            find: '@runtime',
            replacement: path.resolve(__dirname, 'src/electron/runtime-services')
          },
          {
            find: '@firefly/shared',
            replacement: resolvePackageSrc('shared', 'src/index.browser')
          },
          {
            find: '@firefly/types',
            replacement: resolvePackageSrc('types')
          },
          {
            find: '@firefly/core-engine',
            replacement: resolvePackageSrc('core-engine')
          },
          {
            find: '@firefly/electron-llamaIndex-service',
            replacement: resolvePackageSrc('electron-llamaIndex-service')
          },
          { find: '@firefly/server', replacement: resolvePackageSrc('server') },
          { find: '@firefly/i18n-content', replacement: resolvePackageSrc('i18n-content') },
          ...(resolveNodeModule('react') !== 'react'
            ? [{ find: 'react', replacement: resolveNodeModule('react') }]
            : []),
          ...(resolveNodeModule('react-dom') !== 'react-dom'
            ? [{ find: 'react-dom', replacement: resolveNodeModule('react-dom') }]
            : []),
          { find: 'jszip/dist/jszip.min.js', replacement: jszipMinPath },
          { find: 'jszip/dist/jszip', replacement: jszipMinPath },
          { find: 'jszip', replacement: jszipMinPath }
        ]
      },
      build: {
        outDir: `${outDirName}/renderer`,
        // R-W5A：渲染段 esbuild 压缩 + 目标与 CSS 目标显式对齐 Electron 内置 Chromium，
        // 避免向低版本降级产出冗余兼容代码；sourcemap 关闭以压缩首屏解析体积。
        target: 'chrome120',
        cssTarget: 'chrome120',
        minify: isFastBuild ? false : 'esbuild',
        cssMinify: !isFastBuild,
        sourcemap: false,
        reportCompressedSize: false,
        chunkSizeWarningLimit: 1500,
        rollupOptions: {
          input: {
            index: 'index.html',
            preview: 'preview.html'
          },
          external: ['electron'],
          output: {
            // 静态分包：仅对稳定的框架级依赖做显式分组（长缓存 + 首屏可并行下载）；
            // 其余模块（含重型预览器与 specialist renderer）继续沿用 Rollup 默认策略，
            // 由动态 import 天然形成按需 chunk，严禁把它们并入常驻首屏 vendor。
            manualChunks: (id: string) => {
              const i18nParagraphMatch = id.match(
                /[\\/]i18n-content[\\/](?:src|dist)[\\/]languages[\\/]paragraphs[\\/]([^\\/]+)[\\/](?!index(?:\.[cm]?[jt]s)?$)[^\\/]+$/
              )
              if (i18nParagraphMatch) {
                return `i18n-paragraphs-${i18nParagraphMatch[1]}`
              }
              if (!id.includes('node_modules')) return undefined
              if (
                /[\\/]node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler)[\\/]/.test(
                  id
                )
              ) {
                return 'react-vendor'
              }
              if (/[\\/]node_modules[\\/](zustand|use-sync-external-store)[\\/]/.test(id)) {
                return 'state-vendor'
              }
              if (
                /[\\/]node_modules[\\/](clsx|tailwind-merge|class-variance-authority|lucide-react)[\\/]/.test(
                  id
                )
              ) {
                return 'ui-vendor'
              }
              return undefined
            }
          }
        }
      }
    }
  }
})
