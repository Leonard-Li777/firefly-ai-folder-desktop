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
  },
  // --- 以下为 #205 大文件拆分后的存量合法同步 I/O 路径迁移登记（零新增行为，仅对齐基线） ---
  {
    file: 'apps/desktop/src/electron/runtime-services/filesystem/naming-dsl-engine/template-renderer.ts',
    function: 'renderTemplate',
    ticket: 'DECOMP / #205',
    reason:
      '从 naming-dsl-engine.ts（2→0）物理平移的存量模板渲染兜底文件元信息读取（existsSync/statSync），仅在 context 缺省元数据时触发',
    removalCondition: '当模板渲染全面改为异步预读取文件元信息且不再同步 stat 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/offline-package-base.ts',
    function: 'rollbackSwappedTargetPath',
    ticket: 'DECOMP / #205',
    reason:
      '从 offline-package-service.ts（69→19）物理平移的离线包目录原子回滚保护，失败恢复路径需同步完成目录回切',
    removalCondition: '当离线包目录回滚链全面异步化并由事务日志托管恢复时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/offline-package-base.ts',
    function: 'computeFileSha256',
    ticket: 'DECOMP / #205',
    reason:
      '从 offline-package-service.ts 物理平移的存量单文件 SHA-256 校验，供离线包导出与导入校验链路使用',
    removalCondition: '当全面切换为流式异步 computeFileStreamSha256 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/offline-package-base.ts',
    function: 'exportOfflinePackage',
    ticket: 'DECOMP / #205',
    reason: '从 offline-package-service.ts 物理平移的离线包原签导出逻辑（manifest 读取与目录归档）',
    removalCondition: '当离线包导出流程重构为全异步 fs.promises 流水线时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/offline-package-base.ts',
    function: 'addFolderToZip',
    ticket: 'DECOMP / #205',
    reason:
      '从 offline-package-service.ts 物理平移的离线包递归打包辅助函数，受 exportOfflinePackage 同步打包契约约束',
    removalCondition: '随 exportOfflinePackage 异步化一并移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/offline-package-base.ts',
    function: '<anonymous>',
    ticket: 'DECOMP / #205',
    reason: '从 offline-package-service.ts 物理平移的离线包解压/导入回调内目录创建（mkdirSync）',
    removalCondition: '当 offline-package-base.ts 解压回调改为异步 mkdirp 并提取具名函数时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/offline-package-base.ts',
    function: 'prepareResourceMaterialization',
    ticket: 'DECOMP / #205',
    reason: '从 offline-package-service.ts 物理平移的离线包 Phase 1 暂存物化与校验',
    removalCondition: '当离线包物化准备阶段改为全异步 fs.promises 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/offline-package-base.ts',
    function: 'executePhase2Commit',
    ticket: 'DECOMP / #205',
    reason:
      '从 offline-package-service.ts 物理平移的离线包 Phase 2 原子切换与 DB 事务提交（防半成品撕裂）',
    removalCondition: '当 Phase 2 目录切换与事务提交整体重构为异步原子队列时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/offline-package-base.ts',
    function: 'materializeAndCommitBatch',
    ticket: 'DECOMP / #205',
    reason: '从 offline-package-service.ts 物理平移的批量离线资源物化提交入口',
    removalCondition: '随 prepareResourceMaterialization 与 executePhase2Commit 异步化一并移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/engine-hot-update-service/archive-extract-safe.ts',
    function: 'resolveCanonicalPath',
    ticket: 'ARCHIVE-HARDENING / #205',
    reason:
      '归档解压安全边界校验（isWithinRoot）的纯路径规范化函数，使用 fs.realpathSync 解析符号链接防 Zip-Slip 逃逸',
    removalCondition: '当 isWithinRoot 边界校验全面改为异步 fs.promises.realpath 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/file-download-service.ts',
    function: 'downloadWithVerification',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts（94→0）物理平移的存量单文件下载与落盘校验逻辑',
    removalCondition: '当下载服务单文件校验链路改为异步 fs.promises 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/file-download-service.ts',
    function: '<anonymous>',
    ticket: 'DECOMP / #205',
    reason:
      '从 file-download-service.ts 物理平移的流事件回调内临时分片清理（existsSync/unlinkSync）',
    removalCondition: '当下载流回调清理逻辑重构为异步清理并提取具名函数时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/file-download-service.ts',
    function: 'onStreamFinish',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts 物理平移的下载流结束事件内文件完整性校验与原子落盘',
    removalCondition: '当 onStreamFinish 改为异步流水线处理时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/fixed-block-downloader.ts',
    function: 'executeFixedBlockDownload',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts 物理平移的固定 4MiB 分块断点续传调度器存量文件操作',
    removalCondition: '当固定块下载器全面迁移至 fs.promises 异步句柄操作时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/fixed-block-downloader.ts',
    function: 'flushMeta',
    ticket: 'DECOMP / #205',
    reason:
      '从 file-download-service.ts 物理平移的分块下载进度元数据原子刷盘（防断点续传状态丢失）',
    removalCondition: '当元数据刷盘改为异步原子写队列时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/fs-atomics.ts',
    function: '<anonymous>',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts 物理平移的目录原子操作辅助回调内存在性检查',
    removalCondition: '当 fs-atomics.ts 回调重构为异步并提取具名函数时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/fs-atomics.ts',
    function: 'writeDirSwitchIntent',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts 物理平移的目录切换意图文件写入（崩溃恢复 WAL 哨兵）',
    removalCondition: '当目录切换意图日志改为异步 fs.promises 并确保刷盘顺序时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/fs-atomics.ts',
    function: 'atomicDirectorySwitch',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts 物理平移的目录原子替换原语（防切换窗口期半成品状态）',
    removalCondition: '当目录原子替换原语整体异步化并保留退避重试时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/fs-atomics.ts',
    function: 'reconcileDirSwitchIntents',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts 物理平移的启动期目录切换意图恢复与一致性对账',
    removalCondition: '当启动期自愈对账改为异步初始化屏障时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/fs-atomics.ts',
    function: 'recoverSharedVisualVocabTxns',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts 物理平移的共享视觉词表事务崩溃恢复检查',
    removalCondition: '当共享视觉词表事务恢复改为异步自愈管线时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/fs-atomics.ts',
    function: 'checkDiskSpace',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts 物理平移的下载前磁盘剩余空间同步探针',
    removalCondition: '当磁盘空间检查改为 fs.promises.statfs 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/fs-atomics.ts',
    function: 'cleanOldTrashAndOrphanParts',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts 物理平移的遗留废纸篓与孤儿分片清理逻辑',
    removalCondition: '当后台孤儿分片清理改为异步 fs.promises 遍历时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/fs-atomics.ts',
    function: 'safeDeleteDirectory',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts 物理平移的目录安全删除原语（先 rename 后 rmSync 防占用）',
    removalCondition: '当 safeDeleteDirectory 改为异步 fs.promises.rename/rm 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/fs-atomics.ts',
    function: 'cleanOrphanTombstones',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts 物理平移的孤儿墓碑标记清理逻辑',
    removalCondition: '当墓碑清理改为异步后台任务时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/file-download-service/zip-extractor.ts',
    function: 'safeExtractZip',
    ticket: 'DECOMP / #205',
    reason: '从 file-download-service.ts 物理平移的安全 ZIP 解压目录预检与准备（mkdirSync/rmSync）',
    removalCondition: '当 safeExtractZip 全面迁移至异步 archive-extract-safe 流水线时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/modular-resource-service-base.ts',
    function: 'writeReadyMarkerGuardedForVisual',
    ticket: 'DECOMP / #205',
    reason:
      '从 modular-resource-service-core.ts（23→4）物理平移的视觉词表就绪标记受控写入（受同步调用链约束）',
    removalCondition: '当 ModularResourceService 初始化与就绪标记写入全面异步化时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/modular-resource-service-base.ts',
    function: '<anonymous>',
    ticket: 'DECOMP / #205',
    reason: '从 modular-resource-service-core.ts 物理平移的事务回调内同步资源状态对账与词表校验',
    removalCondition: '当事务内状态对账改为异步初始化屏障并提取具名函数时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/modular-resource-service-base.ts',
    function: 'flushProgress',
    ticket: 'DECOMP / #205',
    reason: '从 modular-resource-service-core.ts 物理平移的下载进度同步刷库（updateProgressSync）',
    removalCondition: '当进度持久化改为异步批量队列时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/omni-service/omni-service-base.ts',
    function: '<anonymous>',
    ticket: 'DECOMP / #205',
    reason:
      '从 omni-service.ts（4→1）物理平移的进程退出钩子（will-quit / shutdown message）同步停机清理（stopImmediatelySync）',
    removalCondition: '仅当 Omni 生命周期完全由外部独立守护进程托管时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/omni-service/omni-service-base.ts',
    function: 'cleanExit',
    ticket: 'DECOMP / #205',
    reason:
      '从 omni-service.ts 物理平移的 Node exit/SIGINT/SIGTERM 退出钩子同步停机清理（事件循环即将退出异步来不及）',
    removalCondition: '仅当 Omni 生命周期完全由外部独立守护进程托管时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/modular-resource-download-flight.ts',
    function: 'tryEvictFlight',
    ticket: 'B2-09 / #200',
    reason:
      '从 modular-resource-installer.ts（65→53）拆分出的并发下载去重隔离层，在取消/淘汰阶段同步原子移出孤儿临时文件',
    removalCondition: '当下载临时目录清理改为纯异步 fs.promises 队列时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/modular-resource-download-flight.ts',
    function: 'executeDownload',
    ticket: 'B2-09 / #200',
    reason:
      '从 modular-resource-installer.ts（65→53）物理平移的下载校验状态落库（markVerifiedSync/updateHeadersSync）与临时产物大小检查',
    removalCondition: '当资源下载元数据与产物校验全面迁移至异步写队列时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/modular-resource-catalog.ts',
    function: '<anonymous>',
    ticket: 'B2-09 / #200',
    reason:
      '拆分锁后在 mrCatalogRunCompanionBackfill 的 topologyCoordinator.execute 回调内通过 better-sqlite3 DAO（findByIdSync）做短锁状态快照与代次二次校验',
    removalCondition: '当伴随资源补齐的状态快照回调提取为具名函数或全面异步化时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/modular-resource-catalog.ts',
    function: 'mrCatalogTriggerCompanionBackfill',
    ticket: 'B2-09 / #200',
    reason: '拆分锁后触发伴随资源补全前通过 better-sqlite3 DAO（findByIdSync）幂等查重',
    removalCondition: '当伴随资源补全触发入口改为异步查询时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/modular-resource-reconcile.ts',
    function: 'mrReconcileReconcileOnStartup',
    ticket: 'B2-09 / #200',
    reason: '拆分锁后在应用启动对账阶段一次性扫描并清理 downloadsTmpDir 残留的崩溃孤儿临时文件',
    removalCondition: '当启动对账清理改为后台异步 fs.promises 扫描时移除'
  },
  // ── #262: 同步 I/O 棘轮基线收口（崩溃哨兵 / 启动兼容对账 / 事务暂存 / better-sqlite3 DAO） ──
  {
    file: 'apps/desktop/src/electron/main/quit-coordinator.ts',
    function: '<anonymous>',
    ticket: '#262',
    reason:
      '应用退出协调阶段同步清理数据库脏退出哨兵文件（clearSessionSentinelsSync），事件循环即将结束无法异步',
    removalCondition: '仅当数据库脏退出检测不再依赖本地哨兵文件时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/database/dirty-exit-sentinel.ts',
    function: 'initSessionSentinelsOnStartup',
    ticket: '#262',
    reason: '启动最早期同步检查并初始化数据库会话哨兵与上次崩溃痕迹（先于主窗口与数据库建连）',
    removalCondition: '仅当启动崩溃哨兵机制改造为独立守护进程时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/database/dirty-exit-sentinel.ts',
    function: 'clearSessionSentinelsSync',
    ticket: '#262',
    reason: '正常退出钩子中同步清除会话哨兵，防止下一次启动误判为异常崩溃',
    removalCondition: '仅当数据库脏退出检测不再依赖本地哨兵文件时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/database/dirty-exit-sentinel.ts',
    function: 'removeCheckingSentinelSync',
    ticket: '#262',
    reason: '数据库完整性检查完成后同步移除 checking 哨兵文件',
    removalCondition: '当完整性检查收尾改造为异步清理且不影响崩溃恢复状态机时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/database/dirty-exit-sentinel.ts',
    function: 'normalizeCanonicalDbPath',
    ticket: '#262',
    reason: '启动阶段同步规范化数据库物理路径（realpathSync）以保证哨兵键跨符号链接一致',
    removalCondition: '当启动哨兵初始化整体异步化时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/database/dirty-exit-sentinel.ts',
    function: '<anonymous>',
    ticket: '#262',
    reason: '崩溃哨兵检测回调与恢复分支中同步清理 checking 哨兵文件（removeCheckingSentinelSync）',
    removalCondition: '当回调抽离为具名异步清理流程时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/database/dirty-exit-sentinel.ts',
    function: 'readAndBumpCorruptRelaunchCount',
    ticket: '#262',
    reason: '启动阶段同步读写损坏重启计数文件，防止损坏数据库触发无限重启循环',
    removalCondition: '当启动崩溃计数改为独立存储或异步初始化时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/database/dirty-exit-sentinel.ts',
    function: 'executeConfirmAndQuarantineCorruptDb',
    ticket: '#262',
    reason: '确认并隔离损坏数据库前同步清理会话哨兵（clearSessionSentinelsSync）',
    removalCondition: '仅当损坏库隔离不再依赖本地哨兵文件时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/database/fts-body-upgrade.ts',
    function: 'getFreeBytesForPath',
    ticket: '#262',
    reason: 'FTS 升级前一次性同步检测目标卷可用空间（statfsSync），确保 VACUUM 磁盘余量安全',
    removalCondition: '当 FTS 升级前置磁盘检测切换为 fs.promises.statfs 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/database/fts-body-upgrade.ts',
    function: 'runPhaseBVacuum',
    ticket: '#262',
    reason: 'FTS 升级 Phase B 执行 VACUUM 前同步读取数据库文件大小用于空间校验与进度记录',
    removalCondition: '当 Phase B 前置文件大小读取改为 fs.promises.stat 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/compat-reconcile-coordinator.ts',
    function: 'computeOmniBinaryDigest',
    ticket: '#262',
    reason: '启动兼容对账阶段一次性扫描 Omni 二进制目录计算摘要指纹',
    removalCondition: '当启动兼容对账指纹计算迁移至后台 Worker/异步 fs.promises 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/compat-reconcile-coordinator.ts',
    function: 'computeFileHeader178Sha256',
    ticket: '#262',
    reason: '启动兼容对账阶段同步读取文件头 178 字节计算快速 SHA-256 指纹',
    removalCondition: '当启动兼容对账指纹计算迁移至异步 fs.promises.open 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/compat-reconcile-coordinator.ts',
    function: 'computeResourceCompatFingerprint',
    ticket: '#262',
    reason: '启动兼容对账阶段同步检测资源目录存在性与元信息以计算兼容指纹',
    removalCondition: '当启动兼容对账指纹计算迁移至异步 fs.promises 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/compat-reconcile-coordinator.ts',
    function: 'walk',
    ticket: '#262',
    reason: '启动兼容对账阶段递归扫描插件资源目录清单与关键清单文件',
    removalCondition: '当兼容指纹目录遍历迁移至异步 fs.promises 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/compat-reconcile-coordinator.ts',
    function: 'readDesktopCompatSnapshot',
    ticket: '#262',
    reason: '启动兼容对账阶段同步读取上次落盘的兼容快照 JSON',
    removalCondition: '当兼容快照读写迁移至异步 fs.promises 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/compat-reconcile-coordinator.ts',
    function: 'writeDesktopCompatSnapshotAtomic',
    ticket: '#262',
    reason: '兼容快照通过 tmp + fsyncSync + renameSync 原子落盘，避免崩溃导致快照半写损坏',
    removalCondition: '当原子落盘辅助迁移至异步 FileHandle.sync + rename 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/compat-reconcile-coordinator.ts',
    function: 'recoverPendingApplyDirectories',
    ticket: '#262',
    reason: '启动对账阶段检查 pending-apply 暂存目录存在性以恢复中断的插件升级事务',
    removalCondition: '当 pending-apply 启动恢复整体异步化时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/compat-reconcile-coordinator.ts',
    function: 'runInsideLock',
    ticket: '#262',
    reason: '启动兼容对账锁内同步完成 pending-apply 恢复、无效目录清理与状态落盘以防竞态',
    removalCondition: '当锁内文件操作全面迁移至异步 fs.promises 且保持锁语义等价时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/compat-reconcile-coordinator.ts',
    function: 'runStartupCompatCheck',
    ticket: '#262',
    reason: '启动兼容检查入口检测 Omni 二进制存在性决定是否进入预检流程',
    removalCondition: '当启动兼容检查入口改为异步 fs.promises.access 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/compat-reconcile-coordinator.ts',
    function: 'writeCorrupt',
    ticket: '#262',
    reason: '兼容对账发现损坏插件时同步检查目录状态并标记损坏',
    removalCondition: '当损坏标记流程迁移至异步 fs.promises 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/compat-reconcile-coordinator.ts',
    function: '<anonymous>',
    ticket: '#262',
    reason: '兼容对账事务回调中同步检查并清理失效暂存目录',
    removalCondition: '当对账事务回调抽离为具名异步函数时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/compat-reconcile-coordinator.ts',
    function: 'runStartupAutoUpgradeQueue',
    ticket: '#262',
    reason: '启动自动升级队列收尾阶段同步清理已废弃的旧暂存目录',
    removalCondition: '当启动自动升级队列清理改为异步 fs.promises.rm 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/modular-resource-reconcile.ts',
    function: 'checkPhysicalDirValid',
    ticket: '#262',
    reason: '启动对账阶段同步校验插件物理目录完整性与必需文件组（checkRequiredFileGroupsSync）',
    removalCondition: '当物理目录校验迁移至异步 fs.promises 且保持启动对账时序时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/modular-resource-reconcile.ts',
    function: '<anonymous>',
    ticket: '#262',
    reason:
      '启动对账锁内回调同步查询 better-sqlite3 DAO（listAllSync/findResourcesByModuleSync）并核对磁盘清单',
    removalCondition: '当启动对账回调具名化且磁盘核对改为异步时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/preflight-batch-client.ts',
    function: 'probeBinarySupportsPreflightBatch',
    ticket: '#262',
    reason: '启动兼容预检前同步探测 Omni 二进制存在性与文件信息',
    removalCondition: '当二进制能力探测改为异步 fs.promises.stat 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/preflight-batch-client.ts',
    function: 'push',
    ticket: '#262',
    reason: '预检批量请求组装阶段同步检查待检插件目录是否存在',
    removalCondition: '当预检批量组装改为异步并发检查时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/preflight-batch-client.ts',
    function: 'assertItemsWithinPluginsRoot',
    ticket: '#262',
    reason:
      '预检安全边界同步通过 realpathSync 校验所有待检路径严格位于 plugins 根目录内（防路径穿越）',
    removalCondition: '当路径边界校验改为异步 fs.promises.realpath 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/preflight-batch-client.ts',
    function: 'runSinglePreflightAttempt',
    ticket: '#262',
    reason: '单次预检拉起子进程前同步校验可执行文件路径存在性',
    removalCondition: '当预检执行前校验改为异步 fs.promises.access 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/auto-update-multi-socket-executor.ts',
    function: 'cleanupPartialArtifacts',
    ticket: '#262',
    reason: '多连接更新下载失败或取消时同步清理残余临时分片文件',
    removalCondition: '当取消清理路径改造为异步 fs.promises.unlink 并确保退出前完成时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/modular-resource-installer.ts',
    function: 'mrInstallerDownloadResourceToStaging',
    ticket: '#262',
    reason:
      '兼容升级下载至暂存区流程中同步查询 better-sqlite3 DAO（findByIdSync/listAllSync/findResourcesByModuleSync）并准备/清理 staging 目录',
    removalCondition: '当 staging 目录准备与清理迁移至异步 fs.promises 队列时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/modular-resource/modular-resource-state-executor.ts',
    function: 'mrStateExecuteUpdateModuleState',
    ticket: '#262',
    reason:
      '模块状态切换事务内调用 better-sqlite3 同步 DAO（updateUserConfigSync/activateExclusiveModuleSync/flipEpochSync 等）保证 SQLite 事务原子性',
    removalCondition: '仅当 SQLite 访问层迁离 better-sqlite3 同步事务模型时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/auto-update-service.ts',
    function: 'quitAndInstall',
    ticket: '#262',
    reason:
      '应用更新重启安装前同步清理数据库会话哨兵（clearSessionSentinelsSync），避免更新重启被误判为崩溃',
    removalCondition: '仅当自动更新退出路径不再依赖本地哨兵文件时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/modular-resource-service-core.ts',
    function: 'resolveResourceDir',
    ticket: '#262',
    reason: '同步调用 better-sqlite3 DAO（findByIdSync）解析已安装资源目录',
    removalCondition: '仅当资源元数据查询改为异步 DAO 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/modular-resource-service-core.ts',
    function: 'commitDbFn',
    ticket: '#262',
    reason:
      '插件目录事务提交回调中同步调用 better-sqlite3 DAO（findByIdSync/markVerifiedSync）更新已校验状态',
    removalCondition: '仅当事务提交回调与 SQLite 层改为异步模型时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/modular-resource-service-core.ts',
    function: 'getModuleCompatStatus',
    ticket: '#262',
    reason: '同步调用 better-sqlite3 DAO（findResourcesByModuleSync）读取模块兼容性状态',
    removalCondition: '仅当兼容状态查询改为异步 DAO 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/omni-service/omni-service-binary-prober.ts',
    function: '<anonymous>',
    ticket: '#262',
    reason: '启动阶段同步探测 Omni 二进制候选路径存在性与文件状态（existsSync/statSync）',
    removalCondition: '当二进制探测回调具名化并切换为异步 fs.promises 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/visual-vocab-txn.ts',
    function: 'verifyStagedVisualVocabDir',
    ticket: '#262',
    reason: '插件事务提交前同步校验暂存目录结构、必需文件与 SHA-256 摘要（computeFileSha256Sync）',
    removalCondition: '当暂存目录完整性校验迁移至后台异步校验管道时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/visual-vocab-txn.ts',
    function: 'stagePendingApplyDirectory',
    ticket: '#262',
    reason:
      '通过 tmp + fsyncSync + renameSync 原子写入 pending-apply 暂存目录与元数据，防止更新中途掉电损坏',
    removalCondition: '当 pending-apply 原子落盘迁移至异步 FileHandle.sync + rename 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/visual-vocab-txn.ts',
    function: 'readPendingApplyMeta',
    ticket: '#262',
    reason: '启动恢复阶段同步读取 pending-apply 元数据文件',
    removalCondition: '当 pending-apply 启动恢复流程整体异步化时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/visual-vocab-txn.ts',
    function: 'discardPendingApplyDir',
    ticket: '#262',
    reason: '回滚或放弃待应用更新时同步清理 pending-apply 暂存目录',
    removalCondition: '当暂存目录清理迁移至异步 fs.promises.rm 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/system/visual-vocab-txn.ts',
    function: 'commitPluginDirectoryWithTxn',
    ticket: '#262',
    reason: '插件目录原子替换事务内同步写入/清理事务日志与目录交换，保障崩溃可恢复性',
    removalCondition: '当插件目录原子事务引擎整体迁移至异步事务队列时移除'
  },
  {
    file: 'apps/desktop/src/electron/config/config-orchestrator.ts',
    function: 'loadPreDbSystemConfigForLanguage',
    ticket: 'v4.2-pre-db-config',
    reason: 'DB 尚未初始化的冷启动探索态阶段同步读取多语种系统配置快照，避免阻塞首屏引导',
    removalCondition: '当冷启动探索态配置加载整体改为异步初始化阶段时移除'
  },
  {
    file: 'apps/desktop/src/electron/main/ipc-handlers/region.ts',
    function: 'getOfflineLicenseEvidence',
    ticket: 'region-mismatch-guard',
    reason: '区域冲突门禁 IPC 同步探测离线授权凭证存在性，与主进程激活门禁保持单源一致',
    removalCondition: '当区域激活门禁链路全面异步化时移除'
  },
  {
    file: 'apps/desktop/src/electron/main/ipc-handlers/region.ts',
    function: 'getActivationEstablished',
    ticket: 'region-mismatch-guard',
    reason: '区域冲突门禁 IPC 同步查询主进程激活确立态，防止窗口首屏竞争建库',
    removalCondition: '当区域激活门禁链路全面异步化时移除'
  },
  {
    file: 'apps/desktop/src/electron/main/region-lifecycle.ts',
    function: 'hasOfflineLicenseEvidenceSync',
    ticket: 'region-mismatch-guard',
    reason: '冷启动建库门禁阶段同步探测离线授权文件，确保未授权探索态零建库',
    removalCondition: '当区域生命周期初始化改为纯异步状态机时移除'
  },
  {
    file: 'apps/desktop/src/electron/main/region-lifecycle.ts',
    function: 'hasExistingRegionalDbFileSync',
    ticket: 'region-mismatch-guard',
    reason: '冷启动建库门禁阶段同步探测区域数据库文件是否存在',
    removalCondition: '当区域生命周期初始化改为纯异步状态机时移除'
  },
  {
    file: 'apps/desktop/src/electron/main/region-lifecycle.ts',
    function: 'isActivationEstablishedSync',
    ticket: 'region-mismatch-guard',
    reason: '主进程同步汇总离线凭证、存量库与测试覆写标记，判定区域激活是否已确立',
    removalCondition: '当区域生命周期初始化改为纯异步状态机时移除'
  },
  {
    file: 'apps/desktop/src/electron/main/region-lifecycle.ts',
    function: 'isDatabaseGateReady',
    ticket: 'region-mismatch-guard',
    reason: '数据库惰性初始化入口同步校验区域激活门禁状态',
    removalCondition: '当数据库门禁入口改为异步校验时移除'
  },
  {
    file: 'apps/desktop/src/electron/main/region-lifecycle.ts',
    function: '<anonymous>',
    ticket: 'region-mismatch-guard',
    reason: '区域门禁回调内同步读取激活确立态',
    removalCondition: '当区域门禁回调改为具名异步函数时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-adapters.ts',
    function: 'getInstallStateSync',
    ticket: 'av-enhance-setup',
    reason: '音视频增强插件安装器适配器封装 better-sqlite3 同步 DAO 查询安装状态',
    removalCondition: '当模块化资源 DAO 全面迁移至异步写进程代理时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-adapters.ts',
    function: 'updateInstallStateSync',
    ticket: 'av-enhance-setup',
    reason: '音视频增强插件安装器适配器封装 better-sqlite3 同步 DAO 更新安装状态',
    removalCondition: '当模块化资源 DAO 全面迁移至异步写进程代理时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-adapters.ts',
    function: 'activateExclusiveModuleSync',
    ticket: 'av-enhance-setup',
    reason: '音视频增强插件安装器适配器在 SQLite 事务内同步切换独占模块激活态',
    removalCondition: '当模块化资源 DAO 全面迁移至异步写进程代理时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-adapters.ts',
    function: 'hasPendingDeleteSync',
    ticket: 'av-enhance-setup',
    reason: '音视频增强插件安装器适配器同步查询待删除标记',
    removalCondition: '当模块化资源 DAO 全面迁移至异步写进程代理时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-adapters.ts',
    function: 'markPendingDeleteSync',
    ticket: 'av-enhance-setup',
    reason: '音视频增强插件安装器适配器同步写入待删除标记与资源绑定',
    removalCondition: '当模块化资源 DAO 全面迁移至异步写进程代理时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-adapters.ts',
    function: 'clearPendingDeleteSync',
    ticket: 'av-enhance-setup',
    reason: '音视频增强插件安装器适配器同步清除待删除标记',
    removalCondition: '当模块化资源 DAO 全面迁移至异步写进程代理时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-adapters.ts',
    function: 'getPendingDeletePathsSync',
    ticket: 'av-enhance-setup',
    reason: '音视频增强插件安装器适配器同步读取待清理路径列表',
    removalCondition: '当模块化资源 DAO 全面迁移至异步写进程代理时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-service.ts',
    function: 'getSetupState',
    ticket: 'av-enhance-setup',
    reason: '同步读取音视频增强插件当前安装态快照供渲染层查询',
    removalCondition: '当安装态查询改为异步 DAO 代理时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-service.ts',
    function: 'reconcileOnStartup',
    ticket: 'av-enhance-setup',
    reason: '应用启动对账阶段同步恢复音视频增强插件安装与待删除状态',
    removalCondition: '当启动对账流程迁移至后台异步队列时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-service.ts',
    function: 'runInstallPipeline',
    ticket: 'av-enhance-setup',
    reason: '安装流水线关键状态跃迁点同步落库并校验暂存目录存在性',
    removalCondition: '当安装流水线状态持久化迁移至异步队列时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-service.ts',
    function: 'runUninstallPipeline',
    ticket: 'av-enhance-setup',
    reason: '卸载流水线关键状态跃迁点同步落库并探测目标目录存在性',
    removalCondition: '当卸载流水线迁移至异步队列时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-service.ts',
    function: 'cleanStaleStagingDirs',
    ticket: 'av-enhance-setup',
    reason: '安装前同步检查过期暂存目录存在性以防残留文件干扰',
    removalCondition: '当暂存目录清理改为纯 fs.promises 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-service.ts',
    function: 'computeVerifiedStagingBytes',
    ticket: 'av-enhance-setup',
    reason: '校验暂存产物字节数前同步确认文件存在性',
    removalCondition: '当暂存校验改为纯 fs.promises.stat 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-service.ts',
    function: 'cleanupPartFiles',
    ticket: 'av-enhance-setup',
    reason: '异常退出清理分片临时文件前同步探测目录存在性',
    removalCondition: '当临时分片清理改为纯 fs.promises 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/analysis-queue-service/file-processor/process-local-analysis.ts',
    function: 'processLocalAnalysis',
    ticket: 'v4.1.3-fts-sync',
    reason: '本地分析落库后同步入队 FTS 正文索引同步钩子（仅写内存队列）',
    removalCondition: '当 queueBodyFtsSync 重命名去除 Sync 后缀或迁入写进程时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/analysis-queue-service/file-processor/stage2-tag-and-persist.ts',
    function: 'runStage2TagAndPersist',
    ticket: 'v4.1.3-fts-sync',
    reason: 'Stage 2 标签落库后同步入队 FTS 正文索引同步钩子（仅写内存队列）',
    removalCondition: '当 queueBodyFtsSync 重命名去除 Sync 后缀或迁入写进程时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/ai/av-enhance-setup-service.ts',
    function: 'initModuleStates',
    ticket: 'av-enhance-setup',
    reason:
      'AvEnhanceSetupService 构造期一次性从本地 SQLite DAO 读取 av_embed/av_video 安装与待删状态快照',
    removalCondition: '当 AvEnhanceSetupService 改为显式异步 init() 预热模块状态后移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/analysis-queue-service/analysis-queue-service.ts',
    function: 'start',
    ticket: 'v4.1.3-fts-sync',
    reason: '分析队列启动边界调用 flushFtsSync 触发待同步 FTS 队列冲刷',
    removalCondition: '当 flushFtsSync 全面切换为纯异步 flushFtsSyncAsync 并移除同步入口时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/analysis-queue-service/analysis-queue-service.ts',
    function: 'pause',
    ticket: 'v4.1.3-fts-sync',
    reason: '分析队列暂停边界调用 flushFtsSync 保障已落库文件检索可见性',
    removalCondition: '当 flushFtsSync 全面切换为纯异步 flushFtsSyncAsync 并移除同步入口时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/analysis-queue-service/fts-sync-hooks.ts',
    function: 'writeSidecarAtomic',
    ticket: 'v4.1.3-fts-sync',
    reason:
      '正文 FTS 待同步指纹集合崩溃恢复 sidecar 原子落盘（tmp + rename），避免异常退出丢失待建索引列表',
    removalCondition: '当 FTS 正文待同步队列迁入独立 SQLite 写进程持久表后移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/analysis-queue-service/fts-sync-hooks.ts',
    function: 'removeSidecarBestEffort',
    ticket: 'v4.1.3-fts-sync',
    reason: '正文 FTS 冲刷完成后同步清理本地 sidecar 恢复文件',
    removalCondition: '随 writeSidecarAtomic 迁入独立写进程后一并移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/analysis-queue-service/fts-sync-hooks.ts',
    function: 'flushFtsSyncAsync',
    ticket: 'v4.1.3-fts-sync',
    reason:
      '调用纯内存队列抽空函数 drainPendingTagsSync（无磁盘同步 I/O，仅因 *Sync 命名命中棘轮）',
    removalCondition: '当 drainPendingTagsSync 重命名去除 Sync 后缀时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/analysis-queue-service/fts-sync-hooks.ts',
    function: 'flushFtsSync',
    ticket: 'v4.1.3-fts-sync',
    reason: '同步冲刷 FTS 标签队列并探测正文 FTS sidecar 恢复标记文件',
    removalCondition: '当 FTS 冲刷全面异步化并移除同步入口时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/analysis-queue-service/fts-sync-hooks.ts',
    function: 'runBodyFtsReconcileNow',
    ticket: 'v4.1.3-fts-sync',
    reason: '启动/定时对账时读取正文 FTS 崩溃恢复 sidecar 并补入内存待同步队列',
    removalCondition:
      '当 sidecar 读取改为 fs.promises.readFile 且 queueBodyFtsSync 去除 Sync 后缀时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/database/dao/modular-resource-dao.ts',
    function: 'checkMediaEnhanceBusyGateSync',
    ticket: 'av-enhance-setup',
    reason: 'WeMM 影音增强忙态门禁同步委派到纯 SQLite 查询函数（better-sqlite3 同步契约）',
    removalCondition: '当 ModularResourceDAO 全面迁入独立 DB Worker 异步代理时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/database/dao/modular-resource-dao.ts',
    function: 'registerWeMMMediaEnhanceSlotsTx',
    ticket: 'av-enhance-setup',
    reason: '启动期幂等注册 WeMM av_embed/av_video 槽位，在 better-sqlite3 同步事务内先查后写',
    removalCondition: '当 ModularResourceDAO 全面迁入独立 DB Worker 异步代理时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/analysis-queue-service/analysis-queue-service.ts',
    function: 'onBodyFtsDirty',
    ticket: 'v4.1.3-fts-sync',
    reason: '正文写入脏钩子内同步入队 FTS 指纹（仅写内存队列，无磁盘同步 I/O）',
    removalCondition: '当 queueBodyFtsSync 重命名去除 Sync 后缀或迁入写进程时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/analysis-queue-service/analysis-queue-service.ts',
    function: 'onBeforeCloseFlushFts',
    ticket: 'v4.1.3-fts-sync',
    reason: '数据库关闭/切换前同步钩子内触发 flushFtsSync 落盘待同步 FTS 队列',
    removalCondition: '当数据库关闭前钩子全面支持异步排空并移除同步 flushFtsSync 时移除'
  },
  {
    file: 'apps/desktop/src/electron/runtime-services/database/database-service/init.ts',
    function: 'ensureInitialized',
    ticket: 'v4.1.3-db-init',
    reason: '数据库初始化阶段调用 isActivationEstablishedSync 读取内存/轻量激活状态门禁标志',
    removalCondition: '当激活态查询改为异步状态快照注入 DatabaseService 时移除'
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
