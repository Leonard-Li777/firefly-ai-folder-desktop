import { Walker, DepType, type Module } from 'flora-colossus'
import * as fs from 'node:fs'
import path from 'path'
import dotenv from 'dotenv'
import os from 'os'
import type { ForgeConfig } from '@electron-forge/shared-types'
import { MakerDeb } from '@electron-forge/maker-deb'
import { MakerDMG } from '@electron-forge/maker-dmg'
import { MakerRpm } from '@electron-forge/maker-rpm'
import { PublisherGithub } from '@electron-forge/publisher-github'
// @ts-ignore
import MakerNSIS from '@felixrieseberg/electron-forge-maker-nsis'
// import { VitePlugin } from "@electron-forge/plugin-vite";
import { FusesPlugin } from '@electron-forge/plugin-fuses'
import { FuseV1Options, FuseVersion } from '@electron/fuses'
import { NotaryToolPasswordCredentials } from '@electron/notarize/lib/types'
import { FULL_ONLY_EXTERNAL_DEPENDENCIES } from './src/shared/edition/edition-manifest'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const packageJson = require('./package.json')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const PRIVATE_RESOURCES_DIR =
  process.env.FIREFLY_PRIVATE_RESOURCES_DIR ||
  [
    path.resolve(__dirname, '../firefly-resources-private'),
    path.resolve(__dirname, '../../.firefly-resources-private'),
    path.resolve(__dirname, '../../../firefly-resources-private')
  ].find(p => fs.existsSync(path.join(p, 'lib', 'product-assembler.js')))
if (!PRIVATE_RESOURCES_DIR) {
  throw new Error(
    'ERR_PRIVATE_RESOURCES_DIR_NOT_FOUND: 未找到私有资源仓 lib/product-assembler.js，请设置 FIREFLY_PRIVATE_RESOURCES_DIR 或检出 ../firefly-resources-private'
  )
}
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { resolveTopLevelResourceDirs } = require(
  path.join(PRIVATE_RESOURCES_DIR, 'lib', 'product-assembler')
)

// extraResources 配置 - 从 apps/firefly-resources/products/desktop.resources.json 自动派生，
// 确保 semantic/、taxonomy/（含 domain_tag_matrix.json）与所有静态/运行时目录零遗漏同步。
const DERIVED_EXTRA_RESOURCES: string[] = resolveTopLevelResourceDirs('desktop')

// 规则：首先加载 .env 作为基础，然后加载专属环境文件覆盖
// Forge 通常用于 production 打包，但也可能在开发中运行
const mode = (process.env.NODE_ENV as string) || 'development'
const envRoot = fs.existsSync(path.resolve(__dirname, '../../.env'))
  ? path.resolve(__dirname, '../..')
  : __dirname
dotenv.config({ path: path.resolve(envRoot, '.env') })
const envFile =
  mode === 'production' ? '.env.production' : mode === 'canary' ? '.env.canary' : '.env.development'
const envPath = path.resolve(envRoot, envFile)
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath, override: true })
}

// 单一通用母包身份（Spec §2.1 / ADR-0083）：不再按 BUILD_REGION 分裂应用名或产品身份；
// 若显式传入 BUILD_REGION 仅用于渠道更新清单生成（大小写统一归一化），通用母包默认不绑定区域。
const rawRegion = (process.env.BUILD_REGION || '').trim().toLowerCase()
const BUILD_REGION: 'cn' | 'intl' | undefined =
  rawRegion === 'cn' ? 'cn' : rawRegion === 'intl' || rawRegion === 'global' ? 'intl' : undefined
const MAJOR_VERSION =
  'v' +
  (String(packageJson.version || '4.0.0').match(/\d+/)
    ? String(packageJson.version).match(/\d+/)![0]
    : '4')
const IS_SEARCH_FREE_EDITION = process.env.FIREFLY_EDITION === 'search_free'
const ALIGHT_PACKAGE_KIND = (process.env.ALIGHT_PACKAGE_KIND || 'app-only').trim().toLowerCase()
const APP_NAME = IS_SEARCH_FREE_EDITION ? 'firefly-alight_v1' : `firefly-ai-folder_${MAJOR_VERSION}`
const EXECUTABLE_NAME = IS_SEARCH_FREE_EDITION
  ? process.platform === 'win32'
    ? 'firefly-alight'
    : 'firefly-alight_v1'
  : process.platform === 'win32'
    ? 'firefly-ai-folder'
    : APP_NAME
// Windows 快捷方式由 installer.nsh 按 app_env.json 或系统语言动态创建；macOS/Linux 统一使用对应产品名
const SHORTCUT_NAME = IS_SEARCH_FREE_EDITION ? 'Firefly Alight' : 'Firefly AI Folder'

import { MAC_EXTEND_INFO } from './src/electron/constants/mac-permissions'
export { MAC_EXTEND_INFO }
// 存储需要打包的原生模块依赖
let nativeModuleDependenciesToPackage: string[] = []

// 调试日志文件路径
const LOG_FILE = path.join(__dirname, 'forge-build.log')

