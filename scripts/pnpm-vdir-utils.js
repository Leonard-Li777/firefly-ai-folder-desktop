/**
 * pnpm 虚拟仓目录名确定性解码工具（零顶层副作用，供 forge.config.ts 与单元测试共用）
 *
 * 将 node_modules/.pnpm/<vdir> 中的 <vdir> 解析为标准 npm 包名：
 * - 跳过公共提升区 'node_modules' 与不含版本分隔符 '@' 的非包条目（如 lock.yaml）
 * - scoped 包（如 '@electron+rebuild@4.0.2_...'）仅对首个 '+' 执行单次替换为 '/'，
 *   并校验结果严格包含且仅包含一个 '/'，避免污染版本/peer 后缀中的 '+'
 */

/**
 * @param {string} vdir
 * @returns {string | null}
 */
function decodePnpmVdirPkg(vdir) {
  if (!vdir || typeof vdir !== 'string' || vdir === 'node_modules') {
    return null
  }
  const atIdx = vdir.indexOf('@', vdir.startsWith('@') ? 1 : 0)
  if (atIdx <= 0) {
    return null
  }
  const raw = vdir.slice(0, atIdx)
  if (raw.startsWith('@')) {
    const decoded = raw.replace('+', '/')
    const parts = decoded.split('/')
    if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0] === '@') {
      return null
    }
    return decoded
  }
  return raw
}

/**
 * 判定 node_modules/.pnpm/<vdir>/... 是否应因归属被忽略前端/工具包而整目录剔除。
 * 兼顾 pnpm-lock.yaml 存在（查双向 BFS 扩展集）与缺失（回退基础模式且受 keepPackages 保护）两种形态。
 *
 * @param {string} relativePath 归一化为 '/' 分隔的相对路径
 * @param {{
 *   expandedIgnoreSet: Set<string>,
 *   keepPackagesSet: Set<string>,
 *   baseIgnorePatterns: string[],
 *   matchesIgnorePattern: (pkgName: string, patterns: string[]) => boolean
 * }} ctx
 * @returns {boolean}
 */
function shouldIgnorePnpmVdirPath(relativePath, ctx) {
  const match = /^node_modules\/\.pnpm\/([^/]+)(?:\/|$)/.exec(relativePath)
  if (!match) return false
  const pkg = decodePnpmVdirPkg(match[1])
  if (!pkg) return false
  if (ctx.expandedIgnoreSet && ctx.expandedIgnoreSet.size > 0) {
    return ctx.expandedIgnoreSet.has(pkg)
  }
  if (ctx.keepPackagesSet && ctx.keepPackagesSet.has(pkg)) {
    return false
  }
  return ctx.matchesIgnorePattern(pkg, ctx.baseIgnorePatterns || [])
}

module.exports = {
  decodePnpmVdirPkg,
  shouldIgnorePnpmVdirPath
}
