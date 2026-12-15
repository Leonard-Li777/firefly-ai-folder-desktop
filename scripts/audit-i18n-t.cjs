#!/usr/bin/env node

/**
 * 全面检测业务代码国际化合规性（TypeScript Compiler API AST + Rust UI 契约词法扫描）
 *
 * 检测规则（全部作为硬门禁报错，exit code = 1）：
 * 1. [MISSING_T] 未包裹 t() 的面向用户中文字符串（含字符串字面量、模板字符串片段、JSX 文本、渲染层 new Error('中文')）
 * 2. [DYNAMIC_T_ARG] t() 传入非静态字面量（构建期静态替换铁律）：
 *    - t(变量) / t(obj.prop) / t(MAP[k]) / t(fn())
 *    - t(`...${expr}...`) 模板插值
 *    - t('a' + b) 字符串拼接
 *    - t(cond ? 'A' : 'B') 三元表达式
 *    - t(t('...')) 双重包裹
 *    （仅当确属数据库/后端运行时动态词条时，允许在同行显式标注 `// i18n-dynamic-ok` 豁免）
 * 3. [STATIC_TOP_LEVEL_T] 模块顶层静态调用 t()（不在函数/箭头函数/方法/getter 内，切语言后无法动态刷新）
 * 4. [RUST_UI_CHINESE] Rust 后端 UI 契约文件中返回给前端的硬编码中文字符串（自动跳过注释、#[cfg(test)] 测试模块、日志宏 info!/warn!/error!/debug!/trace!/println! 与内部断言/比对）
 * 5. [LONG_PARAGRAPH_IN_T] 将多行（>=40字）或超长（>=120字）文本直接塞入普通 t()，必须迁入 @firefly/i18n-content
 * 6. [CONCAT_PARAGRAPH] 使用数组 join('\n')、多行模板嵌入多个 t() 或多行 '+' 链硬拼长段文本/提示词，必须整体迁入 @firefly/i18n-content
 * 7. [HARDCODED_PROMPT_OR_PARAGRAPH] 未国际化的硬编码长段 AI 提示词或面向用户的多段说明（含 systemPrompt 硬编码字面量）
 * 8. [MISSING_PARAGRAPH_ID] loadPromptParagraph/getPromptParagraphSync/preloadPromptParagraphs/useI18nParagraph/p() 引用了 @firefly/i18n-content 中不存在的段落 ID
 * 9. [PARAGRAPH_DOMAIN_MISMATCH] 渲染进程（或导入 paragraph-loader.browser 的共享模块）引用了未登记在 desktop-renderer.index.ts 中的段落 ID，或桌面主进程/引擎引用了官网专属 mh-* 段落
 *    （如确属内部调试文本或特例，允许在同行显式标注 `// i18n-paragraph-ok` 或 `// i18n-disable-line` 豁免）
 * 10. [HARDCODED_LOCALE_BRANCH] 禁止用 `isZh` / `startsWith('zh')` / `=== 'zh-CN'` 硬编码双语三元分支，或定义 `*_ZH` / `*_EN`、`{ zh: ..., en: ... }` 双语 UI 文案映射表；必须统一使用 VoerkaI18n 静态 `t('中文')` 以覆盖全部 10 种语言
 *    （如确属非 UI 语种逻辑如排序 locale 或模型选择，允许在同行显式标注 `// i18n-locale-branch-ok` 或 `// i18n-disable-line` 豁免）
 * 11. [NON_CHINESE_T_ARG] 禁止向 t() 传入不含任何中文字符的纯英文静态字符串（如 `t('Telegram:')`、`t('Global Service')`、`t('Send')`）：
 *    VoerkaI18n 以简体中文（zh-CN）为源语言，命中的词条必须由 Agent / 开发者明确二选一处理：
 *    ① 若属国际化专有产品/品牌名、通用缩写、技术标识或 CLI 参数（如 `Telegram:`、`GitHub`、`OCR`、`API Key`、`Base URL`），各语种均无需翻译 ➔ 直接去掉 t() 原样输出；
 *    ② 若属面向用户的英文业务文案（如 `Global Service`、`View Pricing on Website`、`Send`、`Join`），应随用户当前语言显示 ➔ 改写为中文源文案 `t('中文')`（避免中文界面回显英文）。
 *    （极少数确需按语种翻译的非中文源串，允许在同行显式标注 `// i18n-non-zh-ok` 或 `// i18n-disable-line` 豁免）
 *
 * 运行环境自适应：
 * - 在根目录 Monorepo 运行：自动扫描 apps/desktop/src/renderer、apps/firefly-ai-engine/src 以及引擎 Rust UI 契约文件
 * - 在 apps/desktop 独立仓运行：自动扫描 src/renderer
 * - 在 apps/firefly-ai-engine 独立仓运行：自动扫描 src 以及 src-tauri/src UI 契约 Rust 文件
 *
 * 可选参数：
 * - --all                 扩大 Monorepo TS/TSX 扫描范围至全仓 packages/pro
 * - --rust-all            扩大 Rust 扫描范围至 src-tauri/src 下全部 .rs 文件
 * - --no-rust             跳过 Rust .rs 扫描
 * - --dir=<relPath>       指定自定义 TS/TSX 扫描目录（可重复）
 * - --rust-file=<relPath> 指定自定义 Rust 文件或目录（可重复）
 */

const fs = require('fs')
const path = require('path')

const ROOT_DIR = path.resolve(__dirname, '..')

function loadTypeScript() {
  const candidates = [
    'typescript',
    path.join(ROOT_DIR, 'node_modules', 'typescript'),
    path.join(ROOT_DIR, 'apps', 'desktop', 'node_modules', 'typescript'),
    path.join(ROOT_DIR, 'apps', 'firefly-ai-engine', 'node_modules', 'typescript')
  ]
  if (process.env.NODE_PATH) {
    for (const entry of process.env.NODE_PATH.split(path.delimiter)) {
      if (entry) candidates.push(path.join(entry, 'typescript'))
    }
  }
  for (const mod of candidates) {
    try {
      return require(mod)
    } catch {
      // try next
    }
  }
  console.error('❌ 未找到 typescript 依赖，请先执行 pnpm install 或设置 NODE_PATH')
  process.exit(2)
}

const ts = loadTypeScript()

const MONOREPO_RENDERER_DIRS = [
  'apps/desktop/src/renderer',
  'apps/desktop/src/electron/main/ipc-handlers',
  'apps/desktop/src/electron/runtime-services/ipc',
  'apps/desktop/src/electron/config/local-workflow-source.ts',
  'apps/desktop/src/electron/runtime-services/system/catalog-seeds.ts',
  'apps/desktop/src/electron/runtime-services/system/tray-service.ts',
  'apps/desktop/src/electron/runtime-services/system/intl-oauth-loopback.ts',
  'apps/desktop/src/electron/main/window.ts',
  'apps/desktop/pro/packages/shared/src/utils/common-utils.ts',
  'apps/desktop/pro/packages/shared/src/utils/preview-tree-builder.ts',
  'apps/desktop/pro/packages/shared/src/utils/date-formatter.ts',
  'apps/desktop/pro/packages/shared/src/utils/directory-profile-utils.ts',
  'apps/desktop/pro/packages/core-engine/src/services/perspective-organize/identity-match-service.ts',
  'apps/firefly-ai-engine/src'
]

const MONOREPO_ALL_DIRS = [
  'apps/desktop/pro/packages/core-engine/src',
  'apps/desktop/pro/packages/shared/src',
  'apps/desktop/pro/packages/electron-llamaIndex-service/src',
  'apps/desktop/pro/packages/types/src',
  'apps/desktop/pro/packages/server/src',
  'packages/marketing-home/src',
  'packages/core-engine/src',
  'packages/shared/src',
  'packages/types/src',
  'apps/desktop/src'
]