function logToFile(msg: string) {
  try {
    // 确保日志文件存在
    if (!fs.existsSync(LOG_FILE)) {
      fs.writeFileSync(LOG_FILE, `Build started at ${new Date().toISOString()}\n`)
    }
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`)
  } catch (e) {
    // ignore
  }
}

// 获取架构类型
export function getArch(): string {
  // 优先读取环境变量 BUILD_ARCH (CI 和打包脚本显式指定)
  if (process.env.BUILD_ARCH) {
    return process.env.BUILD_ARCH
  }
  // 兼容 npm 传入架构
  if (process.env.npm_config_arch) {
    return process.env.npm_config_arch
  }
  // 检查命令行参数 --arch=
  const archArg = process.argv.find(s => s.startsWith('--arch='))
  if (archArg) {
    return archArg.split('=')[1]
  }
  // 如果在 CI 环境中运行，兜底检查 process.argv 中的标志
  if (process.env.CI || process.argv.some(s => s.includes('arch'))) {
    return process.argv.some(s => s.includes('--arch=arm64')) ? 'arm64' : 'x64'
  }

  return process.arch
}

// 定义各种构建标志和环境变量
const FLAGS = {
  // 是否启用代码签名
  IS_CODESIGNING_ENABLED: false && process.env.IS_CODESIGNING_ENABLED !== 'false',
  // Windows 签名工具路径
  SIGNTOOL_PATH:
    process.env.SIGNTOOL_PATH ||
    path.join(__dirname, 'Microsoft.Windows.SDK.BuildTools/bin/10.0.26100.0/x64/signtool.exe'),
  // Azure 代码签名库路径
  AZURE_CODE_SIGNING_DLIB:
    process.env.AZURE_CODE_SIGNING_DLIB ||
    path.join(__dirname, 'Microsoft.Trusted.Signing.Client/bin/x64/Azure.CodeSigning.Dlib.dll'),
  // Azure 元数据 JSON 文件路径
  AZURE_METADATA_JSON_PATH:
    process.env.AZURE_METADATA_JSON || path.resolve(__dirname, 'trusted-signing-metadata.json'),
  // Azure 租户 ID
  AZURE_TENANT_ID: process.env.AZURE_TENANT_ID,
  // Azure 客户端 ID
  AZURE_CLIENT_ID: process.env.AZURE_CLIENT_ID,
  // Azure 客户端密钥
  AZURE_CLIENT_SECRET: process.env.AZURE_CLIENT_SECRET,
  // Apple ID（用于 macOS 代码签名）
  APPLE_ID: process.env.APPLE_ID || 'supply@iocn.cn',
  // Apple ID 密码
  APPLE_ID_PASSWORD: process.env.APPLE_ID_PASSWORD
}

// 外部依赖列表 - 仅包含原生模块及主进程需要在运行时 require() 的包
// 注意：纯前端/JS 包（react、voerkai18n、zustand 等）不应在此列表中，
//       它们由 Vite 打包进 chunk，通过 FRONTEND_IGNORE_MODULES 从 ASAR 中排除
const FULL_ONLY_DEP_SET = new Set<string>(FULL_ONLY_EXTERNAL_DEPENDENCIES)

const CORE_EXTERNAL_DEPENDENCIES = [
  'electron-log',
  'electron-conf',
  'better-sqlite3',
  'sharp',
  'extract-file-icon',
  '@img/sharp-win32-x64',
  '@img/sharp-darwin-x64',
  '@img/sharp-libvips-darwin-x64',
  '@img/sharp-darwin-arm64',
  '@img/sharp-libvips-darwin-arm64',
  '@img/sharp-linux-x64',
  '@img/sharp-libvips-linux-x64',
  '@img/sharp-linux-arm64',
  '@img/sharp-libvips-linux-arm64',
  '@img/sharp-linux-arm',
  '@img/sharp-libvips-linuxmusl-arm64',
  '@img/sharp-libvips-linuxmusl-x64',
  '@img/sharp-linuxmusl-arm64',
  // sharp 的嵌套依赖
  'color',
  'color-string',
  'simple-swizzle',
  'color-name',
  'bindings',
  'prebuild-install',
  'semver',
  'node-gyp-build', // better-sqlite3 的依赖
  'detect-libc', // 原生模块检测依赖
  '@img/colour',
  'canvas',
  'lodash-es',
  'ajv',
  'fast-deep-equal',
  'fast-uri',
  'json-schema-traverse',
  'require-from-string', // ajv 必需
  'base64-js', // 缓冲区处理必需
  'process',
  '@supabase/supabase-js',
  // @supabase/supabase-js 的运行时子包：supabase-js 在运行时 require 它们，
  // 显式列入 KEEP 集合确保永不被 ASAR 忽略逻辑排除（v3.5.2 后 protected.jsc 打包链新增此依赖路径）
  '@supabase/auth-js',
  '@supabase/functions-js',
  '@supabase/postgrest-js',
  '@supabase/realtime-js',
  '@supabase/storage-js',
  // React 运行时依赖：@voerkai18n/react 被 Vite 打包进主进程 chunk，
  // 其内部保留了 require('react')，运行时必须在 ASAR 中能找到 react 模块
  'react',
  'react-dom',
  // 以下是主进程真正需要在 Node.js 运行时 require() 的包
  'chokidar',
  'fix-path',
  'shell-path',
  'shell-env',
  'execa',
  'strip-final-newline',
  'onetime',
  'mimic-fn',
  'human-signals',
  'merge-stream',
  'get-stream',
  'is-stream',
  'cross-spawn',
  'npm-run-path',
  'path-key',
  'shebang-command',
  'shebang-regex',
  'node-machine-id',
  'buffer',
  'events',
  'util',
  'stream',
  'inherits',
  // 文本编码处理（主进程文件分析依赖）
  'iconv-lite',
  'jschardet',
  // ExifTool 元数据提取模块与可执行依赖
  'exiftool-vendored',
  'exiftool-vendored.exe',
  'exiftool-vendored.pl',
  'batch-cluster',
  // 主进程直接外置依赖（build/.external-requires.json 实测必需，严禁被 pnpm 忽略逻辑剔除）
  'unzipper',
  'electron-updater',
  'fs-extra',
  'jszip',
  'pinyin-pro',
  'posthog-node',
  'undici',
  'uuid',
  'yauzl'
]

// 按当前构建版本动态拼装 EXTERNAL_DEPENDENCIES：search_free 彻底剥离 FULL_ONLY_EXTERNAL_DEPENDENCIES（Spec §2.3.1）
const EXTERNAL_DEPENDENCIES = IS_SEARCH_FREE_EDITION
  ? [...CORE_EXTERNAL_DEPENDENCIES]
  : [...CORE_EXTERNAL_DEPENDENCIES, ...FULL_ONLY_EXTERNAL_DEPENDENCIES]

// ======================================================================
// 前端模块智能忽略算法（基于 pnpm-lock.yaml 双向传递依赖分析）
// ======================================================================

/**
 * 前端模块忽略基础模式列表
 * 包含所有由 Vite 打包、无需保留在 ASAR node_modules 中的模块
 * 支持精确包名（如 'react'）和作用域前缀（如 '@voerkai18n'，会匹配所有 @voerkai18n/* 包）
 */
const FRONTEND_IGNORE_MODULES = [
  // 构建工具及 Electron 相关（仅开发期使用）
  '@electron-forge',
  '@electron',
  '@rollup',
  '@tailwindcss',
  '@testing-library',
  '@vitejs',
  '@types',
  'vite',
  'tailwindcss',
  '@felixrieseberg',
  '@develar',
  'sumchecker',
  // 纯前端 React 生态（由 Vite 打包进 renderer chunk）
  // 注意：react 和 react-dom 不能在此排除，因为 @voerkai18n/react 被打包进主进程
  // 且其内部保留了 require('react')，运行时需要在 ASAR 中能找到 react 模块
  // 已移至 EXTERNAL_DEPENDENCIES 以确保保留在 ASAR 中
  'react-router-dom',
  'lucide-react',
  '@radix-ui',
  'zustand',
  'zod',
  'canvas-confetti',
  'class-variance-authority',
  'tw-animate-css',
  'date-fns',
  'react-window',
  'tailwind-merge',
  'pdfjs-dist',
  'node-addon-api',
  // jieba-wasm 的 wasm 已由 electron.vite.config.mts 拷贝到 out_build/main 与 out_build/renderer/assets
  'jieba-wasm',
  // 国际化和分析（前端由 Vite 打包；posthog-node 为主进程运行时外置依赖，已移至 EXTERNAL_DEPENDENCIES）
  '@voerkai18n',
  'posthog-js',
  // 注意：unzipper 已作为 safeExtractZip 唯一运行时解压通道移至 EXTERNAL_DEPENDENCIES；
  //       fs-extra 是主进程运行时依赖（llamafile-adapter、gpu-driver-compliance-service、
  //       virtual-directory-service 等均使用），不能排除，必须保留在 ASAR node_modules 中
  // @firefly 工作区包：由 Vite 通过 alias 从源码编译并内联到 chunk 中，
  // 物理副本（及其编译产物对 @voerkai18n/runtime 等的 require）不应出现在 ASAR 里。
  // 注意：这些包不加入 BFS 算法（它们在 pnpm-lock.yaml 的 importers 段而非 snapshots 段），
  // 此处直接用模式匹配兜底。
  '@firefly'
]

/**
 * 检查包名是否匹配忽略模式列表
 * 支持精确匹配和作用域前缀匹配（如 '@voerkai18n' 匹配所有 '@voerkai18n/*'）
 */
function matchesIgnorePattern(pkgName: string, patterns: string[]): boolean {
  return patterns.some(p => pkgName === p || pkgName.startsWith(`${p}/`))
}

/**
 * 从 pnpm-lock.yaml snapshot 条目字符串中提取包名（去掉版本和 peer dep 信息）
 * 示例: "'@voerkai18n/react@3.0.16(react@19.2.6)'" → "@voerkai18n/react"
 * 示例: "react@19.2.6" → "react"
 */
function extractPkgNameFromEntry(entry: string): string | null {
  const s = entry.replace(/^['"]/, '').replace(/['"]$/, '').trim()
  // @scope/name@version... 格式（有作用域的包）
  const scopedMatch = s.match(/^(@[^/]+\/[^@(]+)@/)
  if (scopedMatch) return scopedMatch[1].trim()
  // name@version... 格式（普通包）
  const regularMatch = s.match(/^([^@(/][^@(]*)@/)
  if (regularMatch) return regularMatch[1].trim()
  return null
}

/**
 * 从 pnpm-lock.yaml dependencies 块的行中提取包名
 * 示例: "      '@voerkai18n/runtime': 3.0.16" → "@voerkai18n/runtime"
 * 示例: "      react: 19.2.6" → "react"
 */
function extractDepNameFromLine(line: string): string | null {
  const s = line.trim()
  // 带引号的 @scope/name 格式
  const quotedScopedMatch = s.match(/^['"]((@[^/'"]+(\/))[^'"@:/]+)['"]\s*:/)
  if (quotedScopedMatch) return quotedScopedMatch[1]
  // 不带引号的 @scope/name 格式
  const scopedMatch = s.match(/^(@[^/]+\/[^@:/\s]+)\s*:/)
  if (scopedMatch) return scopedMatch[1]
  // 普通包名格式（含或不含引号）
  const regularMatch = s.match(/^['"!]?([^@'":/(\)\s][^'":/\s]*)['"!]?\s*:/)
  if (regularMatch) return regularMatch[1].trim()
  return null
}

/**
 * 解析 pnpm-lock.yaml 的 snapshots 部分，构建包依赖关系图
 * 返回 Map<包名(不含版本), Set<依赖包名(不含版本)>>（正向图：包A → A依赖的所有包）
 */
function parsePnpmLockfileDepsMap(lockfilePath: string): Map<string, Set<string>> {
  const depsMap = new Map<string, Set<string>>()
  if (!fs.existsSync(lockfilePath)) {
    console.warn(`[forge] pnpm-lock.yaml 未找到: ${lockfilePath}，跳过依赖传递分析`)
    return depsMap
  }

  const content = fs.readFileSync(lockfilePath, 'utf-8')
  const lines = content.split(/\r?\n/)

  let inSnapshots = false
  let currentPkg: string | null = null
  let inDeps = false // 当前是否处于 dependencies 或 optionalDependencies 块内

  for (const line of lines) {
    // 检测进入顶级 snapshots: 段（pnpm-lock v9 格式）
    if (line === 'snapshots:') {
      inSnapshots = true
      continue
    }
    // 如果遇到其他不缩进的非空非注释行，说明已离开 snapshots 段
    if (inSnapshots && line.length > 0 && !/^[ \t#]/.test(line)) {
      break
    }
    if (!inSnapshots) continue

    // 匹配 2-空格缩进的包条目（如 "  'pkg@ver':" 或 "  pkg@ver:"）
    if (/^ {2}\S/.test(line) && line.trimEnd().endsWith(':')) {
      const raw = line.trim().slice(0, -1) // 去掉末尾冒号
      currentPkg = extractPkgNameFromEntry(raw)
      inDeps = false
      if (currentPkg && !depsMap.has(currentPkg)) {
        depsMap.set(currentPkg, new Set())
      }
      continue
    }

    if (!currentPkg) continue

    // 匹配 4-空格缩进的 dependencies: 或 optionalDependencies: 标记
    if (/^ {4}(dependencies|optionalDependencies):\s*$/.test(line)) {
      inDeps = true
      continue
    }

    // 匹配 4-空格缩进的其他键（退出 deps 块）
    if (/^ {4}\S/.test(line)) {
      inDeps = false
      continue
    }

    // 匹配 6-空格缩进的依赖条目
    if (inDeps && /^ {6}\S/.test(line)) {
      const depName = extractDepNameFromLine(line)
      if (depName) {
        depsMap.get(currentPkg)!.add(depName)
      }
    }
  }

  console.log(`[forge] 解析 pnpm-lock.yaml 完成: 共 ${depsMap.size} 个包快照`)
  return depsMap
}

const {
  shouldIgnorePnpmVdirPath,
  computeKeepClosureSet,
  extractAllowedScopes,
  shouldIgnoreNodeModulesByWhitelist
} = require('./scripts/pnpm-vdir-utils.js')

/**
 * 从路径中提取【所有层级】node_modules 下的包名（用于嵌套 node_modules 场景）
 *
 * 解决问题：工作区包（如 @firefly/shared）被物理复制进 ASAR 后，
 * 其内部嵌套的 node_modules/@voerkai18n/runtime 只靠检查第一层 node_modules 无法被发现。
 *
 * 示例: "node_modules/@firefly/shared/node_modules/@voerkai18n/runtime/index.js"
 *       → ["@firefly/shared", "@voerkai18n/runtime"]
 * 示例: "node_modules/react/index.js" → ["react"]
 */
/**
 * pnpm 虚拟仓重复副本剔除 (.pnpm Duplicate Copy Dedupe)
 *
 * 现象：pnpm 的 node_modules/.pnpm/<pkg>@<ver>/node_modules/<dep> 里塞着每个包自己的依赖副本，
 * electron-packager 会把顶层符号链接 dereference 成实体目录，于是同一份重包(.pnpm 内嵌套副本 + 顶层实体)
 * 会双份进 ASAR。实测 react-dom 被复制了 24 份（174MB）、@napi-rs/canvas 73MB、sharp 37MB……
 * 合计 385MB / 12,818 个文件，占 ASAR 体积的四成，且运行时永远只会命中顶层那一份。
 *
 * 安全判据：**版本号完全一致**才剔除（避免把 .pnpm 内 ajv@6 这类异版本副本删掉，导致上层解析到顶层 ajv@8 语义漂移）。
 * 顶层不存在同名包、或任一版本读取失败时一律保留（宁可多打包，不可删漏）。
 */
const topLevelPkgDirCache = new Map<string, string | null>()
const pkgVersionCache = new Map<string, string | null>()

function resolveTopLevelPkgDir(pkgName: string): string | null {
  if (topLevelPkgDirCache.has(pkgName)) return topLevelPkgDirCache.get(pkgName) ?? null
  const candidate = path.join(process.cwd(), 'node_modules', ...pkgName.split('/'))
  let result: string | null = null
  try {
    if (fs.statSync(candidate).isDirectory()) result = candidate
  } catch {
    result = null
  }
  topLevelPkgDirCache.set(pkgName, result)
  return result
}

function readPkgVersion(pkgDir: string): string | null {
  if (pkgVersionCache.has(pkgDir)) return pkgVersionCache.get(pkgDir) ?? null
  let version: string | null = null
  try {
    const raw = fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')
    const parsed = JSON.parse(raw) as { version?: string }
    version = parsed.version || null
  } catch {
    version = null
  }
  pkgVersionCache.set(pkgDir, version)
  return version
}

function isDuplicatedPnpmCopy(relativePath: string): boolean {
  // 形态一：公共 island —— node_modules/.pnpm/node_modules/<pkg>/...
  // （此处的 .pnpm/node_modules 本身就是 .pnpm 的 node_modules，只有一层，需单独匹配）
  const islandMatch = /^node_modules\/\.pnpm\/node_modules\/((?:@[^/]+)\/[^/]+|[^/]+)\//.exec(
    relativePath
  )
  // 形态二：虚拟仓副本 —— node_modules/.pnpm/<pkg>@<ver>/node_modules/<dep>/...
  const virtualMatch =
    /^node_modules\/\.pnpm\/([^/]+)\/node_modules\/((?:@[^/]+)\/[^/]+|[^/]+)\//.exec(relativePath)
  const match = islandMatch ?? virtualMatch
  if (!match) return false
  const virtualDir = islandMatch ? 'node_modules' : virtualMatch![1]
  const pkgName = islandMatch ? islandMatch[1] : virtualMatch![2]
  // 虚拟仓根部的公共 island（.pnpm/node_modules）是 pnpm 的公共提升区：
  // 默认保留，但若顶层存在**版本完全一致**的同名包，则该 island 副本对解析链无贡献
  // （从 .pnpm/<vdir>/node_modules 向上回溯永远不会经过 .pnpm/node_modules），
  // 属纯 dereference 冗余（实测 @napi-rs/canvas 的 skia.node 在此重复 26MB），此情形剔除。
  const topLevelDir = resolveTopLevelPkgDir(pkgName)
  if (!topLevelDir) return false
  const nestedDir = islandMatch
    ? path.join(process.cwd(), 'node_modules', '.pnpm', 'node_modules', ...pkgName.split('/'))
    : path.join(
        process.cwd(),
        'node_modules',
        '.pnpm',
        virtualDir,
        'node_modules',
        ...pkgName.split('/')
      )
  const nestedVersion = readPkgVersion(nestedDir)
  const topLevelVersion = readPkgVersion(topLevelDir)
  if (!nestedVersion || !topLevelVersion) return false
  return nestedVersion === topLevelVersion
}

function extractAllPkgNamesFromRelPath(relativePath: string): string[] {
  const results: string[] = []
  // 匹配路径中每一个 node_modules/ 后跟的包名段（支持 @scope/name 和普通 name 两种格式）
  const regex = /node_modules\/(@[^/]+\/[^/]+|[^/]+)/g
  let match
  while ((match = regex.exec(relativePath)) !== null) {
    results.push(match[1])
  }
  return results
}

/**
 * 计算扩展的前端忽略包集合（基于 pnpm-lock.yaml 双向 BFS 传递依赖分析）
 *
 * 算法说明：
 *   ① 正向传播：若包 A 被 Vite 打包（在忽略列表中），则 A 的所有依赖也会被 Vite 内联，
 *              无需保留在 ASAR 的 node_modules 中，因此也加入忽略集合。
 *   ② 反向传播：若包 B 依赖了被忽略的包 A，则 B 在 ASAR 中运行时将找不到 A（报
 *              Cannot find module），因此 B 也应从 ASAR 中排除。
 *
 * 安全保障：keepPackages 中的包（原生模块、必需运行时依赖）永远不会被加入忽略集合。
 *
 * @param basePatterns  基础忽略模式列表（支持精确名称和作用域前缀）
 * @param lockfilePath  pnpm-lock.yaml 文件路径
 * @param keepPackages  绝对不能被忽略的包集合（原生/运行时必需包）
 */
function computeExpandedIgnoreSet(
  basePatterns: string[],
  lockfilePath: string,
  keepPackages: Set<string>
): Set<string> {
  const depsMap = parsePnpmLockfileDepsMap(lockfilePath)
  if (depsMap.size === 0) {
    // 解析失败时回退到空集合，ignore 函数会回退到 basePatternsRegex
    return new Set<string>()
  }

  // 深度优先/广度优先计算所有需要保留包的直接和间接依赖（子、孙依赖）
  const keepDependencies = new Set<string>()
  const keepQueue = Array.from(keepPackages)
  while (keepQueue.length > 0) {
    const pkg = keepQueue.shift()!
    if (!keepDependencies.has(pkg)) {
      keepDependencies.add(pkg)
      const deps = depsMap.get(pkg)
      if (deps) {
        for (const dep of deps) {
          if (!keepDependencies.has(dep)) {
            keepQueue.push(dep)
          }
        }
      }
    }
  }
  console.log(
    `[forge] 分析运行时依赖树完成: 保留包 ${keepPackages.size} 个 -> 包含间接依赖共 ${keepDependencies.size} 个包必须保留`
  )

  // 构建反向依赖图: dep → Set<packages that depend on dep>
  const reverseDepsMap = new Map<string, Set<string>>()
  for (const [pkg, deps] of depsMap) {
    for (const dep of deps) {
      if (!reverseDepsMap.has(dep)) reverseDepsMap.set(dep, new Set())
      reverseDepsMap.get(dep)!.add(pkg)
    }
  }

  const ignoredSet = new Set<string>()

  // 初始化：将匹配 basePatterns 且不在 keepDependencies 中的已知包加入忽略集合
  for (const pkgName of depsMap.keys()) {
    if (!keepDependencies.has(pkgName) && matchesIgnorePattern(pkgName, basePatterns)) {
      ignoredSet.add(pkgName)
    }
  }

  // 双向 BFS 传播
  const queue = Array.from(ignoredSet)
  while (queue.length > 0) {
    const pkg = queue.shift()!

    // ① 正向：被忽略包的依赖也一并忽略（Vite 会将它们内联到 chunk 中）
    const deps = depsMap.get(pkg)
    if (deps) {
      for (const dep of deps) {
        if (!ignoredSet.has(dep) && !keepDependencies.has(dep)) {
          ignoredSet.add(dep)
          queue.push(dep)
        }
      }
    }

    // ② 反向：依赖了被忽略包的其他包，在 ASAR 中会因找不到依赖而报错，也一并忽略
    const dependents = reverseDepsMap.get(pkg)
    if (dependents) {
      for (const dependent of dependents) {
        if (!ignoredSet.has(dependent) && !keepDependencies.has(dependent)) {
          ignoredSet.add(dependent)
          queue.push(dependent)
        }
      }
    }
  }

  console.log(
    `[forge] 扩展忽略集合计算完毕: 基础模式 ${basePatterns.length} 个 → 扩展后共 ${ignoredSet.size} 个包将从 ASAR 中排除`
  )
  return ignoredSet
}

// pnpm-lock.yaml 路径（优先 Monorepo 根目录，兜底当前目录）
const PNPM_LOCK_PATH = fs.existsSync(path.resolve(__dirname, '../../pnpm-lock.yaml'))
  ? path.resolve(__dirname, '../../pnpm-lock.yaml')
  : path.resolve(__dirname, 'pnpm-lock.yaml')
const EXTERNAL_REQUIRES_MANIFEST_PATH = path.resolve(__dirname, 'build/.external-requires.json')
const lockfileDepsMap = parsePnpmLockfileDepsMap(PNPM_LOCK_PATH)

interface AsarFilterState {
  keepPackagesSet: Set<string>
  keepClosureSet: Set<string>
  keepAllowedScopes: Set<string>
  expandedFrontendIgnoreSet: Set<string>
}

// 惰性解析 ASAR 过滤闭包，并在 prePackage 阶段失效重建：
// 避免在模块加载期读到前一次 full 构建残留的 build/.external-requires.json（Spec §2.3.1）
let cachedAsarFilterState: AsarFilterState | null = null

function invalidateAsarFilterState(): void {
  cachedAsarFilterState = null
}

function getAsarFilterState(): AsarFilterState {
  if (cachedAsarFilterState) {
    return cachedAsarFilterState
  }

  const keepPackagesSet = new Set<string>(EXTERNAL_DEPENDENCIES)
  const currentEdition = IS_SEARCH_FREE_EDITION ? 'search_free' : 'full'

  if (fs.existsSync(EXTERNAL_REQUIRES_MANIFEST_PATH)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(EXTERNAL_REQUIRES_MANIFEST_PATH, 'utf8'))
      const expectedBuildId = (process.env.ALIGHT_BUILD_ID || process.env.GITHUB_SHA || '').trim()
      if (manifest?.edition && manifest.edition !== currentEdition) {
        console.warn(
          `[forge] ⚠️ 忽略跨版本 .external-requires.json (manifest.edition=${manifest.edition}, current=${currentEdition})`
        )
      } else if (expectedBuildId && manifest?.buildId && manifest.buildId !== expectedBuildId) {
        console.warn(
          `[forge] ⚠️ 忽略陈旧 buildId 的 .external-requires.json (manifest.buildId=${manifest.buildId}, expected=${expectedBuildId})`
        )
      } else if (manifest && manifest.packages && typeof manifest.packages === 'object') {
        for (const pkgName of Object.keys(manifest.packages)) {
          if (!pkgName || pkgName.startsWith('.') || pkgName.startsWith('/')) continue
          if (IS_SEARCH_FREE_EDITION && FULL_ONLY_DEP_SET.has(pkgName)) {
            console.warn(
              `[forge] ⚠️ search_free 过滤掉 .external-requires.json 中的仅 Full 依赖: ${pkgName}`
            )
            continue
          }
          keepPackagesSet.add(pkgName)
        }
      }
    } catch (err: any) {
      console.warn(
        `[forge] ⚠️ 读取 .external-requires.json 失败（将继续使用 EXTERNAL_DEPENDENCIES 基线）: ${err?.message || err}`
      )
    }
  }

  if (IS_SEARCH_FREE_EDITION) {
    for (const fullOnlyPkg of FULL_ONLY_DEP_SET) {
      keepPackagesSet.delete(fullOnlyPkg)
    }
  }

  const keepClosureSet = computeKeepClosureSet(lockfileDepsMap, keepPackagesSet)
  if (IS_SEARCH_FREE_EDITION) {
    for (const fullOnlyPkg of FULL_ONLY_DEP_SET) {
      keepClosureSet.delete(fullOnlyPkg)
    }
  }
  const keepAllowedScopes = extractAllowedScopes(keepClosureSet)
  if (keepClosureSet.size > 0) {
    console.log(
      `[forge] 白名单闭包模式已激活 (${currentEdition}): 核心保留包 ${keepPackagesSet.size} 个 -> 传递依赖闭包共 ${keepClosureSet.size} 个包放行，其余 node_modules 默认拒绝`
    )
  } else {
    console.warn(
      `[forge] ⚠️ 未能从 pnpm-lock.yaml 构建白名单闭包（路径: ${PNPM_LOCK_PATH}），回退到黑名单过滤模式`
    )
  }

  const expandedFrontendIgnoreSet = computeExpandedIgnoreSet(
    FRONTEND_IGNORE_MODULES,
    PNPM_LOCK_PATH,
    keepPackagesSet
  )

  cachedAsarFilterState = {
    keepPackagesSet,
    keepClosureSet,
    keepAllowedScopes,
    expandedFrontendIgnoreSet
  }
  return cachedAsarFilterState
}

function writeAppUpdateYamlToResources(resourcesDir: string, logPrefix = '[postPackage]'): void {
  try {
    const manifestScriptPath = path.join(__dirname, 'pro/scripts/generate-channel-manifest.js')
    if (fs.existsSync(manifestScriptPath)) {
      const { writeAppUpdateYaml } = require(manifestScriptPath)
      const appUpdatePath = writeAppUpdateYaml(
        resourcesDir,
        IS_SEARCH_FREE_EDITION
          ? {
              channel: 'alight',
              appName: APP_NAME,
              r2BaseUrl: 'https://download.iocn.cn/firefly-alight',
              githubRepo: 'firefly-alight'
            }
          : {
              region: BUILD_REGION,
              appName: APP_NAME
            }
      )
      console.log(`${logPrefix} ✅ 已生成 app-update.yml: ${appUpdatePath}`)
    } else {
      const isIntl = !IS_SEARCH_FREE_EDITION && BUILD_REGION === 'intl'
      const channel = IS_SEARCH_FREE_EDITION ? 'alight' : isIntl ? 'intl' : 'cn'
      const updaterCacheDirName = `${APP_NAME}-updater`
      const content = IS_SEARCH_FREE_EDITION
        ? `provider: generic\nurl: https://download.iocn.cn/firefly-alight\nchannel: ${channel}\nupdaterCacheDirName: ${updaterCacheDirName}\n`
        : isIntl
          ? `provider: github\nowner: Leonard-Li777\nrepo: firefly-ai-folder-desktop\nchannel: ${channel}\nupdaterCacheDirName: ${updaterCacheDirName}\n`
          : `provider: generic\nurl: https://download.iocn.cn/firefly-ai-folder\nchannel: ${channel}\nupdaterCacheDirName: ${updaterCacheDirName}\n`
      fs.mkdirSync(resourcesDir, { recursive: true })
      fs.writeFileSync(path.join(resourcesDir, 'app-update.yml'), content, 'utf8')
      console.log(`${logPrefix} ✅ 已使用内置模板生成 app-update.yml`)
    }
  } catch (err: any) {
    console.warn(`${logPrefix} ⚠️ 生成 app-update.yml 失败: ${err.message}`)
  }
}

