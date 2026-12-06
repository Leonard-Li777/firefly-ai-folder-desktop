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
  'apps/desktop/src/electron/main/window.ts',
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
      'src/electron/main/window.ts'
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

  return { tsDirs, rustTargets }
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

// 单行豁免注解与特定非 UI 常量模式
const LINE_DISABLE_REGEX = /(?:\/\/|\/\*)\s*i18n-(?:disable-line|ignore)\b/i
const LINE_DYNAMIC_OK_REGEX = /(?:\/\/|\/\*)\s*i18n-(?:dynamic-ok|disable-line|ignore)\b/i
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

  function hasLineDisable(lineNum, allowDynamicOk = false) {
    const rawLine = rawLines[lineNum - 1] || ''
    if (allowDynamicOk && LINE_DYNAMIC_OK_REGEX.test(rawLine)) return true
    if (LINE_DISABLE_REGEX.test(rawLine)) return true
    if (NON_UI_LINE_PATTERNS.some(p => p.test(rawLine))) return true
    return false
  }

  function visit(node, fnDepth) {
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
      } else if (!hasLineDisable(lineNum, false)) {
        // 规则 5：严禁把多行长文本或超长段落直接塞入普通 t()，必须迁入 @firefly/i18n-content
        const literalText = arg0.text || ''
        if ((literalText.includes('\n') && literalText.length >= 40) || literalText.length >= 120) {
          addFinding(
            'LONG_PARAGRAPH_IN_T',
            lineNum,
            callSnippet,
            '大段多行或超长文本（>=120字或含多行）禁止直接传入 t()，请抽取至 apps/desktop/pro/packages/i18n-content 管理',
            true
          )
        }
      }
    }

    // 规则 6：禁止拆句调用多个 t() 后用 join('\n') 硬拼长段文本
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
      if (elems.length >= 4) {
        const arrText = node.expression.expression.getText(sf)
        const tMatches = arrText.match(/\bt\s*\(/g)
        if (tMatches && tMatches.length >= 3) {
          const lineNum = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
          if (!hasLineDisable(lineNum, false)) {
            addFinding(
              'CONCAT_T_PARAGRAPH',
              lineNum,
              arrText.replace(/\s+/g, ' ').slice(0, 120),
              '禁止拆句调用多个 t() 后使用 join("\\n") 拼接长段文本，请整体迁入 apps/desktop/pro/packages/i18n-content 管理',
              true
            )
          }
        }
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
  const { tsDirs, rustTargets } = resolveScanTargets()

  console.log(
    `🔍 开始国际化门禁扫描（TypeScript AST ${ts.version} + Rust UI 契约扫描：裸中文 / t() 静态字面量 / 顶层静态 t() / Rust 硬编码中文）...\n`
  )

  let totalTsFiles = 0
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
    `📊 扫描完成: 共扫描 ${totalTsFiles} 个前端 TS/TSX 文件` +
      (totalRustFiles > 0 ? ` + ${totalRustFiles} 个 Rust (.rs) UI 契约文件` : '')
  )
  console.log(`--------------------------------------------------`)

  if (findings.length === 0) {
    console.log(
      '✅ 完美！未检测到任何国际化违规（0 裸中文 / 0 非法动态 t() / 0 顶层静态 t() / 0 Rust UI 硬编码中文）。'
    )
    return
  }

  const countByRule = {
    MISSING_T: 0,
    DYNAMIC_T_ARG: 0,
    STATIC_TOP_LEVEL_T: 0,
    RUST_UI_CHINESE: 0,
    LONG_PARAGRAPH_IN_T: 0,
    CONCAT_T_PARAGRAPH: 0
  }
  const groupedByFile = {}
  for (const f of findings) {
    countByRule[f.rule] = (countByRule[f.rule] || 0) + 1
    if (!groupedByFile[f.file]) groupedByFile[f.file] = []
    groupedByFile[f.file].push(f)
  }

  console.log(
    `⚠️  发现 ${findings.length} 处国际化违规（裸中文: ${countByRule.MISSING_T} | 非法动态 t(): ${countByRule.DYNAMIC_T_ARG} | 顶层静态 t(): ${countByRule.STATIC_TOP_LEVEL_T} | Rust UI 硬编码中文: ${countByRule.RUST_UI_CHINESE} | 长段落塞入 t(): ${countByRule.LONG_PARAGRAPH_IN_T} | 拆句 t() 拼接长段: ${countByRule.CONCAT_T_PARAGRAPH}）：\n`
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