// 长段文本与 AI 提示词专项门禁目标（覆盖后端提示词、弹窗排障指引与官网长文案）
const MONOREPO_PARAGRAPH_TARGETS = [
  'apps/desktop/src/renderer',
  'apps/desktop/src/electron/runtime-services/llm/task-specs',
  'apps/desktop/src/electron/runtime-services/filesystem/organize-real-directory-service',
  'apps/desktop/src/electron/runtime-services/system/omni-service/omni-binary-contract.ts',
  'apps/desktop/src/electron/runtime-services/system/omni-service/omni-service-binary-prober.ts',
  'apps/desktop/src/electron/runtime-services/database/database-service/migration.ts',
  'apps/desktop/pro/packages/core-engine/src/services',
  'apps/desktop/pro/packages/shared/src/utils/directory-policy-pack.ts',
  'apps/desktop/pro/src/smart-clustering',
  'apps/marketing-home/src'
]

const DESKTOP_PARAGRAPH_TARGETS = [
  'src/renderer',
  'src/electron/runtime-services/llm/task-specs',
  'src/electron/runtime-services/filesystem/organize-real-directory-service',
  'src/electron/runtime-services/system/omni-service/omni-binary-contract.ts',
  'src/electron/runtime-services/system/omni-service/omni-service-binary-prober.ts',
  'src/electron/runtime-services/database/database-service/migration.ts',
  'pro/packages/core-engine/src/services',
  'pro/packages/shared/src/utils/directory-policy-pack.ts',
  'pro/src/smart-clustering'
]

// 面向前端 UI 契约的 Rust 后端核心文件（API 响应、进程守护错误、自定义模型校验、驱动合规降级、引擎状态）
const ENGINE_RUST_UI_CONTRACT_FILES = [
  'src-tauri/src/server/api.rs',
  'src-tauri/src/server/custom_model.rs',
  'src-tauri/src/engine/process_guard.rs',
  'src-tauri/src/hardware/driver_compliance.rs',
  'src-tauri/src/engine/mod.rs'
]

function parseCliArgs(argv) {
  const customDirs = []
  const customRustTargets = []
  let scanAll = false
  let rustAll = false
  let noRust = false

  for (const arg of argv) {
    if (arg === '--all') scanAll = true
    else if (arg === '--rust-all') rustAll = true
    else if (arg === '--no-rust') noRust = true
    else if (arg.startsWith('--dir=')) customDirs.push(arg.slice('--dir='.length))
    else if (arg.startsWith('--rust-file='))
      customRustTargets.push(arg.slice('--rust-file='.length))
  }

  return { scanAll, rustAll, noRust, customDirs, customRustTargets }
}

function resolveScanTargets() {
  const { scanAll, rustAll, noRust, customDirs, customRustTargets } = parseCliArgs(
    process.argv.slice(2)
  )

  const isMonorepo =
    fs.existsSync(path.join(ROOT_DIR, 'apps', 'desktop', 'src', 'renderer')) ||
    fs.existsSync(path.join(ROOT_DIR, 'apps', 'firefly-ai-engine', 'src'))
  const isEngineStandalone =
    !isMonorepo &&
    fs.existsSync(path.join(ROOT_DIR, 'src')) &&
    fs.existsSync(path.join(ROOT_DIR, 'src-tauri', 'src'))
  const isDesktopStandalone =
    !isMonorepo && !isEngineStandalone && fs.existsSync(path.join(ROOT_DIR, 'src', 'renderer'))

  let tsDirs
  if (customDirs.length > 0) {
    tsDirs = customDirs
  } else if (isMonorepo) {
    tsDirs = scanAll ? MONOREPO_ALL_DIRS : MONOREPO_RENDERER_DIRS
  } else if (isEngineStandalone) {
    tsDirs = ['src']
  } else if (isDesktopStandalone) {
    tsDirs = [
      'src/renderer',
      'src/electron/main/ipc-handlers',
      'src/electron/runtime-services/ipc',
      'src/electron/config/local-workflow-source.ts',
      'src/electron/runtime-services/system/catalog-seeds.ts',
      'src/electron/runtime-services/system/tray-service.ts',
      'src/electron/runtime-services/system/intl-oauth-loopback.ts',
      'src/electron/main/window.ts',
      'pro/packages/shared/src/utils/common-utils.ts',
      'pro/packages/shared/src/utils/preview-tree-builder.ts',
      'pro/packages/shared/src/utils/date-formatter.ts',
      'pro/packages/shared/src/utils/directory-profile-utils.ts',
      'pro/packages/core-engine/src/services/perspective-organize/identity-match-service.ts'
    ]
  } else {
    tsDirs = []
  }

  let rustTargets = []
  if (!noRust) {
    if (customRustTargets.length > 0) {
      rustTargets = customRustTargets
    } else if (isMonorepo) {
      rustTargets = rustAll
        ? ['apps/firefly-ai-engine/src-tauri/src']
        : ENGINE_RUST_UI_CONTRACT_FILES.map(f => path.posix.join('apps/firefly-ai-engine', f))
    } else if (isEngineStandalone) {
      rustTargets = rustAll ? ['src-tauri/src'] : ENGINE_RUST_UI_CONTRACT_FILES
    }
  }

  let paragraphTargets = []
  if (customDirs.length > 0) {
    paragraphTargets = customDirs
  } else if (isMonorepo) {
    paragraphTargets = MONOREPO_PARAGRAPH_TARGETS
  } else if (isDesktopStandalone) {
    paragraphTargets = DESKTOP_PARAGRAPH_TARGETS
  }

  return { tsDirs, rustTargets, paragraphTargets }
}

// 忽略的文件路径关键词（已移除过宽的 /constants/ 整目录忽略）
const IGNORE_PATH_PATTERNS = [
  /[/\\]languages[/\\]/,
  /[/\\]__tests__[/\\]/,
  /\.test\.[jt]sx?$/,
  /\.spec\.[jt]sx?$/,
  /[/\\]locales[/\\]/,
  /[/\\]assets[/\\]/,
  /\.d\.ts$/,
  /\.generated\.[jt]sx?$/,
  /[/\\]generated[/\\]/,
  /pinyin-table\.ts$/,
  /taxonomy/i,
  /blueprint/i,
  /aho-corasick\.ts$/,
  /controlled[-_]?tag[-_]?resolver\.ts$/,
  /tag-admissibility\.ts$/,
  /tag-utils\.ts$/,
  /voice|voices/i,
  /[/\\]mocks?[/\\]/i,
  /mock-client\.ts$/,
  /\.stories\.[jt]sx?$/
]

// 忽略特定的系统配置、诊断监控或纯算法工具文件
const SYSTEM_INTERNAL_FILES = new Set([
  'posthog.ts',
  'file-constants.ts',
  'file-dimension-source.ts',
  'dom-mutation-monitor.ts' // 内部 DOM 性能与 PostHog 限流诊断报告，非用户 UI
])

const CHINESE_REGEX = /[\u4e00-\u9fa5]/
const ASCII_LETTER_REGEX = /[A-Za-z]/

// 单行豁免注解与特定非 UI 常量模式
const LINE_DISABLE_REGEX = /(?:\/\/|\/\*)\s*i18n-(?:disable-line|ignore)\b/i
const LINE_DYNAMIC_OK_REGEX = /(?:\/\/|\/\*)\s*i18n-(?:dynamic-ok|disable-line|ignore)\b/i
const LINE_LOCALE_BRANCH_OK_REGEX =
  /(?:\/\/|\/\*)\s*i18n-(?:locale-branch-ok|disable-line|ignore)\b/i
