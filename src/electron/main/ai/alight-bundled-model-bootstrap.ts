// @oss-thin-shell: 萤核千寻（search_free）内置模型校验薄转发壳，核心 Trust-Ready 与流式 SHA-256 实现归属 Pro 私仓 @pro/ai/alight-bundled-model-bootstrap
export type {
  BundledReadyFileEntry,
  BundledReadyMarker,
  BundledModelManifest,
  TrustReadyVerifyMode,
  TrustReadyVerifyResult,
  BundledModelBootstrapResult
} from '@pro/ai/alight-bundled-model-bootstrap'

export {
  verifyBundledSharedResourceTrustReady,
  bootstrapAlightBundledModel
} from '@pro/ai/alight-bundled-model-bootstrap'