// @pitfall: macOS 上 @electron/packager@18.3.5 的执行顺序为 afterCopyExtraResources(this.stagingPath) -> osxSign -> hooks.postPackage。
// 任何对 <App>.app/Contents/Resources 内文件的增删改或 chmod 必须且只能在 afterCopyExtraResources（签名之前）完成；
// 若移入 hooks.postPackage 会直接破坏 osxSign 已封装的 CodeResources 密封哈希，导致公证与 Gatekeeper 启动校验失败。
// 此外，bin/firefly-ai-engine/ 下存在共享 fastfetch/ 与 ORT/DML/VC 运行时，必须按白名单保留，严禁整目录删除，
// 且严禁误删 models/、bundled-plugins/ 或 configs/text-nsfw-*.json。
// 核心瘦身实现下沉至 Pro 私仓 `pro/scripts/prune-search-free-resources.js`，公开仓仅保留薄调度壳。
export function pruneSearchFreeExtraResourcesPreSign(
  resourcesDir: string,
  platform: string
): { removed: string[] } {
  const {
    pruneSearchFreeExtraResourcesPreSign: runPrune
  } = require('./pro/scripts/prune-search-free-resources')
  return runPrune(resourcesDir, platform, {
    onWriteAppUpdateYaml: (dir: string) =>
      writeAppUpdateYamlToResources(dir, '[afterCopyExtraResources]')
  })
}

// Windows 签名配置
const windowsSign: any = {
  signToolPath: FLAGS.SIGNTOOL_PATH,
  signWithParams: `/v /dlib ${FLAGS.AZURE_CODE_SIGNING_DLIB} /dmdf ${FLAGS.AZURE_METADATA_JSON_PATH}`,
  timestampServer: 'http://timestamp.acs.microsoft.com',
  hashes: ['sha256']
}

// 初始化设置
setup()

/**
 * 递归清理指定目录下的所有 _CodeSignature 签名目录
 * 解决 macOS Universal 构建时因 arm64 官方 zip 自带 ad-hoc 签名而 x64 没有，
 * 导致 @electron/universal 比对文件树抛出 uniqueToArm64 mismatch 错误。
 */
function removeCodeSignatures(targetDir: string) {
  if (!fs.existsSync(targetDir)) return
  function scanAndRemove(currentPath: string) {
    try {
      const entries = fs.readdirSync(currentPath, { withFileTypes: true })
      for (const entry of entries) {
        const fullPath = path.join(currentPath, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === '_CodeSignature') {
            try {
              fs.rmSync(fullPath, { recursive: true, force: true })
              console.log(`[CodeSignatureCleaner] 🧹 已清理签名缓存: ${fullPath}`)
            } catch (e) {
              console.warn(
                `[CodeSignatureCleaner] ⚠️ 清理签名失败: ${fullPath}`,
                (e as Error).message
              )
            }
          } else {
            scanAndRemove(fullPath)
          }
        }
      }
    } catch {
      // ignore
    }
  }
  scanAndRemove(targetDir)
}

