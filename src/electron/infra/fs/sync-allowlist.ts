/**
 * 同步 I/O 白名单登记表（infra/fs）
 *
 * 用途：ratchet 门禁（`apps/desktop/scripts/check-sync-io-ratchet.mjs`，见 ticket 05）判定
 * 「新文件/新增调用点的同步 I/O 是否被豁免」时，唯一采信的事实源。没有登记的同步 I/O 一律视为违规。
 *
 * 铁律（AGENTS.md §2 / spec INV-6）：
 * - 只允许登记「窗口创建前必须完成」或「进程正在消失、异步来不及」两类保留；
 * - 每条必须写明 `ticket`（关联工单号）、`reason`（为什么非同步不可）与 `removalCondition`（什么条件下必须移除），
 *   空字段即视为违规——没有工单追溯与移除条件的豁免会永久化；
 * - 废止大入口 `<module-scope>` 整文件顶层豁免：必须按精确具名同步函数 `file + function` 登记；
 * - **键归一化只用于登记表匹配**：这里的 `file` 是登记键，不是文件系统路径。
 *   严禁把归一化结果用于 `fs` 调用、`isPathEqual` / `isSubPath` 或 SQL `WHERE path`
 *   （AGENTS.md §2 路径红线：比较层不得做分隔符转换）。
 */

export interface SyncAllowlistEntry {
  /** 仓库根相对路径，使用正斜杠，例如 `apps/desktop/src/electron/main/index.ts` */
  file: string
  /** 精确具名函数名（禁止使用宽泛 `<module-scope>` 整文件顶层豁免） */
  function: string
  /** 关联工单编号（如 `'J-05 / IO-23'`、`'IO-11 / P1-5'`），用于审计追溯 */
  ticket: string
  /** 为什么必须保留同步（一句话说清约束来源） */
  reason: string
  /** 什么条件下必须移除该豁免，并指向后续工单/ADR */
  removalCondition: string
}

/**
 * 已决断的保留项。
 *
 * 追加规则：先在本工单对应的 spec 条目里写清理由，再在此按 `file + function + ticket + reason + removalCondition` 登记，最后由 ticket 05 的 ratchet 采信。
 */
