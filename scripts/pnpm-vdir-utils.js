/**
 * pnpm 虚拟仓目录名确定性解码与 ASAR node_modules 白名单闭包过滤工具
 * （零顶层副作用，供 forge.config.ts 与单元测试共用）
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

/**
 * 基于正向依赖图计算 KEEP_PACKAGES_SET 的完整传递依赖白名单闭包。
 *
 * @param {Map<string, Set<string>>} depsMap
 * @param {Iterable<string>} keepPackages
 * @returns {Set<string>}
 */
function computeKeepClosureSet(depsMap, keepPackages) {
  const closure = new Set()
  if (!depsMap || depsMap.size === 0) {
    return closure
  }
  const queue = []
  for (const pkg of keepPackages || []) {
    if (pkg && !closure.has(pkg)) {
      closure.add(pkg)
      queue.push(pkg)
    }
  }
  while (queue.length > 0) {
    const current = queue.shift()
    const deps = depsMap.get(current)
    if (!deps) continue
    for (const dep of deps) {
      if (!closure.has(dep)) {
        closure.add(dep)
        queue.push(dep)
      }
    }
  }
  return closure
}

/**
 * 从白名单闭包中提取所有被允许的 scoped 目录前缀（如 '@img'、'@supabase'），
 * 以便 electron-packager 自顶向下遍历目录时放行必要的 @scope 容器目录、立即剪枝无关 @scope。
 *
 * @param {Iterable<string>} keepClosureSet
 * @returns {Set<string>}
 */
function extractAllowedScopes(keepClosureSet) {
  const scopes = new Set()
  for (const pkg of keepClosureSet || []) {
    if (typeof pkg === 'string' && pkg.startsWith('@')) {
      const slashIdx = pkg.indexOf('/')
      if (slashIdx > 1) {
        scopes.add(pkg.slice(0, slashIdx))
      }
    }
  }
  return scopes
}

/**
 * 白名单模式过滤 node_modules 路径（#127）：
 * 仅放行 keepClosureSet 中的包及其传递依赖、以及通向这些包的必要中间容器目录
 * （`node_modules`、`node_modules/.pnpm`、`node_modules/.pnpm/node_modules`、
 * 允许的 `@scope` 目录、`.pnpm/<allowed-vdir>/node_modules`）。
 *
 * 若 keepClosureSet 为空（如无 pnpm-lock.yaml 的独立仓降级场景），返回 `null`
 * 交由调用方回退到旧黑名单策略，避免误删全部依赖。
 *
 * @param {string} relativePath 归一化为 '/' 分隔的相对路径
 * @param {{
 *   keepClosureSet: Set<string>,
 *   allowedScopes?: Set<string>
 * }} ctx
 * @returns {boolean | null} true=忽略, false=白名单放行, null=白名单未激活需回退
 */
function shouldIgnoreNodeModulesByWhitelist(relativePath, ctx) {
  const keepClosureSet = ctx && ctx.keepClosureSet
  if (!keepClosureSet || keepClosureSet.size === 0) {
    return null
  }
  const allowedScopes = ctx.allowedScopes || extractAllowedScopes(keepClosureSet)

  if (relativePath === 'node_modules') return false
  if (!relativePath.startsWith('node_modules/')) return false

  // 1. 检查路径中每一层 `node_modules/<seg>`
  //    兼容顶层、嵌套 node_modules 以及 `.pnpm/<vdir>/node_modules/<pkg>`
  const segments = relativePath.split('/')
  let i = 0
  while (i < segments.length) {
    if (segments[i] !== 'node_modules') {
      i += 1
      continue
    }
    const next = segments[i + 1]
    if (!next) {
      // 路径恰好以 node_modules 结尾（如 .pnpm/<allowed-vdir>/node_modules），放行以继续遍历
      return false
    }

    // 1a. pnpm 虚拟仓根入口：仅允许在顶层 node_modules/.pnpm 出现
    if (next === '.pnpm') {
      const vdir = segments[i + 2]
      if (!vdir) {
        // `node_modules/.pnpm` 容器目录本身，放行遍历
        return false
      }
      if (vdir === 'node_modules') {
        // `node_modules/.pnpm/node_modules/...`：公共提升区，交由下一轮 `segments[i] === 'node_modules'` 校验
        i += 2
        continue
      }
      const decodedPkg = decodePnpmVdirPkg(vdir)
      if (!decodedPkg || !keepClosureSet.has(decodedPkg)) {
        return true
      }
      // vdir 本身在白名单闭包中，继续向后检查其内部是否还包含嵌套 node_modules
      i += 3
      continue
    }

    // 1b. scoped 包或裸 @scope 容器目录
    if (next.startsWith('@')) {
      const pkgNamePart = segments[i + 2]
      if (!pkgNamePart) {
        // 路径停在 `@scope` 目录本身（如 `node_modules/@img`）：仅当白名单存在该 scope 下的包时放行
        return !allowedScopes.has(next)
      }
      const fullPkg = `${next}/${pkgNamePart}`
      if (!keepClosureSet.has(fullPkg)) {
        return true
      }
      i += 3
      continue
    }

    // 1c. 普通非 scoped 包
    if (!keepClosureSet.has(next)) {
      return true
    }
    i += 2
  }

  return false
}

module.exports = {
  decodePnpmVdirPkg,
  shouldIgnorePnpmVdirPath,
  computeKeepClosureSet,
  extractAllowedScopes,
  shouldIgnoreNodeModulesByWhitelist
}