// 资源文件存在性检查，优先 build/extraResources/assets，次选 pro/build/extraResources/assets，最后回退至 assets
function resolveAssetsDirectory(): string {
  const candidates = [
    path.resolve(__dirname, 'build/extraResources/assets'),
    path.resolve(__dirname, 'pro/build/extraResources/assets'),
    path.resolve(__dirname, 'assets'),
    path.resolve(__dirname, '../../assets')
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return path.resolve(__dirname, 'build/extraResources/assets')
}
const absAssetsDir = resolveAssetsDirectory()
const absSetupIcon = path.join(absAssetsDir, 'icon.ico')
const absLoadingGif = path.join(absAssetsDir, 'boot.jpg') // 使用实际存在的 boot.jpg 文件

const config: ForgeConfig = {
  // 钩子函数配置
  hooks: {
    // 在 make 之前，确保依赖正确处理
    preMake: async () => {
      try {
        // 在 macOS 上，electron-forge 的 MakerDMG 会在系统 Node.js 中加载
        // macos-alias 原生模块，但该模块可能被 electron-rebuild 编译为
        // Electron 的 NODE_MODULE_VERSION，导致加载失败。
        // 这里临时重建为系统 Node.js 版本。
        if (process.platform === 'darwin') {
          // 搜索可能存在的 .pnpm 目录（包括单仓 apps/desktop/node_modules 与多仓根目录 node_modules）
          const candidatePnpmDirs = [
            path.join(__dirname, 'node_modules', '.pnpm'),
            path.join(__dirname, '..', '..', 'node_modules', '.pnpm'),
            path.join(process.cwd(), 'node_modules', '.pnpm')
          ].filter(dir => fs.existsSync(dir))

          const rebuildModuleForHostNode = (moduleName: string, releaseFile: string) => {
            const allMatchedDirs: string[] = [
              path.join(__dirname, 'node_modules', moduleName),
              path.join(__dirname, '..', '..', 'node_modules', moduleName),
              path.join(process.cwd(), 'node_modules', moduleName)
            ].filter(dir => fs.existsSync(dir))
            for (const pnpmDir of candidatePnpmDirs) {
              try {
                const matched = fs
                  .readdirSync(pnpmDir)
                  .filter((entry: string) => entry.startsWith(`${moduleName}@`))
                  .map((entry: string) => path.join(pnpmDir, entry, 'node_modules', moduleName))
                  .filter((dir: string) => fs.existsSync(dir))
                allMatchedDirs.push(...matched)
              } catch (e) {}
            }

            // 去重
            const uniqueDirs = Array.from(new Set(allMatchedDirs))
            if (uniqueDirs.length > 0) {
              console.log(
                `[preMake] macOS 检测到 ${uniqueDirs.length} 个 ${moduleName} 实例，正在全量重建为当前宿主 Node.js 版本...`
              )
              for (const targetDir of uniqueDirs) {
                const rebuildDir = path.join(targetDir, 'build')
                if (fs.existsSync(rebuildDir)) {
                  fs.rmSync(rebuildDir, { recursive: true, force: true })
                }
                const { execSync } = require('child_process')
                try {
                  execSync('npx node-gyp rebuild', {
                    cwd: targetDir,
                    stdio: 'inherit',
                    env: {
                      ...process.env,
                      npm_config_runtime: 'node',
                      npm_config_target: process.versions.node,
                      npm_config_disturl: 'https://nodejs.org/dist'
                    }
                  })
                  console.log(`[preMake] ✅ ${moduleName} 已在 ${targetDir} 重建完成`)
                  try {
                    require(path.join(targetDir, releaseFile))
                    console.log(
                      `[preMake] ✅ ${moduleName} 加载测试通过 (Node.js v${process.versions.node})`
                    )
                  } catch (loadErr) {
                    console.warn(
                      `[preMake] ⚠️ ${moduleName} 加载验证警告:`,
                      (loadErr as Error).message
                    )
                  }
                } catch (rebuildErr) {
                  console.warn(
                    `[preMake] ❌ 重建 ${moduleName} 失败:`,
                    (rebuildErr as Error).message
                  )
                }
              }
            }
          }

          // 重建 macos-alias 与 fs-xattr
          rebuildModuleForHostNode('macos-alias', 'build/Release/volume.node')
          rebuildModuleForHostNode('fs-xattr', 'build/Release/xattr.node')
        }

        // 处理 workspace 依赖（特别是在 CI/Linux 环境下）
        const isCI = process.env.CI === 'true'
        const isLinux = process.platform === 'linux'

        if (isCI || isLinux) {
          console.log('[preMake] 检测到 CI/Linux 环境，预处理 workspace 依赖...')

          try {
            // 运行 workspace 依赖准备脚本
            const { execSync } = require('child_process')
            const prepareScript = path.join(__dirname, 'scripts', 'prepare-workspace-deps.js')

            if (fs.existsSync(prepareScript)) {
              console.log('[preMake] 运行 workspace 依赖准备脚本...')
              execSync(`node "${prepareScript}"`, {
                stdio: 'inherit',
                cwd: __dirname
              })
              console.log('[preMake] workspace 依赖准备完成')
            } else {
              console.warn('[preMake] workspace 依赖准备脚本不存在，跳过')
            }
          } catch (workspaceError) {
            console.error('[preMake] workspace 依赖准备失败:', workspaceError)
            // 不要因为这个失败而中断构建，继续尝试
          }
        }

        // macOS DMG 构建前：清理可能残留的挂载卷，避免 hdiutil detach 失败
        // appdmg 在创建 DMG 时会挂载临时卷，如果上次构建异常中断，卷可能未被正确卸载
        if (process.platform === 'darwin') {
          try {
            const { execSync } = require('child_process')
            // 尝试卸载可能残留的目标卷
            const volumePath = `/Volumes/${APP_NAME}`
            execSync(`hdiutil detach "${volumePath}" 2>/dev/null || true`, { stdio: 'ignore' })
            // 也清理通用的临时卷名
            execSync(`hdiutil detach "/Volumes/Untitled" 2>/dev/null || true`, { stdio: 'ignore' })
            console.log(`[preMake] ✅ macOS 卷清理完成`)
          } catch {
            // 忽略清理失败（卷可能不存在，这是正常的）
          }
        }

        console.log('[preMake] 使用 NSIS 打包器，无需 7-Zip 配置')
      } catch (e) {
        console.warn('[preMake] 预处理失败：', e)
      }
    },
    // 打包前执行的钩子
    prePackage: async () => {
      // 每次打包前重置 ASAR 白名单闭包缓存，强制重读当次构建刚生成的 build/.external-requires.json
      invalidateAsarFilterState()

      const resolveResourcePath = (relativePath: string): string => {
        const cleanRel = relativePath.replace(/^build[/\\]/, '')
        const proCandidates = [
          path.join(__dirname, 'src/pro', relativePath),
          path.join(__dirname, 'src/pro', cleanRel),
          path.join(__dirname, 'pro', relativePath),
          path.join(__dirname, 'pro', cleanRel),
          path.join(__dirname, 'src/ee', relativePath),
          path.join(__dirname, 'src/ee', cleanRel),
          path.join(__dirname, 'ee', relativePath),
          path.join(__dirname, 'ee', cleanRel)
        ]
        for (const candidate of proCandidates) {
          if (fs.existsSync(candidate)) {
            console.log(`🔒 [Pro] 优先加载私有专业版资源: ${candidate}`)
            return candidate
          }
        }
        return path.join(__dirname, relativePath)
      }

      const aiEngine = process.env.AI_ENGINE || 'llama.cpp'
      if (aiEngine === 'llamafile') {
        // 兼容历史 llamafile 模式打包验证
        const dynamicBuildLock = path.join(
          __dirname,
          'build/extraResources/configs/preset-resources.lock.json'
        )
        const lockPath = fs.existsSync(dynamicBuildLock)
          ? dynamicBuildLock
          : resolveResourcePath(`build/extraResources/configs/preset-resources.lock.json`)
        if (fs.existsSync(lockPath)) {
          try {
            const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
            const engine = lock?.engines?.['llamafile']
            if (engine?.platforms) {
              const osKey =
                process.platform === 'darwin'
                  ? 'darwin'
                  : process.platform === 'win32'
                    ? 'win32'
                    : 'linux'
              const targetArch = getArch()
              const archKey = targetArch === 'arm64' ? 'arm64' : 'x64'
              const key = `${osKey}-${archKey}`
              const files = engine.platforms[key]?.files || []
              const presetBundlesDir = resolveResourcePath(`build/presetResources/llamafile`)
              files.forEach((file: any) => {
                const filePath = path.join(presetBundlesDir, file.name)
                if (!fs.existsSync(filePath)) {
                  console.warn(`[prePackage] ⚠️ 缺少 llamafile 资源包: ${file.name}`)
                }
              })
            }
          } catch (_) {}
        }
      } else {
        // V4 创世架构：llama.cpp 引擎及模型完全由 firefly-ai-engine 在线按需管理与下载，构建期不随包携带
        console.log(
          `[prePackage] ℹ️ V4 架构：AI 引擎 (${aiEngine}) 由 firefly-ai-engine 运行时在线按需下载，构建期免打包`
        )
      }

      // search_free 双向 fail-closed 断言（无条件执行，不受 binDir 是否存在影响）：严禁存在 bundles/bin.7z
      if (IS_SEARCH_FREE_EDITION) {
        const stagingBin7zCandidates = [
          path.join(__dirname, 'build/extraResources/bundles/bin.7z'),
          resolveResourcePath('build/extraResources/bundles/bin.7z')
        ]
        for (const candidate of stagingBin7zCandidates) {
          if (fs.existsSync(candidate)) {
            throw new Error(
              `[prePackage] ❌ search_free 严禁携带 bundles/bin.7z，请清理后重试: ${candidate}`
            )
          }
        }
      }

      const binDir = resolveResourcePath('build/extraResources/bin')
      if (!fs.existsSync(binDir)) {
        console.warn(
          `[prePackage] ⚠️ 未发现 bin 目录: ${binDir}，请确保运行了 setup-extra-resources.js`
        )
      } else {
        console.log(`[prePackage] ✅ 发现 bin 目录，将直接打包二进制工具。`)

        // slice-3 极致瘦身：剔除 llama.cpp 重型加速引擎包（CUDA/ROCm/SYCL/HIP），
        // 可缩减数百 MB 安装体积而不影响 Tier 1（Omni）保底能力。
        const engineSlim = process.env.ENGINE_SLIM !== 'false'
        if (engineSlim && process.platform === 'win32') {
          const removed: string[] = []
          for (const dirent of fs.readdirSync(binDir, { withFileTypes: true })) {
            const dirName = dirent.name
            if (!dirent.isDirectory()) continue
            if (
              /llama-.*-win-(cuda|rocm|sycl|hip)-/i.test(dirName) ||
              /(^|-)(cuda|rocm|sycl|hip)(-|$)/i.test(dirName)
            ) {
              removed.push(dirName)
              fs.rmSync(path.join(binDir, dirName), { recursive: true, force: true })
            }
          }
          if (removed.length > 0) {
            console.log(
              `[prePackage] 🔪 已剔除 ${removed.length} 个重型加速引擎目录 (ENGINE_SLIM): ${removed.join(', ')}`
            )
          }
        }

        // slice-3：同步与校验 Tier 2 引擎二进制 (firefly-ai-engine)
        // search_free 版已移除 Tier 2 引擎，改为校验共享硬件检测工具 fastfetch（Spec §2.3.1）
        const engineBinDir = path.join(binDir, 'firefly-ai-engine')
        if (IS_SEARCH_FREE_EDITION) {
          const fastfetchExeName = process.platform === 'win32' ? 'fastfetch.exe' : 'fastfetch'
          const fastfetchCandidates = [
            path.join(binDir, 'fastfetch', fastfetchExeName),
            path.join(engineBinDir, 'build', 'extraResources', 'bin', 'fastfetch', fastfetchExeName)
          ]
          const hasFastfetch = fastfetchCandidates.some(p => fs.existsSync(p))
          if (hasFastfetch) {
            console.log(`[prePackage] ✅ search_free 已豁免 firefly-ai-engine，fastfetch 就绪`)
          } else {
            const errMsg = `[prePackage] ❌ search_free 未在预备 bin 目录发现 ${fastfetchExeName}，请确保先执行 setup-resources`
            if (
              process.env.CI ||
              process.env.GITHUB_ACTIONS ||
              process.env.NODE_ENV === 'production'
            ) {
              throw new Error(errMsg)
            }
            console.warn(
              `[prePackage] ⚠️ search_free 未在预备 bin 目录发现 ${fastfetchExeName}（将在 postPackage 门禁中继续严格校验）`
            )
          }
        } else {
          const engineExeName =
            process.platform === 'win32' ? 'firefly-ai-engine.exe' : 'firefly-ai-engine'
          const hasDeployedExe = fs.existsSync(path.join(engineBinDir, engineExeName))

          if (hasDeployedExe) {
            console.log(`[prePackage] ✅ Tier 2 引擎已就绪并内嵌: ${engineBinDir}`)
          } else {
            const errMsg = `[prePackage] ❌ 未在 bin 目录找到 Tier 2 引擎可执行文件 (${engineExeName})，请确保先执行 setup-resources`
            if (
              process.env.CI ||
              process.env.GITHUB_ACTIONS ||
              process.env.NODE_ENV === 'production'
            ) {
              throw new Error(errMsg)
            } else {
              console.warn(`[prePackage] ⚠️ ${errMsg}`)
            }
          }
        }
      }

      nativeModuleDependenciesToPackage = Array.from(
        await getExternalNestedDependencies(EXTERNAL_DEPENDENCIES)
      )

      // 处理 workspace 依赖：将符号链接转换为实际目录
      // 这是为了解决 Linux/CI/macOS 环境下打包时，packager 无法正确处理指向项目外部的符号链接的问题
      const isCI = process.env.CI === 'true'
      const isLinux = process.platform === 'linux'
      const isDarwin = process.platform === 'darwin'

      if (isCI || isLinux || isDarwin) {
        console.log(
          `[prePackage] 检测到 ${process.platform} 环境，转换 workspace 依赖为实际目录 (Dereference)...`
        )

        // 需要转换符号链接的目录列表：@firefly 工作区包、@img 原生二进制包
        const symlinkDirsToResolve = [
          path.join(__dirname, 'node_modules', '@firefly'),
          path.join(__dirname, 'node_modules', '@img')
        ]

        const { execSync } = require('child_process')

        for (const dir of symlinkDirsToResolve) {
          if (!fs.existsSync(dir)) continue

          const packages = fs.readdirSync(dir)

          for (const pkg of packages) {
            const pkgPath = path.join(dir, pkg)
            try {
              const stats = fs.lstatSync(pkgPath)
              if (stats.isSymbolicLink()) {
                const realPath = fs.realpathSync(pkgPath)
                console.log(`[prePackage] 转换 ${path.basename(dir)}/${pkg} -> ${realPath}`)

                // 删除符号链接并复制实际内容
                fs.unlinkSync(pkgPath)
                if (process.platform === 'win32') {
                  execSync(`xcopy /E /I /H /Y "${realPath}" "${pkgPath}"`, { stdio: 'ignore' })
                } else {
                  // macOS/Linux 使用 cp -RL
                  execSync(`cp -RL "${realPath}" "${pkgPath}"`, { stdio: 'ignore' })
                }
              }
            } catch (err) {
              console.error(`[prePackage] 转换 ${path.basename(dir)}/${pkg} 失败:`, err)
            }
          }
        }
      }

      // 删除原生模块内部指向包外的符号链接（.bin 目录）
      // ASAR 打包器会拒绝这些指向包外的符号链接
      // 注意：依赖复制由 package 命令中的 fix-pnpm-modules.js 处理
      console.log('[prePackage] 清理原生模块内部指向包外的符号链接...')
      const nativeModulesWithBin = ['sharp', 'better-sqlite3', 'electron-log', 'extract-file-icon']
      for (const moduleName of nativeModulesWithBin) {
        // 检查模块内部的 node_modules/.bin 目录
        const binPaths = [
          path.join(__dirname, 'node_modules', moduleName, 'node_modules', '.bin'),
          // pnpm 可能在不同位置
          path.join(__dirname, '..', '..', 'node_modules', moduleName, 'node_modules', '.bin')
        ]

        for (const binPath of binPaths) {
          if (fs.existsSync(binPath)) {
            try {
              // 检查是否有指向包外的符号链接
              const entries = fs.readdirSync(binPath)
              let removed = 0
              for (const entry of entries) {
                const entryPath = path.join(binPath, entry)
                try {
                  const stats = fs.lstatSync(entryPath)
                  if (stats.isSymbolicLink()) {
                    const linkTarget = fs.readlinkSync(entryPath)
                    // 如果链接目标包含向上超过2级的路径（../../..），说明指向包外
                    if (
                      typeof linkTarget === 'string' &&
                      /\.\.[/\\]\.\.[/\\]\.\./.test(linkTarget)
                    ) {
                      fs.unlinkSync(entryPath)
                      removed++
                    }
                  }
                } catch {
                  // 忽略无法处理的链接
                }
              }
              // 如果所有链接都已删除，删除整个 .bin 目录
              const remainingEntries = fs.readdirSync(binPath)
              if (remainingEntries.length === 0) {
                fs.rmdirSync(binPath)
                console.log(`[prePackage] 删除空目录: ${binPath}`)
              } else if (removed > 0) {
                console.log(`[prePackage] 从 ${moduleName} 删除了 ${removed} 个指向包外的符号链接`)
              }
            } catch (e: any) {
              console.warn(`[prePackage] 处理 ${binPath} 失败:`, e.message)
            }
          }
        }
      }

      // RPM 打包时无条件禁用 strip，避免 brp-strip 在 aarch64 容器中无法识别
      // llama.cpp/llamafile 二进制文件的格式而导致构建失败。
      // electron-installer-redhat 的 spec.ejs 仅在同架构交叉编译时禁用 strip，
      // 但 CI Docker 容器中 _host_cpu == _target_cpu，条件不满足。
      // 由于 electron-installer-redhat@3.4.0 的 createPackage() 不会将自定义
      // macros（如 __strip）传递给 rpmbuild，因此直接在 template 上做修补。
      try {
        // 仅在 electron-installer-redhat 已安装时才尝试修补（RPM 打包场景）
        let specEjsPath: string | null = null
        try {
          specEjsPath = require.resolve('electron-installer-redhat/resources/spec.ejs')
        } catch {
          // 模块未安装，跳过修补
        }
        if (specEjsPath && fs.existsSync(specEjsPath)) {
          const content = fs.readFileSync(specEjsPath, 'utf8')
          // 将条件式 strip 保护改为无条件：删除 %if/%endif 包裹，始终设为 /bin/true
          const patched = content.replace(
            /%if .*?\n%global __strip \/bin\/true\n%endif/g,
            '%global __strip /bin/true'
          )
          if (patched !== content) {
            fs.writeFileSync(specEjsPath, patched, 'utf8')
            console.log('[prePackage] ✅ 已修补 RPM spec.ejs 模板，无条件禁用 strip')
          } else {
            console.log('[prePackage] ℹ️  RPM spec.ejs 模板无需修补（可能已被修补）')
          }
        }
      } catch (err: any) {
        console.warn(`[prePackage] ⚠️ 修补 RPM spec.ejs 模板失败（非关键）: ${err.message}`)
      }
    },
    // 打包后清理阶段执行的钩子
    packageAfterPrune: async (_forgeConfig, buildPath, _electronVersion, _platform, _arch) => {
      logToFile(`[packageAfterPrune] Starting for buildPath: ${buildPath}`)
      try {
        logToFile('[packageAfterPrune] Cleaning empty directories...')
        const getItems = getItemsFromFolder(buildPath) ?? []

        // 清理空目录
        for (const item of getItems) {
          const DELETE_EMPTY_DIRECTORIES = true

          if (item.empty === true) {
            if (DELETE_EMPTY_DIRECTORIES) {
              const pathToDelete = path.normalize(item.path)
              try {
                // 使用 lstatSync 检查，避免损坏的符号链接导致崩溃
                const stats = fs.lstatSync(pathToDelete)

                // 如果是损坏的符号链接（lstat 成功但 stat 失败），直接删除
                if (stats.isSymbolicLink()) {
                  try {
                    fs.statSync(pathToDelete)
                  } catch (e) {
                    logToFile(`[packageAfterPrune] Removing broken symlink: ${pathToDelete}`)
                    fs.unlinkSync(pathToDelete)
                    continue // 改为 continue，避免退出整个 hook
                  }
                }

                if (!stats.isDirectory()) return

                const childItems = fs.readdirSync(pathToDelete)
                if (childItems.length === 0) {
                  fs.rmdirSync(pathToDelete)
                  logToFile(`[packageAfterPrune] Removed empty directory: ${pathToDelete}`)
                }
              } catch (e) {
                // 忽略已不存在或无法访问的文件
              }
            }
          }
        }

        // 删除原生模块内部的 .bin 目录，避免 ASAR 打包时符号链接指向包外路径的问题
        // 这些 .bin 目录中的符号链接在 ASAR 打包时会报错："links out of the package"
        const nativeModulesWithBin = ['sharp', 'better-sqlite3']
        for (const moduleName of nativeModulesWithBin) {
          const binPath = path.join(buildPath, 'node_modules', moduleName, 'node_modules', '.bin')
          if (fs.existsSync(binPath)) {
            try {
              fs.rmSync(binPath, { recursive: true, force: true })
              logToFile(`[packageAfterPrune] Removed .bin directory from ${moduleName}: ${binPath}`)
            } catch (e: any) {
              logToFile(
                `[packageAfterPrune] Failed to remove .bin from ${moduleName}: ${e.message}`
              )
            }
          }
        }

        // 同时删除 node_modules/.bin 目录（如果存在）
        const globalBinPath = path.join(buildPath, 'node_modules', '.bin')
        if (fs.existsSync(globalBinPath)) {
          try {
            // 检查是否有指向包外的符号链接
            const binEntries = fs.readdirSync(globalBinPath)
            let hasExternalLinks = false
            for (const entry of binEntries) {
              const entryPath = path.join(globalBinPath, entry)
              try {
                const stats = fs.lstatSync(entryPath)
                if (stats.isSymbolicLink()) {
                  const linkTarget = fs.readlinkSync(entryPath)
                  // 如果链接目标是相对路径且包含 ../..，说明可能指向包外
                  if (typeof linkTarget === 'string' && linkTarget.includes('../..')) {
                    hasExternalLinks = true
                    break
                  }
                }
              } catch {
                // 忽略无法读取的链接
              }
            }

            if (hasExternalLinks) {
              fs.rmSync(globalBinPath, { recursive: true, force: true })
              logToFile(
                `[packageAfterPrune] Removed node_modules/.bin with external links: ${globalBinPath}`
              )
            }
          } catch (e) {
            logToFile(
              `[packageAfterPrune] Failed to process node_modules/.bin: ${e instanceof Error ? e.message : String(e)}`
            )
          }
        }

        // macOS 构建时清理预解压模板中的旧 _CodeSignature 目录
        if (_platform === 'darwin') {
          removeCodeSignatures(buildPath)
        }

        // 使用官方 llama.cpp 发布包，无需强制安装 node-llama-cpp 二进制文件
        logToFile(
          '[packageAfterPrune] Using official llama.cpp release packages, skipping node-llama-cpp binary installation'
        )
        logToFile('[packageAfterPrune] Done.')
      } catch (e: any) {
        logToFile(`[packageAfterPrune] CRITICAL ERROR: ${e.message}`)
        throw e
      }
    },
    // 打包后执行的钩子，用于修复文件权限与执行双门禁（完整性 + ASAR 体积/黑名单）
    postPackage: async (forgeConfig, packageResult) => {
      // 获取目标平台和架构
      const { outputPaths, platform, arch } = packageResult
      const resolvedArch = arch || getArch()
      const targetKey = `${platform}-${resolvedArch}`
      const isCI =
        (Boolean(process.env.CI) && process.env.CI !== '0' && process.env.CI !== 'false') ||
        process.env.GITHUB_ACTIONS === 'true'
      const skipAsarGate = !isCI && process.env.FF_SKIP_ASAR_GATE === '1'

      const isDarwin = platform === 'darwin'
      const isLinux = platform === 'linux'

      console.log(`[postPackage] 正在处理目标平台 ${platform} 的二进制资源...\n`)

      for (const outputPath of outputPaths) {
        // macOS 的资源目录在 .app/Contents/Resources
        // 其他平台的资源目录在 resources
        const resourcesDir = isDarwin
          ? path.join(outputPath, `${APP_NAME}.app`, 'Contents', 'Resources')
          : path.join(outputPath, 'resources')

        // search_free 三端对称双向 fail-closed 断言：严禁携带 bundles/bin.7z
        if (IS_SEARCH_FREE_EDITION) {
          const bin7zPathAllPlatforms = path.join(resourcesDir, 'bundles', 'bin.7z')
          if (fs.existsSync(bin7zPathAllPlatforms)) {
            throw new Error(
              `[postPackage] ❌ search_free 严禁携带 bundles/bin.7z: ${bin7zPathAllPlatforms}`
            )
          }
        }

        // 修复可执行权限（macOS search_free 已在签名之前的 afterCopyExtraResources 完成，postPackage 对 Contents/Resources 严格只读）
        if (isDarwin || isLinux) {
          const bundlesDir = path.join(resourcesDir, 'bundles')
          const bin7zPath = path.join(bundlesDir, 'bin.7z')
          const binDir = path.join(resourcesDir, 'bin')
          const { execSync } = require('child_process')

          if (!IS_SEARCH_FREE_EDITION && fs.existsSync(bin7zPath)) {
            console.log(`[postPackage] 检测到静态资源包 ${bin7zPath}，正在解压到 ${binDir}...\n`)
            try {
              if (!fs.existsSync(binDir)) {
                fs.mkdirSync(binDir, { recursive: true })
              }
              // 解压 7z 到 bin 目录。-y 自动确认
              execSync(`7z x -y -o"${binDir}" "${bin7zPath}"`)
              console.log(`[postPackage] ✅ 解压静态资源包成功\n`)

              // 解压完成后删除中转的 bin.7z
              fs.unlinkSync(bin7zPath)
              console.log(`[postPackage] 已删除中转资源包: ${bin7zPath}\n`)
            } catch (error: any) {
              console.error(`[postPackage] 解压静态资源包失败: ${error.message}\n`)
            }
          }

          if (!(isDarwin && IS_SEARCH_FREE_EDITION) && fs.existsSync(binDir)) {
            console.log(`[postPackage] 正在通过文件头魔数嗅探精准修复目录权限: ${binDir}\n`)
            const { applyPreciseBinPermissions } = require('./pro/scripts/lib/bin-permissions')
            applyPreciseBinPermissions(binDir)
            console.log(
              `[postPackage] 成功为 ${binDir} 按 ELF/Mach-O/Shebang 魔数精准设置权限（可执行 0755，库与数据/文本 0644）\n`
            )
          }
        }

        // 生成 electron-updater 客户端所需的 resources/app-update.yml
        // macOS search_free 已在签名之前（afterCopyExtraResources）写入，严禁在签名之后写 Contents/Resources
        if (!(isDarwin && IS_SEARCH_FREE_EDITION)) {
          writeAppUpdateYamlToResources(resourcesDir, '[postPackage]')
        }

        // P1 产物瘦身：裁剪无关 Chromium 语言包、Windows exiftool 混入的 Unix 源码与 .pod、以及 firefly-ai-engine 重复版本目录
        if (!isDarwin) {
          const localesDir = path.join(outputPath, 'locales')
          if (fs.existsSync(localesDir)) {
            const KEEP_CHROMIUM_LOCALES = new Set([
              'ar.pak',
              'de.pak',
              'en-GB.pak',
              'en-US.pak',
              'es.pak',
              'es-419.pak',
              'fr.pak',
              'ja.pak',
              'ko.pak',
              'pt-BR.pak',
              'pt-PT.pak',
              'ru.pak',
              'zh-CN.pak',
              'zh-TW.pak'
            ])
            let removedLocales = 0
            let savedLocaleBytes = 0
            for (const entry of fs.readdirSync(localesDir, { withFileTypes: true })) {
              if (!entry.isFile() || !entry.name.endsWith('.pak')) continue
              if (KEEP_CHROMIUM_LOCALES.has(entry.name)) continue
              const fullPath = path.join(localesDir, entry.name)
              try {
                savedLocaleBytes += fs.statSync(fullPath).size
                fs.unlinkSync(fullPath)
                removedLocales++
              } catch (err: any) {
                console.warn(`[postPackage] ⚠️ 清理语言包失败 (${entry.name}): ${err.message}`)
              }
            }
            if (removedLocales > 0) {
              console.log(
                `[postPackage] ✂️ 已裁剪 ${removedLocales} 个无关 Chromium 语言包（节省 ${(savedLocaleBytes / 1024 / 1024).toFixed(2)} MB）`
              )
            }
          }
        }

        if (platform === 'win32') {
          const exiftoolDir = path.join(resourcesDir, 'bin', 'exiftool')
          const exiftoolFilesDir = path.join(exiftoolDir, 'exiftool_files')
          if (
            fs.existsSync(path.join(exiftoolDir, 'exiftool.exe')) &&
            fs.existsSync(exiftoolFilesDir)
          ) {
            const staleUnixEntries = [
              'lib',
              'Changes',
              'MANIFEST',
              'META.json',
              'META.yml',
              'Makefile.PL',
              'perl-Image-ExifTool.spec',
              'README',
              'build_geolocation',
              'exiftool'
            ]
            let removedExifEntries = 0
            for (const name of staleUnixEntries) {
              const p = path.join(exiftoolDir, name)
              if (fs.existsSync(p)) {
                fs.rmSync(p, { recursive: true, force: true })
                removedExifEntries++
              }
            }
            for (const entry of fs.readdirSync(exiftoolDir)) {
              if (entry.startsWith('.ready-exiftool-bin-darwin-')) {
                fs.rmSync(path.join(exiftoolDir, entry), { force: true })
                removedExifEntries++
              }
            }
            const removePods = (dir: string) => {
              for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name)
                if (entry.isDirectory()) {
                  removePods(full)
                } else if (entry.name.endsWith('.pod')) {
                  fs.unlinkSync(full)
                  removedExifEntries++
                }
              }
            }
            removePods(exiftoolFilesDir)
            if (removedExifEntries > 0) {
              console.log(
                `[postPackage] ✂️ 已清理 Windows exiftool 中 ${removedExifEntries} 处 Unix 源码残留与 .pod 文档`
              )
            }
          }
        }

        const engineExtraBinDir = path.join(
          resourcesDir,
          'bin',
          'firefly-ai-engine',
          'build',
          'extraResources',
          'bin'
        )
        // macOS search_free 已在签名之前的 afterCopyExtraResources 中完成裁剪，postPackage 严禁修改 Contents/Resources
        if (!(isDarwin && IS_SEARCH_FREE_EDITION) && fs.existsSync(engineExtraBinDir)) {
          const canonicalToolDirs = ['fastfetch', 'llama-model-download']
          let removedEngineDupes = 0
          for (const tool of canonicalToolDirs) {
            if (!fs.existsSync(path.join(engineExtraBinDir, tool))) continue
            for (const entry of fs.readdirSync(engineExtraBinDir, { withFileTypes: true })) {
              if (entry.isDirectory() && entry.name.startsWith(`${tool}-`)) {
                fs.rmSync(path.join(engineExtraBinDir, entry.name), {
                  recursive: true,
                  force: true
                })
                removedEngineDupes++
              }
            }
          }
          if (removedEngineDupes > 0) {
            console.log(
              `[postPackage] ✂️ 已清理 firefly-ai-engine 中 ${removedEngineDupes} 个重复版本化工具目录`
            )
          }
        }

        // 打包后双门禁：1) 完整性校验（不可被 FF_SKIP_ASAR_GATE 跳过）；2) ASAR 体积与黑名单门禁
        const verifyScriptPath = path.join(__dirname, 'pro/scripts/verify-bundle-integrity.js')
        if (fs.existsSync(verifyScriptPath)) {
          const { runVerifyBundleIntegrity } = require(verifyScriptPath)
          const verifyRes = runVerifyBundleIntegrity({
            out: outputPath,
            platform,
            arch: resolvedArch,
            edition: IS_SEARCH_FREE_EDITION ? 'search_free' : 'full',
            product: IS_SEARCH_FREE_EDITION ? 'alight' : 'desktop',
            packageKind: ALIGHT_PACKAGE_KIND,
            desktopRoot: __dirname,
            externalManifestPath: path.join(__dirname, 'build', '.external-requires.json'),
            expectSigned: FLAGS.IS_CODESIGNING_ENABLED && platform === 'win32'
          })
          if (!verifyRes.ok) {
            throw new Error(
              `[postPackage] 打包产物完整性门禁未通过 (${outputPath}): ${verifyRes.problems.join('; ')}`
            )
          }
        } else if (isCI) {
          throw new Error(`[postPackage] CI 环境缺失完整性门禁脚本: ${verifyScriptPath}`)
        } else {
          console.warn(
            `[postPackage] ⚠️ 未发现 Pro 完整性门禁脚本，开源构建跳过: ${verifyScriptPath}`
          )
        }

        const analyzeScriptPath = path.join(__dirname, 'pro/scripts/analyze-asar.js')
        if (skipAsarGate) {
          console.warn('[postPackage] ⚠️ 本地已设置 FF_SKIP_ASAR_GATE=1，跳过 ASAR 体积/黑名单门禁')
        } else if (fs.existsSync(analyzeScriptPath)) {
          const { runAnalyzeAsar } = require(analyzeScriptPath)
          const asarPath = path.join(resourcesDir, 'app.asar')
          const asarRes = runAnalyzeAsar({
            archive: asarPath,
            desktopRoot: __dirname,
            targetKey,
            allowNoBytecode: process.env.FF_E2E_MODE === '1'
          })
          if (!asarRes.ok) {
            throw new Error(
              `[postPackage] ASAR 体积/黑名单门禁未通过 (${targetKey}): ${asarRes.failures.join('; ')}`
            )
          }
        } else if (isCI) {
          throw new Error(`[postPackage] CI 环境缺失 ASAR 门禁脚本: ${analyzeScriptPath}`)
        } else {
          console.warn(
            `[postPackage] ⚠️ 未发现 Pro ASAR 门禁脚本，开源构建跳过: ${analyzeScriptPath}`
          )
        }
      }
    },
    // 构建安装包后生成包含精确 blockMapSize 与 minVersion 的渠道清单 (cn.yml / intl.yml)
    postMake: async (_forgeConfig, makeResults) => {
      try {
        const manifestScriptPath = path.join(__dirname, 'pro/scripts/generate-channel-manifest.js')
        if (fs.existsSync(manifestScriptPath)) {
          const { generateChannelManifest } = require(manifestScriptPath)
          const outDir = path.join(__dirname, 'out', 'make')
          const result = generateChannelManifest({
            outDir,
            version: packageJson.version,
            minVersion:
              process.env.MIN_UPDATE_VERSION || (packageJson as any).minUpdateVersion || '4.0.0',
            ...(BUILD_REGION ? { region: BUILD_REGION } : {})
          })
          if (result) {
            console.log(
              `[postMake] ✅ 已生成含 blockMapSize 的渠道更新清单: ${result.manifestPath}`
            )
          }
        }
      } catch (err: any) {
        console.warn(`[postMake] ⚠️ 生成渠道更新清单失败: ${err.message}`)
      }
      return makeResults
    },
    // macOS Universal 构建时清理预解压模板中的旧 _CodeSignature 目录，保证 x64 与 arm64 结构完全对称
    packageAfterExtract: async (_config, extractPath, _electronVersion, platform) => {
      if (platform === 'darwin') {
        removeCodeSignatures(extractPath)
      }
    }
  },
  // 打包器配置
  packagerConfig: {
    // 确保解压后及裁剪后清理签名
    afterExtract: [
      (
        extractPath: string,
        _electronVersion: string,
        platform: string,
        _arch: string,
        callback: () => void
      ) => {
        if (platform === 'darwin') {
          removeCodeSignatures(extractPath)
        }
        callback()
      }
    ],
    afterPrune: [
      (
        buildPath: string,
        _electronVersion: string,
        platform: string,
        _arch: string,
        callback: () => void
      ) => {
        if (platform === 'darwin') {
          removeCodeSignatures(buildPath)
        }
        callback()
      }
    ],
    // 签名之前执行的单一串行 extraResources 瘦身钩子（Spec §2.3.1 / Ticket 07）：
    // 在 osxSign 封印 Contents/Resources 之前清理 search_free 死资产、校验无 bundles/bin.7z 并完成权限与 app-update.yml 落盘。
    afterCopyExtraResources: [
      (
        buildPath: string,
        _electronVersion: string,
        platform: string,
        _arch: string,
        callback: (err?: Error | null) => void
      ) => {
        if (!IS_SEARCH_FREE_EDITION) {
          callback()
          return
        }
        try {
          const {
            resolvePackagedResourcesDir
          } = require('./pro/scripts/prune-search-free-resources')
          const resourcesDir = resolvePackagedResourcesDir(buildPath, platform, APP_NAME)
          pruneSearchFreeExtraResourcesPreSign(resourcesDir, platform)
          callback()
        } catch (err) {
          callback(err instanceof Error ? err : new Error(String(err)))
        }
      }
    ],
    // 覆盖已存在的输出目录
    overwrite: true,
    // 强制解析并复制符号链接的实际内容，避免平台差异导致的错误
    // 在 pnpm monorepo 中，所有 node_modules 都是指向 .pnpm 目录的符号链接，
    // 若不禁用符号链接，electron-packager 在 macOS 上复制这些链接后会因为相对路径
    // 无法在临时构建目录中解析而报 ENOENT 错误。
    // 之前注释提到 esbuild 的 broken symlinks 会因此崩溃，但 prePackage 钩子会先
    // 通过 cp -RL 转换 @firefly/@img 等关键包的符号链接，以及清理全局 .bin 目录，
    // 故此处统一启用 derefSymlinks 确保所有模块都能正确打包。
    derefSymlinks: true,
    // 显式指定应用名称，确保 macOS 下生成的 .app 名称正确
    name: APP_NAME,
    // 显式指定 productName，确保 Electron app.getName() 返回统一母包名称（ADR-0083），
    // 从而决定正确的 userData 路径（如 firefly-ai-folder_v4）
    ...({ productName: APP_NAME } as Record<string, unknown>),
    // 显式指定可执行文件名，防止 Linux 打包时找不到二进制文件
    executableName: EXECUTABLE_NAME,
    // 注册自定义协议（URL Schemes）
    protocols: IS_SEARCH_FREE_EDITION
      ? [
          {
            name: 'Firefly Alight Protocol',
            schemes: ['firefly-alight']
          }
        ]
      : [
          {
            name: 'Firefly Protocol',
            schemes: ['firefly']
          }
        ],
    // macOS Info.plist 隐私与权限使用描述
    extendInfo: MAC_EXTEND_INFO,
    // ASAR 打包配置
    asar: {
      // .node 原生库必须落在 app.asar.unpacked 才能 dlopen。
      // 注意：实测 electron-packager 只按 unpackDir 生效（unpack 的 **/*.node 不会兜住未列入 unpackDir 的目录），
      // 因此 sharp/@img/better-sqlite3/extract-file-icon 与 out_build/main/chunks（原生插件）必须显式列入。
      unpack: '**/*.node',
      unpackDir:
        '{node_modules/sharp,node_modules/@img,node_modules/better-sqlite3,node_modules/extract-file-icon,out_build/main/chunks,**/node_modules/sharp/**,**/node_modules/@img/**,**/node_modules/better-sqlite3/**,**/node_modules/extract-file-icon/**,**/out_build/main/chunks/**}'
    },

    // extraResources 配置 - 由 products/desktop.resources.json 唯一权威清单自动派生顶层资源目录；
    // search_free offline 离线整包模式仅挂载只读预解压内置插件目录 build/extraResources/bundled-plugins
    // （零拷贝直读 _shared/emb-391b9a03，不再挂载冗余的 bundled-models 目录，Spec §2.3.3）
    extraResource: (() => {
      if (!IS_SEARCH_FREE_EDITION || ALIGHT_PACKAGE_KIND !== 'offline') {
        return DERIVED_EXTRA_RESOURCES
      }
      const extras = [...DERIVED_EXTRA_RESOURCES]
      if (fs.existsSync(path.resolve(__dirname, 'build/extraResources/bundled-plugins'))) {
        extras.push('build/extraResources/bundled-plugins')
      }
      return extras
    })(),
    ignore: (file: string) => {
      if (!file) return false

      const rootPath = process.cwd()
      let relativePath = ''

      // 尝试解析为标准的相对路径
      const resolvedRelative = path.relative(rootPath, path.resolve(file))

      // 如果解析出来的路径跨越了项目根目录（以 .. 开头）或仍是绝对路径，
      // 说明传入的 file 实际上是 electron-packager 特有的 pseudo-absolute 路径（如 /package.json 或 \package.json）
      // 此时我们只需要剥离它开头的斜杠即可。
      if (resolvedRelative.startsWith('..') || path.isAbsolute(resolvedRelative)) {
        relativePath = file.replace(/^[\\\/]/, '')
      } else {
        relativePath = resolvedRelative
      }

      relativePath = relativePath.replace(/\\/g, '/')

      // 红线隔离：严禁将私有仓检出目录 .firefly-resources-private 打入 Electron Forge 产物
      if (
        relativePath === '.firefly-resources-private' ||
        relativePath.startsWith('.firefly-resources-private/') ||
        relativePath.includes('/.firefly-resources-private/')
      ) {
        return true
      }

      // 调试：只记录关键文件的判定过程
      if (relativePath === 'package.json' || relativePath === '') {
        logToFile(`DEBUG: file=${file}, relativePath=${relativePath}, rootPath=${rootPath}`)
      }

      // 核心规则：绝对不能忽略根目录
      if (relativePath === '') {
        return false
      }

      // 1. 顶层目录白名单策略：只允许特定的顶层目录和文件进入 ASAR
      // 只包含 out_build, node_modules, assets，其他所有资源都不打包进 asar (package.json是必需的)
      const allowedTopLevels = ['package.json', 'out_build', 'node_modules', 'assets']
      const topLevelName = relativePath.split(/[/\\]/)[0]
      if (topLevelName && !allowedTopLevels.includes(topLevelName) && topLevelName !== '.') {
        // 不在白名单中的顶层目录或文件，直接从根源拦截（如 src, tests, scripts, docs, logs, .env, *.db 等）
        return true
      }

      // 如果是 package.json, assets 及其内部文件，直接保留
      if (
        relativePath === 'package.json' ||
        relativePath === './package.json' ||
        topLevelName === 'assets'
      ) {
        return false
      }

      if (topLevelName === 'out_build') {
        // 拦截构建产物中的 sourcemap
        if (relativePath.endsWith('.map')) return true
        // FlyfishPreview 固定使用非版本化路径 file-viewer/wasm/cad/，拦截历史版本目录（如 0.8.0/0.8.3/0.8.4）
        if (
          /^out_build\/renderer\/file-viewer\/wasm\/cad\/\d+\.\d+\.\d+(\/|$)/.test(relativePath)
        ) {
          return true
        }
        return false
      }

      // 2. 对于 node_modules 目录，进一步剔除内部的垃圾文件、缓存和开发依赖
      if (topLevelName === 'node_modules') {
        // 明确忽略 node_modules 中的缓存、无用内部目录和纯前端编译时依赖
        // 注意：不无条件排除整个 .pnpm 目录，因为间接依赖存储在其中，之后根据包名进行精准过滤
        if (
          /(^|\/)(\.vite|\.vite-temp|\.cache|\.bin|\.npm|\.yarn|__tests__|\.turbo|\.ignored_[^/]+)(?=\/|$)/.test(
            relativePath
          )
        ) {
          return true
        }

        // search_free 硬拦截：即使在降级路径下也严禁任何 FULL_ONLY_EXTERNAL_DEPENDENCIES 进入 app.asar
        if (IS_SEARCH_FREE_EDITION) {
          const allPkgsInPathForFullOnly = extractAllPkgNamesFromRelPath(relativePath)
          for (const pkg of allPkgsInPathForFullOnly) {
            if (FULL_ONLY_DEP_SET.has(pkg)) return true
          }
        }

        // 白名单闭包优先模式（#127）：若已从 pnpm-lock.yaml 计算出有效传递依赖闭包，
        // 仅放行 keepPackagesSet 及其传递依赖，彻底免疫 pnpm 升级或新增前端包导致的 ASAR 泄漏；
        // 无锁文件降级场景返回 null，平滑回退到既有黑名单与模式匹配。
        const { keepPackagesSet, keepClosureSet, keepAllowedScopes, expandedFrontendIgnoreSet } =
          getAsarFilterState()
        const whitelistDecision = shouldIgnoreNodeModulesByWhitelist(relativePath, {
          keepClosureSet,
          allowedScopes: keepAllowedScopes
        })
        if (whitelistDecision === true) {
          return true
        }
        if (whitelistDecision === null) {
          // 降级回退：排除所有前端构建工具及已被 Vite 打包的模块
          const allPkgsInPath = extractAllPkgNamesFromRelPath(relativePath)
          for (const pkg of allPkgsInPath) {
            if (pkg === '.pnpm') continue
            if (expandedFrontendIgnoreSet.has(pkg)) return true
          }
          const nestedBasePatternsRegex = new RegExp(
            `(?:^|[/\\\\])node_modules/(${FRONTEND_IGNORE_MODULES.join('|')})(?:[/\\\\]|$)`
          )
          if (nestedBasePatternsRegex.test(relativePath)) {
            return true
          }
          if (
            shouldIgnorePnpmVdirPath(relativePath, {
              expandedIgnoreSet: expandedFrontendIgnoreSet,
              keepPackagesSet,
              baseIgnorePatterns: FRONTEND_IGNORE_MODULES,
              matchesIgnorePattern
            })
          ) {
            return true
          }
        }

        // 剔除 .pnpm 中与顶层 node_modules 版本完全一致的重复副本（dereference 副产物，实测可省 385MB）
        if (isDuplicatedPnpmCopy(relativePath)) return true

        // 剔除 pnpm 虚拟仓里的纯开发期工具链：Electron 宿主本体（devDependency，运行期用内置 electron 模块）
        // 与 @electron-internal/extract-zip（仅 electron 安装器使用）。整目录剔除还能消掉 31 个跨平台 .node 噪声。
        if (/^node_modules\/\.pnpm\/electron@/.test(relativePath)) return true
        if (
          /^node_modules\/\.pnpm\/(?:node_modules\/@electron-internal\/|@electron-internal\+)/.test(
            relativePath
          )
        ) {
          return true
        }

        // 剔除 package.json 中声明的 devDependencies
        const devDeps = Object.keys(packageJson.devDependencies || {})
        const isDevDep = devDeps.some(
          dep =>
            relativePath === `node_modules/${dep}` ||
            relativePath.startsWith(`node_modules/${dep}/`)
        )
        if (isDevDep) return true

        // 剔除 Electron 运行时本体（devDependency）：应用运行依赖外层 Electron 宿主，
        // node_modules/electron 只是开发期句柄（require('electron') 命中的是内置模块）。
        // 上面的 devDependencies 判定只覆盖 `node_modules/electron/...` 顶层形态，
        // pnpm 的 `.pnpm/electron@x/...` 以及 peer 依赖（如 electron-conf）内部物化出来的
        // electron/dist 副本（各含 ~360MB 的 electron.exe + 全套 dll）会漏网，
        // 合计约 720MB 白进 ASAR，并直接顶爆 NSIS 2GB 单文件 mmap 上限。
        if (/(^|\/)electron\/dist(\/|$)/.test(relativePath)) {
          return true
        }

        // 剔除原生模块编译过程中的巨型垃圾副产物 (如 better-sqlite3 产生的)
        if (
          relativePath.endsWith('.pdb') ||
          relativePath.endsWith('.obj') ||
          relativePath.endsWith('.iobj') ||
          relativePath.endsWith('.ipdb') ||
          relativePath.endsWith('.lib') ||
          relativePath.endsWith('.exp') ||
          relativePath.includes('/build/Release/obj/')
        ) {
          return true
        }

        // 剔除 better-sqlite3 的 C 源码目录、node-gyp 中间产物 (obj.target / sqlite3.a) 及非目标平台 prebuilds
        if (relativePath.startsWith('node_modules/better-sqlite3/')) {
          if (
            relativePath.startsWith('node_modules/better-sqlite3/deps/') ||
            relativePath.startsWith('node_modules/better-sqlite3/src/') ||
            relativePath.startsWith('node_modules/better-sqlite3/build/Release/obj.target/') ||
            relativePath === 'node_modules/better-sqlite3/build/Release/sqlite3.a'
          ) {
            return true
          }
          const prebuildMatch = /^node_modules\/better-sqlite3\/prebuilds\/([^/]+)\.node$/.exec(
            relativePath
          )
          if (prebuildMatch) {
            const currentArch = getArch() === 'arm64' ? 'arm64' : 'x64'
            const isDarwinUniversal =
              process.platform === 'darwin' &&
              (getArch() === 'universal' || process.env.npm_config_arch === 'universal')
            const allowed = isDarwinUniversal
              ? new Set(['darwin-arm64', 'darwin-x64'])
              : new Set([`${process.platform}-${currentArch}`])
            if (!allowed.has(prebuildMatch[1])) return true
          }
        }

        // 剔除 react-dom 开发/性能分析版本（保留生产构建以兼容 @voerkai18n/react）
        if (/^node_modules\/react-dom\/cjs\/.*\.development\.js$/.test(relativePath)) {
          return true
        }

        // 剔除不匹配当前平台架构的 sharp 二进制包
        if (relativePath.includes('node_modules/@img/sharp')) {
          // Windows 下 @img/sharp-win32-x64@0.35+ 已内置 libvips-42.dll，无需 sharp-libvips-win32-*
          if (process.platform === 'win32' && relativePath.includes('sharp-libvips-win32-')) {
            return true
          }
          const currentPlatform = process.platform
          const targetArch = getArch()
          const isDarwinUniversal =
            currentPlatform === 'darwin' &&
            (targetArch === 'universal' || process.env.npm_config_arch === 'universal')
          const isVips = relativePath.includes('sharp-libvips')
          const platformPrefix = isVips ? 'sharp-libvips-' : 'sharp-'

          if (isDarwinUniversal) {
            // macOS Universal 构建：必须同时保留 darwin-arm64 和 darwin-x64
            if (
              relativePath.includes(platformPrefix) &&
              !relativePath.includes(`${platformPrefix}darwin-arm64`) &&
              !relativePath.includes(`${platformPrefix}darwin-x64`)
            ) {
              return true
            }
          } else {
            const currentArch = targetArch === 'arm64' ? 'arm64' : 'x64'
            const targetSuffix = `${currentPlatform}-${currentArch}`

            if (
              relativePath.includes(platformPrefix) &&
              !relativePath.includes(`${platformPrefix}${targetSuffix}`)
            ) {
              return true
            }
          }
        }

        // 剔除 @firecrawl/anydoc 二进制包（已由 Omni Rust 原生引擎接管，不再打入 ASAR）
        if (relativePath.includes('node_modules/@firecrawl/anydoc')) {
          return true
        }

        // 剔除 macOS / Linux 的 pdf-poppler 库文件 (Windows下不需要)
        if (
          relativePath.startsWith('node_modules/pdf-poppler/lib/osx') ||
          relativePath.startsWith('node_modules/pdf-poppler/lib/linux')
        ) {
          return true
        }

        // 剔除 node_modules 中常见的源代码、文档、配置等无用文件
        const junkRegex = /\.(md|txt|rst|ts|tsx|jsx|map|scss|sass|less|styl)$/i
        if (junkRegex.test(relativePath)) {
          return true
        }

        // 剔除 node_modules 中特定的无用开发目录
        if (
          relativePath.includes('/test/') ||
          relativePath.includes('/tests/') ||
          relativePath.includes('/docs/') ||
          relativePath.includes('/example/') ||
          relativePath.includes('/examples/') ||
          relativePath.includes('/coverage/') ||
          relativePath.includes('/.github/')
        ) {
          return true
        }

        // 保留其他所有有效的 node_modules 文件
        return false
      }

      return false
    },
    // 应用 Bundle ID（macOS）
    appBundleId: IS_SEARCH_FREE_EDITION ? 'com.firefly.alight' : 'com.firefly.firefly-ai-folder',
    // 应用分类类型（macOS）
    appCategoryType: 'public.app-category.productivity',
    // Windows 元数据（与 360 等国内软件平台个人开发者实名主体对齐）
    appCopyright: 'Copyright © 2026 李伦',
    win32metadata: {
      CompanyName: '李伦',
      FileDescription: '萤核智能文件夹 (Firefly AI Folder)',
      ProductName: '萤核智能文件夹 (Firefly AI Folder)',
      OriginalFilename: `${EXECUTABLE_NAME}.exe`
    },
    // macOS 代码签名配置
    osxSign: FLAGS.IS_CODESIGNING_ENABLED
      ? {
          identity: 'Developer ID Application: Firefly (LT94ZKYDCJ)'
        }
      : undefined,
    // macOS 公证配置
    osxNotarize:
      FLAGS.IS_CODESIGNING_ENABLED && FLAGS.APPLE_ID_PASSWORD
        ? ({
            appleId: FLAGS.APPLE_ID,
            appleIdPassword: FLAGS.APPLE_ID_PASSWORD,
            teamId: 'LT94ZKYDCJ'
          } as NotaryToolPasswordCredentials)
        : undefined,
    // Windows 代码签名配置
    windowsSign: FLAGS.IS_CODESIGNING_ENABLED ? windowsSign : undefined,
    // 应用图标路径，指向根目录 assets 下的无后缀路径（Electron Packager 会根据平台自动补全）
    icon: path.join(absAssetsDir, 'icon'),
    // 是否保留垃圾文件
    junk: true,
    // 是否修剪不需要的文件
    prune: false,
    // 打包暂存目录必须与最终产物同卷，且**不得位于仓库目录树内**：
    // 1) Windows 下跨盘符（C:\Users\...\Temp -> D:\...\out）的目录 rename 直接返回 EPERM；
    // 2) 若暂存目录落在仓库内（含 .packager-tmp），electron-vite dev 与 engine/omni deploy --watch
    //    的 chokidar 监听会持有目录句柄，收尾 rename 同样被拒（Access is denied）。
    // 因此固定到「同卷、仓库外」的独立目录，可用 FF_PACKAGER_TMP 覆盖。
    tmpdir: process.env.FF_PACKAGER_TMP || path.resolve(__dirname, '../../..', '.ff-packager-tmp'),
    // macOS 通用应用配置：仅在 Universal 构建模式下启用，单架构打包时设为 undefined 防止体积膨胀与重复打包
    osxUniversal:
      getArch() === 'universal'
        ? {
            mergeASARs: true,
            singleArchFiles: '**/*',
            x64ArchFiles: '**/*'
          }
        : undefined
  },
  // 我们已经在 fix-pnpm-modules.js 中手动运行了 pnpm run rebuild:all
  // 根据环境决定是否让 Forge 自动重建原生模块
  // 在 CI 环境且非 Universal 模式下启用；在 Universal 模式下已由 rebuild-macos-universal 生成 Fat Binary，故跳过
  rebuildConfig: {
    onlyModules:
      (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true') &&
      process.env.BUILD_ARCH !== 'universal' &&
      process.env.ELECTRON_SKIP_NATIVE_REBUILD !== 'true'
        ? ['better-sqlite3', 'sharp']
        : [],
    // 在 CI 环境下不强制从源码构建，优先使用已编译好的二进制
    buildFromSource: false
  },
  // 打包器列表
  makers: [
    new MakerNSIS(
      {
        name: APP_NAME,
        productName: IS_SEARCH_FREE_EDITION ? 'firefly-alight' : 'firefly-ai-folder',
        authors: '李伦',
        copyright: 'Copyright © 2026 李伦',
        exe: `${EXECUTABLE_NAME}.exe`,
        executableName: EXECUTABLE_NAME,
        win: {
          executableName: EXECUTABLE_NAME
        },
        oneClick: false,
        allowToChangeInstallationDirectory: true,
        nsis: {
          oneClick: false,
          allowToChangeInstallationDirectory: true,
          deleteAppDataOnUninstall: true, // 确保卸载时删除 AppData 目录
          include: path.join(__dirname, 'build/installer.nsh'), // 包含自定义安装/卸载脚本
          guid: IS_SEARCH_FREE_EDITION
            ? '7c4e9a21-8b3d-4f6a-a512-9d0e4b7c1a83'
            : 'eb9b7d8c-2f8a-4d9f-9c8b-3e5f1a2b3c4d', // 双版本独立固定 GUID，支持 Windows 并存安装
          perMachine: true,
          allowElevation: true,
          createDesktopShortcut: false, // 统一交由 installer.nsh 按区域创建，避免中英文快捷方式并存
          createStartMenuShortcut: false,
          shortcutName: SHORTCUT_NAME,
          installerIcon: path.join(absAssetsDir, 'icon.ico'),
          uninstallerIcon: path.join(absAssetsDir, 'icon.ico'),
          artifactName: IS_SEARCH_FREE_EDITION
            ? `firefly-alight-${packageJson.version}-setup-${process.arch}.exe`
            : `firefly-ai-folder-${packageJson.version}-setup-full-${process.arch}.exe`,
          differentialPackage: true, // 开启差分包生成 (.blockmap)，安装包已控制在 1GB 安全水位线内
          displayLanguageSelector: false,
          // 熵分级压缩（Spec §2.3.1）：search_free offline 携带高熵密文 *.ffpc / semantic.pack，
          // 避免 maximum LZMA 在不可压缩密文上空耗数分钟构建时间
          ...(IS_SEARCH_FREE_EDITION ? { compression: 'normal' } : {})
        },
        getAppBuilderConfig: async () => ({
          productName: IS_SEARCH_FREE_EDITION ? 'firefly-alight' : 'firefly-ai-folder',
          copyright: 'Copyright © 2026 李伦',
          ...(IS_SEARCH_FREE_EDITION ? { compression: 'normal' } : {}),
          win: {
            executableName: EXECUTABLE_NAME
          },
          nsis: {
            oneClick: false,
            allowToChangeInstallationDirectory: true,
            deleteAppDataOnUninstall: true,
            include: path.join(__dirname, 'build/installer.nsh'),
            guid: IS_SEARCH_FREE_EDITION
              ? '7c4e9a21-8b3d-4f6a-a512-9d0e4b7c1a83'
              : 'eb9b7d8c-2f8a-4d9f-9c8b-3e5f1a2b3c4d',
            perMachine: true,
            allowElevation: true,
            createDesktopShortcut: false,
            createStartMenuShortcut: false,
            shortcutName: SHORTCUT_NAME,
            installerIcon: path.join(absAssetsDir, 'icon.ico'),
            uninstallerIcon: path.join(absAssetsDir, 'icon.ico'),
            artifactName: IS_SEARCH_FREE_EDITION
              ? `firefly-alight-${packageJson.version}-setup-${process.arch}.exe`
              : `firefly-ai-folder-${packageJson.version}-setup-full-${process.arch}.exe`,
            differentialPackage: true,
            displayLanguageSelector: false
          }
        })
      } as any,
      ['win32']
    ),

    // 备用方案：如果 NSIS 仍然失败，可以快速切换到 Squirrel
    /*
    new MakerSquirrel({
      name: "firefly-ai-folder",
      authors: "Firefly",
      exe: "firefly-ai-folder.exe",
      setupExe: `firefly-ai-folder-${packageJson.version}-setup.exe`,
      options: {
        name: "firefly-ai-folder",
        authors: "Firefly",
        exe: "firefly-ai-folder.exe"
      }
    }, ["win32"]),
    */

    // macOS - DMG 安装包
    new MakerDMG(
      {
        // 移除 name 属性以允许 Electron Forge 自动按照 version-arch 格式重命名输出文件
        // name: "firefly-ai-folder",
        title: APP_NAME, // 设置挂载时的卷标名称
        icon: path.join(absAssetsDir, 'icon.icns'),
        // 使用 ULFO 格式避免 UDZO 压缩在 CI 环境下 hdiutil detach 失败的问题
        // ULFO 是非压缩格式，构建更快且兼容性更好
        format: 'ULFO'
      },
      ['darwin']
    ),

    // Linux - DEB 安装包（Ubuntu/Debian）
    ...(process.env.LINUX_MAKER && process.env.LINUX_MAKER !== 'deb'
      ? []
      : [
          new MakerDeb(
            {
              options: {
                name: APP_NAME.toLowerCase(),
                productName: APP_NAME,
                bin: EXECUTABLE_NAME,
                maintainer: 'Firefly',
                homepage: 'https://aifolder.iocn.cn',
                description: packageJson.description,
                // 注册 firefly:// 协议 MIME 处理器以支持 Linux 深链回调
                mimeType: ['x-scheme-handler/firefly'],
                // 添加 dereference 选项，确保打包时解析符号链接
                // 这样可以彻底解决打包后 resources/app/node_modules/@firefly 目录下的 broken symlinks 问题
                dereference: true
              } as any
            },
            ['linux']
          )
        ]),

    // Linux - RPM 安装包（RedHat/CentOS/Fedora）
    ...(process.env.LINUX_MAKER && process.env.LINUX_MAKER !== 'rpm'
      ? []
      : [
          new MakerRpm(
            {
              options: {
                name: APP_NAME.toLowerCase(),
                productName: APP_NAME,
                bin: EXECUTABLE_NAME,
                homepage: 'https://aifolder.iocn.cn',
                description: packageJson.description,
                // 注册 firefly:// 协议 MIME 处理器以支持 Linux 深链回调
                mimeType: ['x-scheme-handler/firefly'],
                // 添加 dereference 选项，确保打包时解析符号链接
                ...({ dereference: true } as Record<string, unknown>),
                // 禁用二进制文件剥离 (stripping)，避免跨平台二进制文件导致的构建错误
                // 特别是当 aarch64 的 strip 尝试处理 x64 的 fastfetch 时会报错
                macros: {
                  __strip: '/bin/true',
                  __os_install_post: '/usr/lib/rpm/brp-compress'
                }
              } as any
            },
            ['linux']
          )
        ])
  ],
  // 插件配置
  plugins: [
    // Vite 插件配置
    /*
    new VitePlugin({
      // `build` 可以指定多个入口构建，可以是主进程、预加载脚本、工作进程等
      // 如果你熟悉 Vite 配置，这看起来会很熟悉
      build: [
        {
          // `entry` 只是对应配置文件中 `build.lib.entry` 的别名
          entry: "src/electron/main.ts",
          config: "vite.main.config.mts",
          target: "main",
        },
        {
          entry: "src/electron/preload.ts",
          config: "vite.preload.config.mts",
          target: "preload",
        },
      ],
      renderer: [
        {
          name: "main_window",
          config: "vite.renderer.config.mts",
        },
      ],
    }),
    */
    // Fuses 插件用于在打包时启用/禁用各种 Electron 功能
    // 在代码签名应用程序之前
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: true,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: false
    })
  ],
  // 发布配置
  publishers: [
    new PublisherGithub({
      repository: {
        owner: 'Leonard-Li777',
        name: 'firefly-ai-folder-desktop'
      },
      prerelease: true
    })
  ]
}