const LINE_NON_ZH_OK_REGEX = /(?:\/\/|\/\*)\s*i18n-(?:non-zh-ok|disable-line|ignore)\b/i
const ZH_LOCALE_IDENT_REGEX = /^(?:isZh|isChinese|isZhCN|isZhLocale|isChineseLocale)$/i
const ZH_LOCALE_EXPR_REGEX =
  /(?:\.startsWith\s*\(\s*['"]zh['"]|===?\s*['"]zh(?:-CN)?['"]|!==?\s*['"]zh(?:-CN)?['"])/i
const BILINGUAL_MAP_NAME_REGEX = /(?:^(ZH|EN)_|_(ZH|EN)$)/
const NON_UI_LINE_PATTERNS = [
  /__DOM_MONITOR__/,
  /CJK_RE\s*=/,
  // 微信公众号/固定品牌账号名称常量（不可翻译为英文，否则搜不到公众号）
  /\bOA_ACCOUNT_NAME\s*=/
]

const NON_UI_CALLEE_REGEX = new RegExp(
  [
    // 日志与控制台
    '^(?:logger|console|log|loggingService|logManager|this\\.log(?:ger)?)\\??\\.(?:info|warn|error|debug|trace|log|dir|table|time|timeEnd|group|groupCollapsed|groupEnd|assert)$',
    '^this\\.log$',
    // 埋点与监控
    '^(?:captureEvent|captureException|captureMessage|logAppError|reportError|trackEvent|sendAnalytics|assert|invariant|concept)$',
    '^posthog\\??\\.(?:capture|identify|people|register)$',
    '^performance\\.(?:mark|measure)$',
    // IPC / 存储 / 底层文件与数据库操作
    '^(?:ipcRenderer|ipcMain)\\.(?:send|invoke|on|once|handle|removeListener)$',
    '^(?:localStorage|sessionStorage)\\.(?:getItem|setItem|removeItem)$',
    '^(?:saveToFile|writeFileSync|readFileSync)$',
    '^(?:db|sql|knex|prisma)\\.(?:raw|query|exec|prepare)$'
  ].join('|')
)

const COMPARISON_METHODS = new Set([
  'includes',
  'indexOf',
  'lastIndexOf',
  'startsWith',
  'endsWith',
  'match',
  'search',
  'test',
  'localeCompare',
  'get',
  'has',
  'delete',
  'getAttribute',
  'querySelector',
  'querySelectorAll'
])

const EQUALITY_OPERATORS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken
])

function isIgnoredPath(filePath) {
  const baseName = path.basename(filePath)
  if (SYSTEM_INTERNAL_FILES.has(baseName)) return true
  return IGNORE_PATH_PATTERNS.some(pattern => pattern.test(filePath))
}

function getAllFiles(dirPath, extRegex, fileList = []) {
  if (!fs.existsSync(dirPath)) return fileList
  const stat = fs.statSync(dirPath)
  if (stat.isFile()) {
    if (extRegex.test(path.basename(dirPath))) {
      fileList.push(dirPath)
    }
    return fileList
  }
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      if (
        [
          'node_modules',
          'dist',
          'target',
          '.git',
          '.vite',
          '__tests__',
          'generated',
          'locales'
        ].includes(entry.name)
      ) {
        continue
      }
      getAllFiles(fullPath, extRegex, fileList)
    } else if (entry.isFile()) {
      if (extRegex.test(entry.name) && !isIgnoredPath(fullPath)) {
        fileList.push(fullPath)
      }
    }
  }
  return fileList
}