export const SYNCHRONOUS_ALLOWLIST: readonly SyncAllowlistEntry[] = [
  {
    file: 'apps/desktop/src/electron/main/index.ts',
    function: 'migrateLegacyUserDataSync',
    ticket: 'J-05 / IO-23',
    reason:
      '旧目录迁移（yonuc-ai-folder → 新版 userData）在模块求值期执行，必须早于 app.ready 与 ConfigOrchestrator 读取；放到 worker 会让配置拷贝晚于配置读取（INV-6 / J-05 / IO-23，对应总路线图 §7.3 首启迁移 >200ms 同步阻塞豁免口径）',
    removalCondition:
      '仅当引入「迁移前置就绪屏障」并整体重排 ConfigOrchestrator 读取时序时移除，届时须新增 ADR 并改写初始化铁律'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/engine-bridge/engine-bridge-service/engine-bridge-service.ts',
    function: 'killOwnProcess',
    ticket: 'IO-11 / P1-5',
    reason:
      '热部署路径依赖「返回即旧进程树已终止」后再用同端口拉起；且引擎自启/热部署用例按源码文本断言该方法签名（P1-5 / R3 决断，本期保持同步）',
    removalCondition:
      '待 M0 插桩排行证明该点为实际瓶颈后单独立项改造，届时同步改写 engine-service-autostart-wiring / engine-deploy-restart-avoidance 两处断言'
  },
  {
    file: 'apps/desktop/src/electron/main/index.ts',
    function: 'flushLogsBeforeExit',
    ticket: 'IO-07 / P0-12',
    reason:
      '主进程单实例拒绝、初始化失败、退出超时、before-quit 与终止信号这 6 处 app.exit/process.exit 前同步刷出最后日志，进程即将销毁异步队列来不及落盘（INV-6 / IO-07）',
    removalCondition: '仅当改为独立守护进程接管日志落盘且不再依赖主进程同步尾刷时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/logging-service.ts',
    function: 'handleProcessExitFlush',
    ticket: 'IO-07 / P0-12',
    reason:
      'process.on("exit") 触发时 Node 事件循环已不再驱动异步 I/O，仅允许通过同步尾刷保存未确认日志批次与缓冲（INV-6 / IO-07）',
    removalCondition: '仅当日志写入迁出主进程到独立常驻守护进程后移除'
  },
  {
    file: 'apps/desktop/src/electron/main/perf-flags.ts',
    function: 'readPerfFlagsSnapshotSync',
    ticket: 'TM-W2 / B8',
    reason:
      '窗口 additionalArguments 在 bootstrap 期配置库尚不可读时必须同步拿到 perf-flags 快照（<userData>/perf-flags.json 容错读，预算 <10ms；INV-6 / [V-01]，启动性能计划 §10.3）',
    removalCondition:
      'W3 启动分层落地、窗口创建整体后移至配置就绪屏障之后（additionalArguments 改由 ConfigOrchestrator 异步快照供给）时移除'
  },
  {
    file: 'apps/desktop/src/electron/main/perf-flags.ts',
    function: 'getPerfFlagsSnapshot',
    ticket: 'TM-W2 / B8',
    reason:
      '缓存包装仅首次调用透传 readPerfFlagsSnapshotSync 的启动前同步读（4 处窗口创建共用同一快照），无独立新增同步 I/O（INV-6 / [V-01]）',
    removalCondition:
      '随 readPerfFlagsSnapshotSync 豁免一并移除（W3 窗口创建后移至配置就绪屏障之后）'
  },
  {
    file: 'apps/desktop/src/electron/main/process-reaper.ts',
    function: 'cleanup',
    ticket: 'J-06 / IO-23',
    reason:
      '应用退出钩子（before-quit / exit / SIGINT / SIGTERM）触发时事件循环即将停止，必须同步定向校验并销毁本实例登记的子进程（启动路径已拆出为 cleanupStaleProcessesAsync）',
    removalCondition:
      '仅当子进程全部迁移至系统级托管守护进程且不再由 Electron 主进程负责退出兜底清理时移除'
  },
  {
    file: 'apps/desktop/src/electron/main/process-reaper.ts',
    function: 'writePidsAtomically',
    ticket: 'J-06 / IO-23',
    reason:
      '退出路径 cleanup() 收尾时必须使用 writeFileAtomicSync 同步原子更新 runtime-pids.json，进程即将退出时异步落盘来不及完成（INV-6 / J-06）',
    removalCondition: '随 cleanup 退出同步豁免一并移除'
  },
  {
    file: 'apps/desktop/src/electron/main/region-lifecycle.ts',
    function: 'acquireSingleInstanceLockWithRetry',
    ticket: 'UNIVERSAL-PKG / T03',
    reason:
      '跨区冷重启场景下，窗口创建与 app.whenReady() 前必须同步退避重取 Electron 单实例锁，避免旧实例尚在退出窗口期导致新实例误退出（INV-6 / Spec §3.2）',
    removalCondition:
      '当 Electron 单实例锁接管改为由独立外部启动器协调且不再依赖主进程启动前同步退避时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/modular-resource-onboarding-staging.ts',
    function: 'persistOnboardingStagingSnapshot',
    ticket: 'UNIVERSAL-PKG / DB-LESS-STAGING',
    reason:
      '无库首装态（REGION_CONFIRMED=false）下仅在欢迎向导模块状态落定与同步交接失败保底时原子写回 <pluginsRootDir>/_onboarding_state.json，防止用户在选区前退出导致首装状态丢失；区域确认建库后永不触发',
    removalCondition:
      '当 ModularResourceService.getDb() 全面异步化且首装暂存状态改由异步队列持久化时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/modular-resource-onboarding-staging.ts',
    function: 'readOnboardingStagingSnapshot',
    ticket: 'UNIVERSAL-PKG / DB-LESS-STAGING',
    reason:
      '同步 getDb() 入口（mrStagingResolveDb / mrStagingSyncPendingToRealDb）需在首次构造内存暂存库或跨进程回灌正式区域主库时同步读取单文件 _onboarding_state.json（仅冷启/建库瞬间执行一次）',
    removalCondition: '当 ModularResourceService.getDb() 改为全异步初始化管线时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/modular-resource-onboarding-staging.ts',
    function: 'removeOnboardingStagingSnapshot',
    ticket: 'UNIVERSAL-PKG / DB-LESS-STAGING',
    reason:
      '无库暂存态同步交接至正式区域主库或首装状态清空时，需立即同步删除磁盘 _onboarding_state.json 防止跨进程幽灵复活',
    removalCondition: '随 persistOnboardingStagingSnapshot 异步化一并移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai-skill-api-capabilities.ts',
    function: 'syncCleanupOnExit',
    ticket: 'WAVE2-DECOMP / #46',
    reason:
      '从 ai-skill-api-service.ts 物理平移的进程退出期同步发现文件撤销（零新增同步 I/O）；应用退出事件循环即将销毁时异步来不及完成',
    removalCondition: '仅当发现文件改为外部守护进程托管生命周期时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/analysis-queue-service/analysis-queue-host.ts',
    function: 'disposeAnalysisQueueResources',
    ticket: 'WAVE2-DECOMP / #26',
    reason:
      '从 analysis-queue-service.ts 物理平移的停机释放前 FTS 同步尾刷（零新增同步 I/O），确保退出前队列脏标记落盘',
    removalCondition: '当 FTS 同步全面下沉独立写进程并由写进程退出钩子托管时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/config/config-db-dimensions-and-workflows.ts',
    function: 'resolveBuiltinIdentityPath',
    ticket: 'WAVE2-DECOMP / #11',
    reason:
      '从 config-db-manager.ts 物理平移的存量启动期内置本体路径探测（21→21 计数守恒，零新增同步 I/O），被同步入口 loadDimensionsFromAuthority 调用',
    removalCondition: '当 ConfigDbManager 维度加载链整体改为异步初始化并移除同步读路径时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/config/config-db-dimensions-and-workflows.ts',
    function: 'resolvePresetPolicyPath',
    ticket: 'WAVE2-DECOMP / #11',
    reason:
      '从 config-db-manager.ts 物理平移的存量启动期预置策略路径探测（零新增同步 I/O），被同步入口 loadDimensionsFromAuthority 调用',
    removalCondition: '随 resolveBuiltinIdentityPath 异步化一并移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/config/config-db-dimensions-and-workflows.ts',
    function: 'loadInitialSystemConfigToDb',
    ticket: 'WAVE2-DECOMP / #11',
    reason:
      '从 config-db-manager.ts 物理平移的存量首启配置灌库逻辑（零新增同步 I/O），仅在首次建库或配置表为空时执行一次',
    removalCondition: '当 ConfigDbManager.initialize 灌库阶段全部改为异步 fs.promises 读取时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/config/config-db-dimensions-and-workflows.ts',
    function: 'loadInitialFileConstantsToDb',
    ticket: 'WAVE2-DECOMP / #11',
    reason:
      '从 config-db-manager.ts 物理平移的存量首启文件常量灌库逻辑（零新增同步 I/O），仅在首次建库时执行一次',
    removalCondition: '随 loadInitialSystemConfigToDb 异步化一并移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/config/config-db-dimensions-and-workflows.ts',
    function: 'loadInitialLocalWorkflowsToDb',
    ticket: 'WAVE2-DECOMP / #11',
    reason:
      '从 config-db-manager.ts 物理平移的存量首启本地工作流灌库逻辑（零新增同步 I/O），仅在首次建库或版本升级时执行',
    removalCondition: '随 loadInitialSystemConfigToDb 异步化一并移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/config/config-db-dimensions-and-workflows.ts',
    function: 'loadDimensionsFromAuthority',
    ticket: 'WAVE2-DECOMP / #11',
    reason:
      '从 config-db-manager.ts 物理平移的存量权威维度字典读取逻辑（零新增同步 I/O），当前受同步 getFileDimensions() 契约约束',
    removalCondition: '当 getFileDimensions 全面改为启动期异步预热快照且移除同步回退时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/omni-service/omni-binary-contract.ts',
    function: 'buildServeContractMismatchDetail',
    ticket: 'OMNI-BINARY-CONTRACT',
    reason:
      '调用纯内存多语言段落检索 getPromptParagraphSync（无磁盘同步 I/O，仅因 *Sync 命名命中 AST 棘轮正则）构造二进制契约不匹配提示文案',
    removalCondition:
      '当 check-sync-io-ratchet.mjs 将 getPromptParagraphSync 纳入非 I/O 域函数白名单或改为异步文案格式化时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/filesystem/directory-context-test-mock.ts',
    function: 'getDirectoryContextMockResultFromDB',
    ticket: 'TEST-MOCK-ISOLATION',
    reason: '仅在测试/E2E 环境下检查 mock 夹具文件是否存在，生产主路径永不触发',
    removalCondition: '当 directory-context 测试桩全面迁出运行时目录并接入异步夹具加载时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/engine-bridge/engine-bridge-service/engine-bridge-base.ts',
    function: 'resolveEngineExecutable',
    ticket: 'T0-DECOMP / f95f3b45',
    reason:
      '从 engine-bridge-service.ts 物理平移的存量引擎可执行文件路径探测（9→3 计数守恒，零新增同步 I/O），供冷启与集成目录定位使用',
    removalCondition:
      '当 EngineBridgeService 引擎可执行文件探测链整体改为异步 fs.promises 探测时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/engine-bridge/engine-bridge-service/engine-bridge-base.ts',
    function: 'loadBuiltinModelCatalog',
    ticket: 'T0-DECOMP / f95f3b45',
    reason:
      '从 engine-bridge-service.ts 物理平移的存量内置模型目录 JSON 读取（零新增同步 I/O），被同步构造与配置查询路径调用',
    removalCondition: '当内置模型目录加载全面改为启动期异步预热缓存并移除同步读入口时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/engine-bridge/engine-bridge-service/engine-bridge-base.ts',
    function: 'binarySignature',
    ticket: 'T0-DECOMP / f95f3b45',
    reason:
      '从 engine-bridge-service.ts 物理平移的存量引擎二进制 statSync 指纹读取（零新增同步 I/O），用于热部署重启判定',
    removalCondition: '当引擎热部署二进制签名比对链路改为异步 fs.promises.stat 时移除'
  }
]