export default config

/**
 * 辅助函数
 */

// 注释掉 node-llama-cpp 相关函数，因为我们现在使用官方发布包

/*
 * 获取 node-llama-cpp 包的可选依赖项，这些是需要打包的二进制文件
 *
 * @returns {Array<string>} node-llama-cpp 包的可选依赖项
 */
/*
function getNodeLlamaBinaryDependenciesToKeep(
  arch: string = getArch(),
): Array<string> {
  // 使用官方发布包，不再需要这些依赖
  return [];
}
*/

/*
 * 获取我们不想保留的 node-llama-cpp 二进制文件
 */
/*
function getNodeLlamaBinaryDependenciesToIgnore(): Array<string> {
  // 使用官方发布包，不再需要这个函数
  return [];
}
*/

// 从文件夹获取项目列表的函数
function getItemsFromFolder(
  filePath: string,
  totalCollection: {
    path: string
    type: 'directory' | 'file' | 'link'
    empty: boolean
  }[] = []
) {
  try {
    const normalizedPath = path.normalize(filePath)
    const childItems = fs.readdirSync(normalizedPath)
    const getItemStats = fs.statSync(normalizedPath)

    if (getItemStats.isDirectory()) {
      totalCollection.push({
        path: normalizedPath,
        type: 'directory',
        empty: childItems.length === 0
      })
    }

    childItems.forEach(childItem => {
      const childItemNormalizedPath = path.join(normalizedPath, childItem)
      // 使用 lstatSync 而不是 statSync，避免在处理损坏的符号链接时抛出 ENOENT
      const childItemStats = fs.lstatSync(childItemNormalizedPath)

      if (childItemStats.isDirectory()) {
        getItemsFromFolder(childItemNormalizedPath, totalCollection)
      } else {
        totalCollection.push({
          path: childItemNormalizedPath,
          type: childItemStats.isSymbolicLink() ? 'link' : 'file',
          empty: false
        })
      }
    })
  } catch {
    return
  }

  return totalCollection
}