function getScriptKind(filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (filePath.endsWith('.js')) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function isTCall(node) {
  if (!ts.isCallExpression(node)) return false
  const expr = node.expression
  if (ts.isIdentifier(expr)) {
    return expr.text === 't' || expr.text === 't_static'
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return expr.name.text === 't' || expr.name.text === 't_static'
  }
  return false
}

function isNonUiCallNode(node, sf) {
  if (ts.isNewExpression(node)) {
    const callee = node.expression.getText(sf).replace(/\s+/g, '')
    // 正则构造豁免；new Error(...) 在渲染层不再默认豁免（避免面向用户的 throw new Error('中文') 漏检）
    return callee === 'RegExp'
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText(sf).replace(/\s+/g, '')
    if (NON_UI_CALLEE_REGEX.test(callee)) return true
    if (callee === 'require') return true
  }
  return false
}

function isStaticStringLiteral(node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
}

/**
 * 判断字符串/模板/JSX文本节点是否位于合法的非 UI 或已包裹 t() 祖先上下文内
 */
function isIgnoredStringContext(node, sf) {
  let cur = node.parent
  let child = node

  while (cur) {
    // 1. TS 类型上下文 / 类型断言 (`as '中文'`)
    if (
      ts.isTypeNode(cur) ||
      ts.isTypeAliasDeclaration(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeLiteralNode(cur)
    ) {
      return true
    }

    // 2. import / export 路径
    if (ts.isImportDeclaration(cur) || ts.isExportDeclaration(cur)) {
      return true
    }

    // 3. 合法静态 t('...') 的第 1 个参数（非静态字面量由 DYNAMIC_T_ARG 专项报错，不重复报 MISSING_T）
    if (isTCall(cur) && cur.arguments.length > 0 && cur.arguments[0] === child) {
      return true
    }

    // 4. 非 UI 调用（logger / console / captureEvent / concept / ipc / storage / RegExp 等）
    if (isNonUiCallNode(cur, sf)) {
      return true
    }

    // 5. 严格相等/不等比对 (`=== '中文'`, `x !== '中文'`)
    if (ts.isBinaryExpression(cur) && EQUALITY_OPERATORS.has(cur.operatorToken.kind)) {
      return true
    }

    // 6. switch case 匹配 (`case '中文':`)
    if (ts.isCaseClause(cur) && cur.expression === child) {
      return true
    }

    // 7. 集合/字符串查询比对方法：str.includes('中文') / map.get('中文') / ['中文A', '中文B'].includes(val)
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const methodName = cur.expression.name.text
      if (COMPARISON_METHODS.has(methodName)) {
        // 正向传参：str.includes('中文')
        if (cur.arguments.includes(child)) return true
        // 反向数组比对：['中文A', '中文B'].includes(val)
        if (
          (methodName === 'includes' || methodName === 'indexOf') &&
          cur.expression.expression === child
        ) {
          return true
        }
      }
    }

    // 处理 ['中文A', '中文B'].includes(val) 时，child 为 ArrayLiteralExpression
    if (
      ts.isArrayLiteralExpression(cur) &&
      cur.parent &&
      ts.isPropertyAccessExpression(cur.parent) &&
      cur.parent.expression === cur &&
      (cur.parent.name.text === 'includes' || cur.parent.name.text === 'indexOf')
    ) {
      return true
    }

    child = cur
    cur = cur.parent
  }

  return false
}

function classifyDynamicTArg(arg0) {
  if (isTCall(arg0)) {
    return '禁止双重包裹 t(t(...))'
  }
  if (ts.isTemplateExpression(arg0)) {
    return "t() 不支持带 ${...} 插值的模板字符串（构建期无法提取），请改用占位符如 t('...{key}...', { key })"
  }
  if (ts.isBinaryExpression(arg0) && arg0.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return 't() 不支持字符串拼接（构建期无法提取），请改用占位符插值'
  }
  if (ts.isConditionalExpression(arg0)) {
    return "t() 不支持三元表达式（构建期无法提取），请改写为 cond ? t('A') : t('B')"
  }
  return 't() 仅支持静态字符串字面量（构建期静态替换），禁止传入变量/属性/函数调用；如确为后端或数据库动态词条请显式加 // i18n-dynamic-ok'
}

function inspectTsFile(filePath) {
  const rawContent = fs.readFileSync(filePath, 'utf8')
  const rawLines = rawContent.split(/\r?\n/)
  const sf = ts.createSourceFile(
    filePath,
    rawContent,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(filePath)
  )

  const relFile = path.relative(ROOT_DIR, filePath)
  const findings = []
  const seenKey = new Set()

  function addFinding(rule, lineNum, suspect, reason, isTemplateBlock = false) {
    const key = `${rule}:${lineNum}:${suspect}`
    if (seenKey.has(key)) return
    seenKey.add(key)
    findings.push({
      file: relFile,
      rule,
      lineNum,
      code: (rawLines[lineNum - 1] || '').trim(),
      suspect,
      reason,
      isTemplateBlock
    })
  }

  function hasLineDisable(
    lineNum,
    allowDynamicOk = false,
    allowLocaleBranchOk = false,
    allowNonZhOk = false
  ) {
    const rawLine = rawLines[lineNum - 1] || ''
    if (allowDynamicOk && LINE_DYNAMIC_OK_REGEX.test(rawLine)) return true
    if (allowLocaleBranchOk && LINE_LOCALE_BRANCH_OK_REGEX.test(rawLine)) return true
    if (allowNonZhOk && LINE_NON_ZH_OK_REGEX.test(rawLine)) return true
    if (LINE_DISABLE_REGEX.test(rawLine)) return true
    if (NON_UI_LINE_PATTERNS.some(p => p.test(rawLine))) return true
    return false
  }

  function isZhLocaleCondition(expr) {
    let cur = expr
    while (ts.isParenthesizedExpression(cur)) cur = cur.expression
    if (ts.isPrefixUnaryExpression(cur) && cur.operator === ts.SyntaxKind.ExclamationToken) {
      cur = cur.operand
      while (ts.isParenthesizedExpression(cur)) cur = cur.expression
    }
    if (ts.isIdentifier(cur) && ZH_LOCALE_IDENT_REGEX.test(cur.text)) {
      return true
    }
    const text = expr.getText(sf)
    return ZH_LOCALE_EXPR_REGEX.test(text)
  }

  function isBilingualMapRef(expr) {
    const text = expr.getText(sf).trim()
    return (
      /(?:^|_)(?:ZH|EN)(?:_|$)/.test(text) ||
      /\.(?:zh|en)\b/i.test(text) ||
      /\[['"](?:zh|zh-CN|en|en-US)['"]\]/i.test(text)
    )
  }

  function exprContainsChineseLiteral(expr) {
    let found = false
    function walk(n) {
      if (found) return
      // 已经包裹在 t('...') 中的静态词条走 VoerkaI18n 翻译，不视作硬编码中文分支（如 voice.lang === 'zh' ? t('中文') : ...）
      if (isTCall(n)) return
      if (
        (ts.isStringLiteral(n) ||
          ts.isNoSubstitutionTemplateLiteral(n) ||
          ts.isTemplateHead(n) ||
          ts.isTemplateMiddle(n) ||
          ts.isTemplateTail(n)) &&
        CHINESE_REGEX.test(n.text)
      ) {
        found = true
        return
      }
      ts.forEachChild(n, walk)
    }
    walk(expr)
    return found
  }

  const bilingualMapDecls = new Map() // baseName -> { zh?: { lineNum, name }, en?: { lineNum, name } }

  function visit(node, fnDepth) {
    // 规则 10a：[HARDCODED_LOCALE_BRANCH] 禁止 isZh / startsWith('zh') / === 'zh-CN' 硬编码双语三元分支
    if (ts.isConditionalExpression(node) && isZhLocaleCondition(node.condition)) {
      const startPos = node.getStart(sf)
      const lineNum = sf.getLineAndCharacterOfPosition(startPos).line + 1
      if (!hasLineDisable(lineNum, false, true)) {
        const hasZhLiteral =
          exprContainsChineseLiteral(node.whenTrue) || exprContainsChineseLiteral(node.whenFalse)
        const hasBilingualMap =
          isBilingualMapRef(node.whenTrue) && isBilingualMapRef(node.whenFalse)
        if (hasZhLiteral || hasBilingualMap) {
          addFinding(
            'HARDCODED_LOCALE_BRANCH',
            lineNum,
            node.getText(sf).replace(/\s+/g, ' ').slice(0, 120),
            "禁止用 isZh / startsWith('zh') / === 'zh-CN' 硬编码中英双语分支，请改用 VoerkaI18n 静态 t('中文') 以支持全部 10 种语言（确属非 UI 语种逻辑可加 // i18n-locale-branch-ok）"
          )
        }
      }
    }

    // 规则 10b：[HARDCODED_LOCALE_BRANCH] 检测成对的 *_ZH / *_EN 硬编码双语映射表
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      const varName = node.name.text
      const m = varName.match(BILINGUAL_MAP_NAME_REGEX)
      if (m) {
        const tag = (m[1] || m[2]).toLowerCase()
        const baseName = varName.replace(/^(?:ZH|EN)_/, '').replace(/_(?:ZH|EN)$/, '')
        const lineNum = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        if (!hasLineDisable(lineNum, false, true)) {
          if (!bilingualMapDecls.has(baseName)) bilingualMapDecls.set(baseName, {})
          bilingualMapDecls.get(baseName)[tag] = { lineNum, name: varName }
        }
      }
    }

    // 规则 10c：[HARDCODED_LOCALE_BRANCH] 检测 { zh: ..., en: ... } 硬编码双语字典对象
    if (ts.isObjectLiteralExpression(node)) {
      let zhProp = null
      let enProp = null
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop)) continue
        const rawKey = ts.isIdentifier(prop.name)
          ? prop.name.text
          : ts.isStringLiteral(prop.name)
            ? prop.name.text
            : ''
        if (rawKey === 'zh' || rawKey === 'zh-CN') zhProp = prop
        else if (rawKey === 'en' || rawKey === 'en-US') enProp = prop
      }
      if (zhProp && enProp && exprContainsChineseLiteral(zhProp.initializer)) {
        const lineNum = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        if (!hasLineDisable(lineNum, false, true)) {
          addFinding(
            'HARDCODED_LOCALE_BRANCH',
            lineNum,
            node.getText(sf).replace(/\s+/g, ' ').slice(0, 120),
            "禁止定义硬编码 { zh, en } 双语 UI 文案字典，请改用 VoerkaI18n 静态 t('中文') 以支持全部 10 种语言（确属非 UI 配置可加 // i18n-locale-branch-ok）"
          )
        }
      }
    }
    // 规则 2 & 3：审计所有 t(...) / t_static(...) 调用
    if (isTCall(node) && node.arguments.length > 0) {
      const arg0 = node.arguments[0]
      const startPos = node.getStart(sf)
      const lineNum = sf.getLineAndCharacterOfPosition(startPos).line + 1
      const callSnippet = node.getText(sf).replace(/\s+/g, ' ').slice(0, 120)

      // 规则 3：模块顶层静态调用 t()（切语言无法动态刷新）
      if (fnDepth === 0 && !hasLineDisable(lineNum, false)) {
        addFinding(
          'STATIC_TOP_LEVEL_T',
          lineNum,
          callSnippet,
          '模块顶层静态调用 t() 在切换语言后无法动态刷新，请改用函数或 getter 动态返回'
        )
      }

      // 规则 2：t() 参数必须为静态字符串字面量
      if (!isStaticStringLiteral(arg0)) {
        if (!hasLineDisable(lineNum, true)) {
          addFinding('DYNAMIC_T_ARG', lineNum, callSnippet, classifyDynamicTArg(arg0))
        }
      } else if (
        ASCII_LETTER_REGEX.test(arg0.text) &&
        !CHINESE_REGEX.test(arg0.text) &&
        !hasLineDisable(lineNum, false, false, true)
      ) {
        // 规则 11：[NON_CHINESE_T_ARG] 禁止向 t() 传入纯英文/不含任何中文的静态字面量（如 t('Telegram:') / t('Global Service')）
        addFinding(
          'NON_CHINESE_T_ARG',
          lineNum,
          callSnippet,
          "t() 源语言为简体中文，禁止传入纯英文静态串。请明确判断：① 若为国际化专有产品/品牌名/通用缩写/CLI 参数（如 'Telegram:'、'GitHub'、'OCR'）无需翻译，请直接去掉 t() 原样输出；② 若为面向用户的英文业务文案（如 'Global Service'、'Send'），请改为中文源文案 t('中文')（极少数特例可加 // i18n-non-zh-ok）"
        )
      }
    }

    // 规则 1：检测未包裹 t() 的裸中文（字符串、模板片段、JSX 文本）
    const isTextNode =
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)

    if (isTextNode && CHINESE_REGEX.test(node.text)) {
      const startPos = node.getStart(sf)
      const lineNum = sf.getLineAndCharacterOfPosition(startPos).line + 1
      if (!hasLineDisable(lineNum, false) && !isIgnoredStringContext(node, sf)) {
        const snippet = ts.isJsxText(node)
          ? node.text.trim()
          : node.getText(sf).replace(/\s+/g, ' ').slice(0, 120)
        const rawLine = rawLines[lineNum - 1] || ''
        const isTemplateBlock =
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          rawLine.includes('`')
        if (snippet && CHINESE_REGEX.test(snippet)) {
          addFinding('MISSING_T', lineNum, snippet, '未包裹 t() 的中文字符串', isTemplateBlock)
        }
      }
    }

    const entersFn =
      ts.isFunctionLike(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    const nextDepth = entersFn ? fnDepth + 1 : fnDepth
    ts.forEachChild(node, child => visit(child, nextDepth))
  }

  visit(sf, 0)

  // 规则 10b 汇总：仅当同文件中成对出现 *_ZH 与 *_EN 对象字面量时上报
  for (const [, pair] of bilingualMapDecls.entries()) {
    if (pair.zh && pair.en) {
      addFinding(
        'HARDCODED_LOCALE_BRANCH',
        pair.zh.lineNum,
        `${pair.zh.name} / ${pair.en.name}`,
        "禁止成对定义硬编码 *_ZH / *_EN 双语映射表，请改用 VoerkaI18n 静态 t('中文') 以支持全部 10 种语言（确属非 UI 配置可加 // i18n-locale-branch-ok）"
      )
    }
  }

  return findings
}