/**
 * 登记键归一化：仅把分隔符统一为正斜杠并去掉 `./` 前缀。
 *
 * 只服务登记表匹配，绝不参与文件系统访问或路径相等比较（见文件头铁律）。
 */
export function normalizeRegistryKey(file: string): string {
  return file
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/')
}

/** 查找登记项（未命中返回 undefined；调用方据此判定违规） */
export function findSyncAllowlistEntry(
  file: string,
  functionName: string
): SyncAllowlistEntry | undefined {
  const key = normalizeRegistryKey(file)
  return SYNCHRONOUS_ALLOWLIST.find(
    entry => normalizeRegistryKey(entry.file) === key && entry.function === functionName
  )
}

/**
 * 校验登记表完整性，返回人类可读的违规清单（空数组 = 合规）。
 *
 * 暴露为纯函数以便单测直接喂入坏数据；`assertSyncAllowlistIntegrity` 只是对模块表的封装。
 */
export function validateSyncAllowlist(entries: readonly SyncAllowlistEntry[]): string[] {
  const problems: string[] = []
  const seen = new Map<string, number>()

  for (const entry of entries) {
    const file = normalizeRegistryKey(entry.file ?? '')
    const functionName = entry.function?.trim() ?? ''
    const ticket = entry.ticket?.trim() ?? ''
    const reason = entry.reason?.trim() ?? ''
    const removalCondition = entry.removalCondition?.trim() ?? ''

    if (!file) problems.push('存在未填写 file 的登记项')
    if (file.startsWith('.') || file.startsWith('/') || /^[A-Za-z]:\//.test(file)) {
      problems.push(`登记键必须是仓库根相对路径: ${entry.file}`)
    }
    if (!functionName) {
      problems.push(`登记项缺少 function: ${entry.file}`)
    } else if (functionName === '<module-scope>') {
      problems.push(`禁止使用宽泛 <module-scope> 豁免，必须提取为精确具名同步函数: ${file}`)
    }
    if (!ticket) problems.push(`登记项缺少 ticket（必须关联工单号）: ${file}:${functionName}`)
    if (!reason)
      problems.push(`登记项缺少 reason（无理由豁免等于永久豁免）: ${file}:${functionName}`)
    if (!removalCondition) {
      problems.push(
        `登记项缺少 removalCondition（没有移除条件的豁免会永久化）: ${file}:${functionName}`
      )
    }

    const key = `${file}:${functionName}`
    const count = (seen.get(key) ?? 0) + 1
    seen.set(key, count)
    if (count > 1) problems.push(`登记键重复: ${key}`)
  }

  return problems
}

/** 校验模块登记表，违规即抛出（供 CI / 单测调用） */
export function assertSyncAllowlistIntegrity(): void {
  const problems = validateSyncAllowlist(SYNCHRONOUS_ALLOWLIST)
  if (problems.length > 0) {
    throw new Error(`同步 I/O 白名单不合规:\n- ${problems.join('\n- ')}`)
  }
}

/** 只读导出，避免调用方直接改模块级数组 */
export function listSyncAllowlistEntries(): readonly SyncAllowlistEntry[] {
  return SYNCHRONOUS_ALLOWLIST
}