/**
 * 获取指定节点模块名称的所有生产依赖项
 *
 * @param nodeModuleNames 节点模块名称数组
 * @param includeNestedDeps 是否包含嵌套依赖项
 * @returns Promise<Set<string>> 依赖项集合
 */
async function getExternalNestedDependencies(nodeModuleNames: string[]): Promise<Set<string>> {
  const projectRoot = path.normalize(__dirname)
  const foundModules = new Set(nodeModuleNames)

  for (const external of nodeModuleNames) {
    type MyPublicClass<T> = {
      [P in keyof T]: T[P]
    }

    type MyPublicWalker = MyPublicClass<Walker> & {
      modules: Module[]
      walkDependenciesForModule: (moduleRoot: string, depType: DepType) => Promise<void>
    }

    const possibleModuleRoots = [
      path.join(projectRoot, 'node_modules', external),
      path.join(projectRoot, '../../node_modules', external)
    ]

    let moduleRoot = ''
    for (const root of possibleModuleRoots) {
      if (fs.existsSync(path.join(root, 'package.json'))) {
        moduleRoot = root
        break
      }
    }

    if (!moduleRoot) {
      logToFile(`[ERROR] flora-colossus: Could not find module ${external} in any node_modules`)
      continue
    }

    const walker = new Walker(moduleRoot) as unknown as MyPublicWalker

    walker.modules = []
    try {
      await walker.walkDependenciesForModule(moduleRoot, DepType.PROD)

      walker.modules
        .filter(dep => (dep.depType as number) === DepType.PROD)
        .map(dep => dep.name.split('/')[0])
        .forEach(name => foundModules.add(name))
    } catch (e) {
      logToFile(
        `[WARNING] flora-colossus: Failed to walk dependencies for ${external}: ${e instanceof Error ? e.message : String(e)}`
      )
    }
  }

  return foundModules
}

