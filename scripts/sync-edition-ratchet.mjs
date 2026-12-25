#!/usr/bin/env node
/**
 * 同步双版本 AST 棘轮三分区基线 JSON（仅用于合法扣减/初始化指定分区，禁止用其掩盖新增违规）。
 * 用法：node scripts/sync-edition-ratchet.mjs [--zone=packages|main|renderer]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DESKTOP_ROOT = path.resolve(__dirname, '..')
const BASELINE_DIR = path.join(DESKTOP_ROOT, 'pro/tests/unit/edition-ratchet')
const require = createRequire(import.meta.url)
const ts = require('typescript')

const RAW_EDITION_IDENTIFIERS = new Set([
  'isSearchFreeEdition',
  'getFireflyEdition',
  'FIREFLY_EDITION',
  '__FIREFLY_EDITION__',
  '__IS_SEARCH_FREE__',
  'isSearchFreeEditionRuntime'
])

const PERMANENT_ALLOWLIST = new Set([
  'src/shared/edition/edition-manifest.ts',
  'src/shared/edition/edition-resolver.ts',
  'src/shared/edition/edition-policy.ts',
  'src/shared/edition/index.ts',
  'src/shared/edition.ts',
  'src/shared/edition-capabilities.ts',
  'src/shared/full-edition-url.ts',
  'src/electron/main/edition-bootstrap.ts',
  'src/electron/main/runtime-composition.ts',
  'src/electron/preload/shared-context.ts',
  'pro/scripts/patch-product-name.js',
  'pro/scripts/setup-extra-resources.js',
  'pro/scripts/verify-bundle-integrity.js',
  'src/test-setup.ts'
])

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'out_build',
  'out_build_dev',
  'coverage',
  '__tests__',
  '__mocks__',
  'tests'
])

const toPosix = p => p.replace(/\\/g, '/')
const zoneOf = rel =>
  rel.startsWith('pro/packages/')
    ? 'packages'
    : rel.startsWith('src/renderer/')
      ? 'renderer'
      : 'main'

const isScannable = rel =>
  /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(rel) &&
  !/\.(test|spec|d)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(rel) &&
  !rel.endsWith('vitest.setup.ts') &&
  !rel.endsWith('vitest.config.ts') &&
  !rel.endsWith('vitest.config.mts')

function collect(dir, out) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) collect(full, out)
    else if (entry.isFile()) {
      const rel = toPosix(path.relative(DESKTOP_ROOT, full))
      if (isScannable(rel)) out.push(rel)
    }
  }
}

function scan(rel, txt) {
  const counts = {}
  const bump = rule => {
    counts[rule] = (counts[rule] || 0) + 1
  }
  const kind = rel.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : rel.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : /\.(js|mjs|cjs)$/.test(rel)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS
  const sf = ts.createSourceFile(rel, txt, ts.ScriptTarget.Latest, true, kind)

  function visit(node) {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name &&
      node.name.text === 'isSearchFreeEditionRuntime'
    ) {
      bump('DUPLICATE_RUNTIME_HELPER')
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'isSearchFreeEditionRuntime'
    ) {
      bump('DUPLICATE_RUNTIME_HELPER')
    }
    if (ts.isIdentifier(node) && RAW_EDITION_IDENTIFIERS.has(node.text)) {
      const parent = node.parent
      const isTypeOnly =
        ts.isTypeReferenceNode(parent) ||
        ts.isTypeAliasDeclaration(parent) ||
        ts.isInterfaceDeclaration(parent) ||
        (ts.isImportSpecifier(parent) && parent.isTypeOnly) ||
        (ts.isImportClause(parent) && parent.isTypeOnly)
      const isDupDecl =
        node.text === 'isSearchFreeEditionRuntime' &&
        ((ts.isFunctionDeclaration(parent) && parent.name === node) ||
          (ts.isVariableDeclaration(parent) && parent.name === node))
      if (!isTypeOnly && !isDupDecl) {
        bump('RAW_EDITION_READ')
      }
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteral(node.argumentExpression) &&
      RAW_EDITION_IDENTIFIERS.has(node.argumentExpression.text)
    ) {
      bump('RAW_EDITION_READ')
    }
    if (
      ts.isBinaryExpression(node) &&
      [
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken
      ].includes(node.operatorToken.kind)
    ) {
      const isProp = e => ts.isPropertyAccessExpression(e) && e.name.text === 'edition'
      const isLit = e => ts.isStringLiteral(e) && (e.text === 'search_free' || e.text === 'full')
      if ((isProp(node.left) && isLit(node.right)) || (isLit(node.left) && isProp(node.right))) {
        bump('POLICY_EDITION_BRANCH')
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          decl.initializer &&
          ts.isCallExpression(decl.initializer) &&
          ts.isIdentifier(decl.initializer.expression) &&
          decl.initializer.expression.text === 'getEditionPolicy'
        ) {
          bump('TOP_LEVEL_POLICY_CACHE')
        }
      }
    }
  }
  return counts
}

const zoneArg = process.argv.find(a => a.startsWith('--zone='))?.split('=')[1]
const targetZones = zoneArg ? [zoneArg] : ['packages', 'main', 'renderer']

const files = []
for (const d of ['src', 'pro/src', 'pro/packages', 'pro/scripts']) {
  collect(path.join(DESKTOP_ROOT, d), files)
}

const zones = { packages: {}, main: {}, renderer: {} }
for (const rel of files.sort()) {
  if (PERMANENT_ALLOWLIST.has(rel)) continue
  const v = scan(rel, fs.readFileSync(path.join(DESKTOP_ROOT, rel), 'utf8'))
  if (Object.keys(v).length > 0) {
    zones[zoneOf(rel)][rel] = v
  }
}

fs.mkdirSync(BASELINE_DIR, { recursive: true })
for (const zone of targetZones) {
  const outPath = path.join(BASELINE_DIR, `${zone}.baseline.json`)
  fs.writeFileSync(outPath, JSON.stringify(zones[zone], null, 2) + '\n', 'utf8')
  const totalCount = Object.values(zones[zone]).reduce(
    (sum, rules) => sum + Object.values(rules).reduce((s, n) => s + n, 0),
    0
  )
  console.log(
    `[ratchet] ${zone}: ${Object.keys(zones[zone]).length} files, ${totalCount} hits -> ${outPath}`
  )
}
