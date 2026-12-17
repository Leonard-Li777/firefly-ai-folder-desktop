/**
 * TM-10 / D-10 / Perf Spec T3：
 * 纯内部持久化配置键白名单（零重依赖叶子模块，由 `config-orchestrator.ts` 与 `power-hub.ts` 共同消费）。
 *
 * 已核实 `src/renderer` 零引用；严禁将业务可见配置键加入此集合，
 * 且命中此白名单的静默直写通道必须先完成 `unifiedStore` 磁盘持久化（遵守时间回拨完整性红线）。
 */
export const SILENT_INTERNAL_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'LAST_RUN_TIME',
  'LAST_RUN_TIME_HMAC',
  'LAST_SERVER_CONNECT_TIME',
  'LAST_SERVER_CONNECT_TIME_HMAC',
  'CACHE_KEY_DATA',
  'HAS_EVER_LOGGED_IN'
])