/**
 * 打包前运行的设置函数
 */
function setup() {
  if (process.platform === 'win32') {
    // 确保 Windows 代码签名文件存在
    if (!fs.existsSync(FLAGS.SIGNTOOL_PATH)) {
      console.warn('SignTool path does not exist, disabling codesigning')
      FLAGS.IS_CODESIGNING_ENABLED = false
    }
    if (!fs.existsSync(FLAGS.AZURE_CODE_SIGNING_DLIB)) {
      console.warn('Azure codesigning DLib path does not exist, disabling codesigning')
      FLAGS.IS_CODESIGNING_ENABLED = false
    }

    // 设置 TEMP 环境变量
    process.env.TEMP = process.env.TMP = path.join(os.homedir(), 'AppData', 'Local', 'Temp')

    // 写入 Azure 代码签名元数据
    fs.writeFileSync(
      FLAGS.AZURE_METADATA_JSON_PATH,
      JSON.stringify(
        {
          Endpoint: process.env.AZURE_CODE_SIGNING_ENDPOINT || 'https://wcus.codesigning.azure.net',
          CodeSigningAccountName: process.env.AZURE_CODE_SIGNING_ACCOUNT_NAME,
          CertificateProfileName: process.env.AZURE_CODE_SIGNING_CERTIFICATE_PROFILE_NAME
        },
        null,
        2
      )
    )
  }
}

/*
 * node-llama-cpp 二进制文件在其 package.json 中有一个 cpu 标志，这意味着
 * 它们需要一点强制才能安装
 *
 * 注释掉此函数，因为我们现在使用官方 llama.cpp 发布包
 *
 * @param buildPath 构建路径
 */
/*
async function forceInstallNodeLlamaBinaries(buildPath: string, arch: string) {
  // 使用官方发布包，不再需要这个函数
  logToFile('Using official llama.cpp release packages, skipping node-llama-cpp binary installation');
}
*/