// ============================================================================
// 规则 5–8：长段文本与 AI 提示词国际化门禁（@firefly/i18n-content 强制约束）
// ============================================================================

const LINE_PARAGRAPH_OK_REGEX = /i18n-paragraph-ok/
const SQL_STATEMENT_REGEX =
  /^\s*`?\s*(?:SELECT|INSERT|UPDATE|DELETE|CREATE\s+TABLE|PRAGMA|WITH|ALTER\s+TABLE|DROP\s+TABLE)\b/i
const PROMPT_MARKER_REGEX =
  /(?:你是一个|你是文件|你是专业|请严格输出\s*JSON|请根据用户提供|请为未归类文件|You are (?:a|an) [^.\n]{4,}|Output JSON:|Return ONLY valid JSON|System prompt:|## 输出格式)/i

function loadValidParagraphIds() {
  const i18nContentCandidates = [
    path.join(
      ROOT_DIR,
      'apps/desktop/pro/packages/i18n-content/src/languages/paragraphs/zh-CN/index.ts'
    ),
    path.join(ROOT_DIR, 'pro/packages/i18n-content/src/languages/paragraphs/zh-CN/index.ts')
  ]
  const marketingHomeCandidates = [
    path.join(ROOT_DIR, 'apps/marketing-home/src/languages/paragraphs/zh-CN/index.ts')
  ]
  const ids = new Set()
  let foundAny = false
  const re = /'([a-z0-9-]+)'\s*:\s*\(\)\s*=>\s*import/g

  const readIndexFile = idxPath => {
    const content = fs.readFileSync(idxPath, 'utf8')
    re.lastIndex = 0
    let m
    while ((m = re.exec(content)) !== null) {
      ids.add(m[1])
    }
    foundAny = true
  }

  for (const idxPath of i18nContentCandidates) {
    if (fs.existsSync(idxPath)) {
      readIndexFile(idxPath)
      break
    }
  }
  for (const idxPath of marketingHomeCandidates) {
    if (fs.existsSync(idxPath)) {
      readIndexFile(idxPath)
      break
    }
  }
  return foundAny ? ids : null
}

function loadDesktopRendererParagraphIds() {
  const candidates = [
    path.join(
      ROOT_DIR,
      'apps/desktop/pro/packages/i18n-content/src/languages/paragraphs/desktop-renderer.index.ts'
    ),
    path.join(
      ROOT_DIR,
      'pro/packages/i18n-content/src/languages/paragraphs/desktop-renderer.index.ts'
    )
  ]
  for (const idxPath of candidates) {
    if (fs.existsSync(idxPath)) {
      const content = fs.readFileSync(idxPath, 'utf8')
      const ids = new Set()
      const re = /'([a-z0-9-]+)'\s*:\s*\(\)\s*=>\s*import/g
      let m
      while ((m = re.exec(content)) !== null) {
        ids.add(m[1])
      }
      return ids
    }
  }
  return null
}

function isInsideLogOrErrorCall(node, sf) {
  let cur = node.parent
  while (cur) {
    if (ts.isCallExpression(cur)) {
      const exprText = cur.expression.getText(sf)
      if (/^(?:console|logger|log|this\.logger)\./i.test(exprText)) {
        return true
      }
    }
    cur = cur.parent
  }
  return false
}

function inspectParagraphFile(filePath, validParagraphIds, rendererParagraphIds = null) {
  const rawContent = fs.readFileSync(filePath, 'utf8')
  const rawLines = rawContent.split(/\r?\n/)
  const sf = ts.createSourceFile(
    filePath,
    rawContent,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(filePath)
  )

  const relFile = path.relative(ROOT_DIR, filePath)
  const findings = []
  const seenKey = new Set()

  function isLineExempt(lineNum) {
    const rawLine = rawLines[lineNum - 1] || ''
    return (
      LINE_DISABLE_REGEX.test(rawLine) ||
      LINE_PARAGRAPH_OK_REGEX.test(rawLine) ||
      NON_UI_LINE_PATTERNS.some(p => p.test(rawLine))
    )
  }

  function addFinding(rule, lineNum, suspect, reason) {
    const key = `${rule}:${lineNum}:${suspect}`
    if (seenKey.has(key)) return
    seenKey.add(key)
    findings.push({
      file: relFile,
      rule,
      lineNum,
      code: (rawLines[lineNum - 1] || '').trim(),
      suspect,
      reason,
      isTemplateBlock: true
    })
  }

  function getLineNum(node) {
    return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  }

  function visit(node) {
    // 规则 5：[LONG_PARAGRAPH_IN_T] 多行或超长静态文案塞入普通 t()
    if (isTCall(node) && node.arguments.length > 0) {
      const arg0 = node.arguments[0]
      if (isStaticStringLiteral(arg0)) {
        const text = arg0.text || ''
        if ((text.includes('\n') && text.length >= 40) || text.length >= 120) {
          const lineNum = getLineNum(node)
          if (!isLineExempt(lineNum)) {
            addFinding(
              'LONG_PARAGRAPH_IN_T',
              lineNum,
              node.getText(sf).replace(/\s+/g, ' ').slice(0, 120),
              '大段多行（>=40字）或超长文本（>=120字）禁止直接传入 t()，请抽取至 apps/desktop/pro/packages/i18n-content 按段落 ID 管理'
            )
          }
        }
      }
    }

    // 规则 6a：[CONCAT_PARAGRAPH] 数组字面量 [...].join('\n') 拼接长段文本或提示词（含硬编码或拆句 t()）
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'join' &&
      ts.isArrayLiteralExpression(node.expression.expression) &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text.includes('\n')
    ) {
      const elems = node.expression.expression.elements
      if (elems.length >= 3 && !isInsideLogOrErrorCall(node, sf)) {
        const arrText = node.expression.expression.getText(sf)
        const tCount = (arrText.match(/\bt\s*\(/g) || []).length
        const isLongCjkArray =
          elems.length >= 4 && CHINESE_REGEX.test(arrText) && arrText.length >= 180
        const isMultiTParagraph = elems.length >= 4 && tCount >= 3
        const isPromptArray = PROMPT_MARKER_REGEX.test(arrText)
        if (isMultiTParagraph || isLongCjkArray || isPromptArray) {
          const lineNum = getLineNum(node)
          if (!isLineExempt(lineNum)) {
            addFinding(
              'CONCAT_PARAGRAPH',
              lineNum,
              arrText.replace(/\s+/g, ' ').slice(0, 120),
              '禁止使用数组 [...].join("\\n") 硬拼长段文本/提示词（无论是否拆句调用 t()），请整体迁入 apps/desktop/pro/packages/i18n-content 管理'
            )
          }
        }
      }
    }

    // 规则 6b：[CONCAT_PARAGRAPH] 多行模板字面量嵌入 >= 3 个 t() 硬拼长段文本
    if (ts.isTemplateExpression(node) && !isInsideLogOrErrorCall(node, sf)) {
      const raw = node.getText(sf)
      const lineCount = raw.split('\n').length
      if (lineCount >= 3 && !SQL_STATEMENT_REGEX.test(raw)) {
        const tCount = (raw.match(/\$\{\s*t\s*\(/g) || []).length
        if (tCount >= 3) {
          const lineNum = getLineNum(node)
          if (!isLineExempt(lineNum)) {
            addFinding(
              'CONCAT_PARAGRAPH',
              lineNum,
              raw.replace(/\s+/g, ' ').slice(0, 120),
              '禁止在多行模板字符串中拆句拼接多个 t() 构造长段文本/提示词，请整体迁入 apps/desktop/pro/packages/i18n-content 管理'
            )
          }
        }
      }
    }

    // 规则 6c：[CONCAT_PARAGRAPH] 字符串 '+' 链硬拼多行提示词/长段中文
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      !(
        ts.isBinaryExpression(node.parent) &&
        node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken
      ) &&
      !isInsideLogOrErrorCall(node, sf)
    ) {
      const literals = []
      const collect = n => {
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
          collect(n.left)
          collect(n.right)
        } else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
          literals.push(n.text)
        }
      }
      collect(node)
      if (literals.length >= 2) {
        const joined = literals.join('')
        if (
          joined.includes('\n') &&
          joined.length >= 80 &&
          (PROMPT_MARKER_REGEX.test(joined) || (CHINESE_REGEX.test(joined) && literals.length >= 3))
        ) {
          const lineNum = getLineNum(node)
          if (!isLineExempt(lineNum)) {
            addFinding(
              'CONCAT_PARAGRAPH',
              lineNum,
              joined.replace(/\s+/g, ' ').slice(0, 120),
              '禁止使用多段字符串 "+" 硬拼长段文本/提示词，请迁入 apps/desktop/pro/packages/i18n-content 管理'
            )
          }
        }
      }
    }

    // 规则 7a：[HARDCODED_PROMPT_OR_PARAGRAPH] 未国际化的硬编码 AI 提示词字面量（中英文通用）
    if (
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateExpression(node)) &&
      !isInsideLogOrErrorCall(node, sf)
    ) {
      const raw =
        ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
          ? node.text
          : node.getText(sf)
      if (raw.length >= 60 && !SQL_STATEMENT_REGEX.test(raw) && PROMPT_MARKER_REGEX.test(raw)) {
        const lineNum = getLineNum(node)
        if (!isLineExempt(lineNum)) {
          addFinding(
            'HARDCODED_PROMPT_OR_PARAGRAPH',
            lineNum,
            raw.replace(/\s+/g, ' ').slice(0, 120),
            '检测到未国际化的硬编码 AI 提示词/长段说明，必须迁入 apps/desktop/pro/packages/i18n-content 并通过 loadPromptParagraph 加载'
          )
        }
      }
    }

    // 规则 7b：[HARDCODED_PROMPT_OR_PARAGRAPH] 对象属性 systemPrompt: '...' 硬编码非空字面量
    if (ts.isPropertyAssignment(node) && !isInsideLogOrErrorCall(node, sf)) {
      const propName =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : ''
      if (
        propName === 'systemPrompt' &&
        (ts.isStringLiteral(node.initializer) ||
          ts.isNoSubstitutionTemplateLiteral(node.initializer))
      ) {
        const val = node.initializer.text.trim()
        if (val.length >= 20) {
          const lineNum = getLineNum(node)
          if (!isLineExempt(lineNum)) {
            addFinding(
              'HARDCODED_PROMPT_OR_PARAGRAPH',
              lineNum,
              val.replace(/\s+/g, ' ').slice(0, 120),
              '禁止在 systemPrompt 属性中硬编码提示词字面量，请迁入 apps/desktop/pro/packages/i18n-content 并通过 loadPromptParagraph 加载'
            )
          }
        }
      }
    }

    // 规则 8 & 9：[MISSING_PARAGRAPH_ID] / [PARAGRAPH_DOMAIN_MISMATCH]
    // 校验段落 ID 在 @firefly/i18n-content 编译产物中真实存在且符合消费域边界
    if (validParagraphIds && ts.isCallExpression(node) && node.arguments.length > 0) {
      const expr = node.expression
      const fnName = ts.isIdentifier(expr)
        ? expr.text
        : ts.isPropertyAccessExpression(expr)
          ? expr.name.text
          : ''
      const isSingleIdCall =
        fnName === 'loadPromptParagraph' ||
        fnName === 'getPromptParagraphSync' ||
        fnName === 'useI18nParagraph' ||
        fnName === 'p'
      const isBatchIdCall = fnName === 'preloadPromptParagraphs'

      if (isSingleIdCall || isBatchIdCall) {
        const arg0 = node.arguments[0]
        const idLiterals = []
        if (isSingleIdCall && ts.isStringLiteral(arg0)) {
          idLiterals.push(arg0)
        } else if (isBatchIdCall && ts.isArrayLiteralExpression(arg0)) {
          for (const el of arg0.elements) {
            if (ts.isStringLiteral(el)) idLiterals.push(el)
          }
        }

        const normalizedRel = relFile.replace(/\\/g, '/')
        const isRendererDomainFile =
          /(?:^|\/)src\/renderer\//.test(normalizedRel) ||
          /from\s+['"][^'"]*paragraph-loader\.browser['"]/.test(rawContent)
        const isDesktopMainDomainFile =
          /(?:^|\/)(?:src\/electron|pro\/packages\/core-engine)\//.test(normalizedRel)

        for (const lit of idLiterals) {
          if (!/^[a-z0-9-]+$/.test(lit.text)) continue
          const lineNum = getLineNum(lit)
          if (!validParagraphIds.has(lit.text)) {
            if (!isLineExempt(lineNum)) {
              addFinding(
                'MISSING_PARAGRAPH_ID',
                lineNum,
                `${fnName}('${lit.text}')`,
                `段落 ID "${lit.text}" 在 @firefly/i18n-content/languages/paragraphs/zh-CN/index.ts 中不存在，请先在 i18n-content 中新增并编译`
              )
            }
          } else if (
            rendererParagraphIds &&
            isRendererDomainFile &&
            fnName !== 'p' &&
            !rendererParagraphIds.has(lit.text)
          ) {
            if (!isLineExempt(lineNum)) {
              addFinding(
                'PARAGRAPH_DOMAIN_MISMATCH',
                lineNum,
                `${fnName}('${lit.text}')`,
                `渲染进程/浏览器复用模块引用的段落 ID "${lit.text}" 未登记在 desktop-renderer.index.ts 中，请将其加入 apps/desktop/pro/packages/i18n-content/scripts/postcompile.js 的 DESKTOP_RENDERER_PARAGRAPH_IDS 并重新编译`
              )
            }
          } else if (isDesktopMainDomainFile && lit.text.startsWith('mh-')) {
            if (!isLineExempt(lineNum)) {
              addFinding(
                'PARAGRAPH_DOMAIN_MISMATCH',
                lineNum,
                `${fnName}('${lit.text}')`,
                `桌面端主进程/引擎禁止引用官网专属段落 "${lit.text}"（mh-* 已从 desktop-main.index.ts 裁剪）`
              )
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return findings
}

// ============================================================================
// 规则 4：Rust (.rs) UI 契约硬编码中文扫描器（词法状态机）
// ============================================================================

// Rust 日志/调试/测试/断言宏与函数（自动豁免）
const RUST_NON_UI_CALL_REGEX = new RegExp(
  [
    '(?:tracing::|log::)?\\b(?:info|warn|error|debug|trace)!\\s*[\\(\\[\\{]',
    '\\b(?:println|eprintln|print|eprint|dbg)!\\s*[\\(\\[\\{]',
    '\\b(?:assert|assert_eq|assert_ne|debug_assert|debug_assert_eq|debug_assert_ne)!\\s*[\\(\\[\\{]',
    '\\b(?:panic|unreachable|unimplemented|todo)!\\s*[\\(\\[\\{]',
    '\\b(?:append_log|append_marker|append_engine_log)\\s*\\(',
    '\\.(?:contains|starts_with|ends_with|expect)\\s*\\('
  ].join('|')
)

/**
 * 判断某个字符串字面量在 Rust 源码中的前向调用上下文是否属于日志/断言/内部比对
 * 向前回溯最多 400 字符，找到包围该字符串的未闭合左括号/宏调用头
 */
function isRustIgnoredContext(src, literalStartIdx) {
  const lookbackStart = Math.max(0, literalStartIdx - 400)
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0

  for (let i = literalStartIdx - 1; i >= lookbackStart; i--) {
    const ch = src[i]
    if (ch === ')') parenDepth++
    else if (ch === '(') {
      if (parenDepth === 0) {
        // 找到包围当前字符串的未闭合 '('，检查其前面的调用名/宏名
        const prefix = src.slice(Math.max(0, i - 64), i + 1)
        if (RUST_NON_UI_CALL_REGEX.test(prefix)) return true
      } else {
        parenDepth--
      }
    } else if (ch === ']') bracketDepth++
    else if (ch === '[') {
      if (bracketDepth === 0) {
        const prefix = src.slice(Math.max(0, i - 64), i + 1)
        if (RUST_NON_UI_CALL_REGEX.test(prefix)) return true
      } else {
        bracketDepth--
      }
    } else if (ch === '}') braceDepth++
    else if (ch === '{') {
      if (braceDepth === 0) {
        const prefix = src.slice(Math.max(0, i - 64), i + 1)
        if (RUST_NON_UI_CALL_REGEX.test(prefix)) return true
        // 普通代码块边界，不再越过函数/块外查找
        break
      } else {
        braceDepth--
      }
    } else if (ch === ';' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      break
    }
  }
  return false
}

/**
 * 词法扫描单个 Rust 文件：
 * - 正确跳过 // 单行注释与可嵌套的块注释
 * - 正确解析 "..." 与 r#"..."# 原始字符串字面量
 * - 精准跳过 #[cfg(test)] 修饰的测试模块/测试函数（按大括号深度）
 */
function inspectRustFile(filePath) {
  const src = fs.readFileSync(filePath, 'utf8')
  const rawLines = src.split(/\r?\n/)
  const relFile = path.relative(ROOT_DIR, filePath)
  const findings = []
  const seenKey = new Set()

  let i = 0
  const len = src.length
  let line = 1
  let blockCommentDepth = 0

  // #[cfg(test)] 块跳过状态
  let pendingCfgTest = false
  let inCfgTestBlock = false
  let cfgTestBraceDepth = 0

  while (i < len) {
    const ch = src[i]
    const next = i + 1 < len ? src[i + 1] : ''

    // 换行计数
    if (ch === '\n') {
      line++
      i++
      continue
    }

    // 块注释（Rust 支持嵌套 /* /* */ */）
    if (blockCommentDepth > 0) {
      if (ch === '/' && next === '*') {
        blockCommentDepth++
        i += 2
      } else if (ch === '*' && next === '/') {
        blockCommentDepth--
        i += 2
      } else {
        i++
      }
      continue
    }

    // 单行注释
    if (ch === '/' && next === '/') {
      while (i < len && src[i] !== '\n') i++
      continue
    }

    // 进入块注释
    if (ch === '/' && next === '*') {
      blockCommentDepth = 1
      i += 2
      continue
    }

    // 识别 #[cfg(test)] 属性标记
    if (!inCfgTestBlock && ch === '#' && next === '[') {
      const slice = src.slice(i, i + 32)
      if (/^#\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(slice)) {
        pendingCfgTest = true
      }
    }

    // 追踪 #[cfg(test)] 对应的代码块起止
    if (pendingCfgTest) {
      if (ch === '{') {
        inCfgTestBlock = true
        pendingCfgTest = false
        cfgTestBraceDepth = 1
        i++
        continue
      } else if (ch === ';') {
        // 例如 #[cfg(test)] mod tests;
        pendingCfgTest = false
        i++
        continue
      }
    } else if (inCfgTestBlock) {
      if (ch === '{') {
        cfgTestBraceDepth++
        i++
        continue
      } else if (ch === '}') {
        cfgTestBraceDepth--
        if (cfgTestBraceDepth <= 0) {
          inCfgTestBlock = false
        }
        i++
        continue
      }
    }

    // 检测原始字符串 r"..." / r#"..."# / br#"..."#
    if (
      (ch === 'r' || (ch === 'b' && next === 'r')) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]))
    ) {
      let j = ch === 'b' ? i + 2 : i + 1
      let hashes = 0
      while (j < len && src[j] === '#') {
        hashes++
        j++
      }
      if (j < len && src[j] === '"') {
        const startIdx = i
        const startLine = line
        j++ // skip opening "
        const contentStart = j
        const closing = '"' + '#'.repeat(hashes)
        while (j < len) {
          if (src[j] === '\n') line++
          if (src.startsWith(closing, j)) {
            const litText = src.slice(contentStart, j)
            j += closing.length
            if (!inCfgTestBlock && CHINESE_REGEX.test(litText)) {
              const rawLine = rawLines[startLine - 1] || ''
              if (!LINE_DISABLE_REGEX.test(rawLine) && !isRustIgnoredContext(src, startIdx)) {
                const suspect = `"${litText.replace(/\s+/g, ' ').slice(0, 120)}"`
                const key = `RUST_UI_CHINESE:${startLine}:${suspect}`
                if (!seenKey.has(key)) {
                  seenKey.add(key)
                  findings.push({
                    file: relFile,
                    rule: 'RUST_UI_CHINESE',
                    lineNum: startLine,
                    code: rawLine.trim(),
                    suspect,
                    reason:
                      "Rust 后端面向 UI 的契约字段/错误消息禁止硬编码中文，请改用受控码（如 [I18N:CODE] 或枚举码）并在前端通过静态 t('...') 翻译；确属内部日志请改用 info!/warn!/error! 或标注 // i18n-disable-line",
                    isTemplateBlock: false
                  })
                }
              }
            }
            break
          }
          j++
        }
        i = j
        continue
      }
    }

    // 检测普通字符串字面量 "..."
    if (ch === '"') {
      const startIdx = i
      const startLine = line
      i++ // skip opening "
      const contentStart = i
      while (i < len) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') line++
          i += 2
          continue
        }
        if (src[i] === '\n') {
          line++
          i++
          continue
        }
        if (src[i] === '"') {
          const litText = src.slice(contentStart, i)
          i++ // skip closing "
          if (!inCfgTestBlock && CHINESE_REGEX.test(litText)) {
            const rawLine = rawLines[startLine - 1] || ''
            if (!LINE_DISABLE_REGEX.test(rawLine) && !isRustIgnoredContext(src, startIdx)) {
              const suspect = `"${litText.replace(/\s+/g, ' ').slice(0, 120)}"`
              const key = `RUST_UI_CHINESE:${startLine}:${suspect}`
              if (!seenKey.has(key)) {
                seenKey.add(key)
                findings.push({
                  file: relFile,
                  rule: 'RUST_UI_CHINESE',
                  lineNum: startLine,
                  code: rawLine.trim(),
                  suspect,
                  reason:
                    "Rust 后端面向 UI 的契约字段/错误消息禁止硬编码中文，请改用受控码（如 [I18N:CODE] 或枚举码）并在前端通过静态 t('...') 翻译；确属内部日志请改用 info!/warn!/error! 或标注 // i18n-disable-line",
                  isTemplateBlock: false
                })
              }
            }
          }
          break
        }
        i++
      }
      continue
    }

    i++
  }

  return findings
}

function runAudit() {
  const { tsDirs, rustTargets, paragraphTargets } = resolveScanTargets()
  const validParagraphIds = loadValidParagraphIds()
  const rendererParagraphIds = loadDesktopRendererParagraphIds()

  console.log(
    `🔍 开始国际化门禁扫描（TypeScript AST ${ts.version} + 长段文本/i18n-content 审计 + Rust UI 契约扫描）...\n`
  )

  let totalTsFiles = 0
  let totalParagraphFiles = 0
  let totalRustFiles = 0
  const findings = []

  for (const scanRelDir of tsDirs) {
    const fullDir = path.join(ROOT_DIR, scanRelDir)
    const files = getAllFiles(fullDir, /\.(ts|tsx|js|jsx)$/)
    totalTsFiles += files.length
    for (const file of files) {
      findings.push(...inspectTsFile(file))
    }
  }

  // 规则 5–8：全量长段文本与 AI 提示词审计（含后端提示词、弹窗排障与官网）
  const paragraphFileSet = new Set()
  for (const relDir of paragraphTargets) {
    const fullDir = path.join(ROOT_DIR, relDir)
    const files = getAllFiles(fullDir, /\.(ts|tsx|js|jsx)$/)
    for (const file of files) {
      paragraphFileSet.add(file)
    }
  }
  totalParagraphFiles = paragraphFileSet.size
  for (const file of paragraphFileSet) {
    findings.push(...inspectParagraphFile(file, validParagraphIds, rendererParagraphIds))
  }

  const rustFileSet = new Set()
  for (const rustRelTarget of rustTargets) {
    const fullTarget = path.join(ROOT_DIR, rustRelTarget)
    const files = getAllFiles(fullTarget, /\.rs$/)
    for (const file of files) {
      rustFileSet.add(file)
    }
  }
  totalRustFiles = rustFileSet.size
  for (const rustFile of rustFileSet) {
    findings.push(...inspectRustFile(rustFile))
  }

  console.log(
    `📊 扫描完成: 共扫描 ${totalTsFiles} 个前端 TS/TSX 文件 + ${totalParagraphFiles} 个长段文本/提示词 TS/TSX 文件` +
      (totalRustFiles > 0 ? ` + ${totalRustFiles} 个 Rust (.rs) UI 契约文件` : '')
  )
  console.log(`--------------------------------------------------`)

  if (findings.length === 0) {
    console.log(
      '✅ 完美！未检测到任何国际化违规（0 裸中文 / 0 非法动态 t() / 0 非中文源串 t() / 0 顶层静态 t() / 0 硬编码双语分支 / 0 长段文本未走 i18n-content / 0 Rust UI 硬编码中文）。'
    )
    return
  }

  const countByRule = {
    MISSING_T: 0,
    DYNAMIC_T_ARG: 0,
    NON_CHINESE_T_ARG: 0,
    STATIC_TOP_LEVEL_T: 0,
    HARDCODED_LOCALE_BRANCH: 0,
    RUST_UI_CHINESE: 0,
    LONG_PARAGRAPH_IN_T: 0,
    CONCAT_PARAGRAPH: 0,
    HARDCODED_PROMPT_OR_PARAGRAPH: 0,
    MISSING_PARAGRAPH_ID: 0,
    PARAGRAPH_DOMAIN_MISMATCH: 0
  }
  const groupedByFile = {}
  for (const f of findings) {
    countByRule[f.rule] = (countByRule[f.rule] || 0) + 1
    if (!groupedByFile[f.file]) groupedByFile[f.file] = []
    groupedByFile[f.file].push(f)
  }

  console.log(
    `⚠️  发现 ${findings.length} 处国际化违规（裸中文: ${countByRule.MISSING_T} | 非法动态 t(): ${countByRule.DYNAMIC_T_ARG} | 非中文源串 t(): ${countByRule.NON_CHINESE_T_ARG} | 顶层静态 t(): ${countByRule.STATIC_TOP_LEVEL_T} | 硬编码双语分支: ${countByRule.HARDCODED_LOCALE_BRANCH} | 长段塞入 t(): ${countByRule.LONG_PARAGRAPH_IN_T} | 拼接长段: ${countByRule.CONCAT_PARAGRAPH} | 硬编码提示词/长段: ${countByRule.HARDCODED_PROMPT_OR_PARAGRAPH} | 无效段落 ID: ${countByRule.MISSING_PARAGRAPH_ID} | 段落域越界: ${countByRule.PARAGRAPH_DOMAIN_MISMATCH} | Rust UI 硬编码中文: ${countByRule.RUST_UI_CHINESE}）：\n`
  )

  for (const [file, items] of Object.entries(groupedByFile)) {
    console.log(`📁 [${file}] (${items.length} 处)`)
    for (const item of items) {
      console.log(`  L${item.lineNum} [${item.rule}]: ${item.code}`)
      console.log(`     👉 嫌疑片段: ${item.suspect}`)
      console.log(`     ❗ 原因: ${item.reason}`)
      if (item.rule === 'MISSING_T' && item.isTemplateBlock) {
        console.log(
          '     💡 [建议]: 此文案疑似大段结构化内容，建议直接抽取至 apps/desktop/pro/packages/i18n-content 中管理'
        )
      }
    }
    console.log('')
  }
  process.exitCode = 1
}

runAudit()
