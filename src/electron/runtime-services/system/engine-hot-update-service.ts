// @win-archive-contract: v1
/**
 * 双引擎独立热更新主进程协调服务 (engine-hot-update-service.ts)
 *
 * 规范依据：docs/specs/engine-hot-update-slot-hydration-and-omni-runtime-hardening-spec.md (v1.4 Frozen)
 * - 持久化 <userData>/hot-engines/state.json（原子写 .fftmp-* + rename，禁落 cwd/tmp，损坏降级）
 * - 抽离通用 ensureAppLocalVcrt 原语与分级伴生自愈 ensureSlotCompanionsReady（CPU ORT major.minor 配对 + DML/DirectML 不可拆）
 * - 同卷短名 .s-* Staging 原子提交（收养复用 / .trash-* / Windows AV 重试 / 启动期 30m 孤儿清扫）
 * - 只读基线自检 verifyBaselineCompanions（活动槽与基线双坏时置 DEGRADED_BASELINE 终态、禁看门狗振荡）
 * - 异步旧槽复检（完成前 override=null；失败摘除 activeSlot 不删目录；成功慢于基线 spawn 时自动 hotSwap 对齐运行态）
 * - 权威 build-identity.json 版本读取（废除 '0.0.0' 回退）、per-engine 单飞去重与 contractFailure/transientFailure 分级负缓存
 */

export * from './engine-hot-update-service/index'
