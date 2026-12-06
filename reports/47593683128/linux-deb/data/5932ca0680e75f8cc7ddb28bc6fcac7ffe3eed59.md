# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: golden-path.spec.ts >> V4 分支 A：在线安装插件 → 登录页免登 → 工作区文件分析 >> 04. 验证到达登录页（不登录，直接进入工作区分析流程）(online)
- Location: pro/tests/e2e/release-pkg/suites/golden-path.spec.ts:203:9

# Error details

```
Error: 退出欢迎向导后未进入登录页/授权门禁 (body: 萤核智能文件夹 AI 摘要功能已上线! extension 插件中心 settings 设置 minimize fullscreen close folder_open 未选择 arrow_drop_down sync_alt 切换工作区 0 暂无工作目录 共 0 个工作目录 create_new_folder 添加新工作目录 ⭐ rocket_launch add add 添加 极速目录 共享分析数据，极速分析 lock add add 添加 私有目录 分析数据不上云，数据)

expect(received).toBe(expected) // Object.is equality

Expected: true
Received: false
```

# Test source

```ts
  291 |                 (m.install_state === 'active' ||
  292 |                   m.state === 'active' ||
  293 |                   m.id === 'engine_classic_light')
  294 |             ) || installedList.find(isBaseEngine)
  295 |           : null)
  296 | 
  297 |       if (!importedEngine) {
  298 |         return {
  299 |           ok: false,
  300 |           reason: '离线总包导入后未发现核心检索引擎',
  301 |           installedCount: Array.isArray(installedList) ? installedList.length : 0
  302 |         }
  303 |       }
  304 | 
  305 |       const activeEngineId =
  306 |         importedEngine.id === 'engine_classic_light'
  307 |           ? 'engine_classic_light'
  308 |           : 'engine_gemma_unified'
  309 |       const alreadyActive =
  310 |         importedEngine.install_state === 'active' || importedEngine.state === 'active'
  311 |       if (modular.updateState && !alreadyActive) {
  312 |         await modular.updateState(activeEngineId, { active: true })
  313 |       }
  314 | 
  315 |       // 执行与 Step 5 一致的引擎冷启动冒烟自检
  316 |       const profile = activeEngineId.includes('classic') ? 'classic_light' : 'gemma_unified'
  317 |       let smokeRes: any = { success: true }
  318 |       if (modular.smokeTest) {
  319 |         smokeRes = await modular.smokeTest({ profile })
  320 |       }
  321 |       if (!smokeRes?.success) {
  322 |         return {
  323 |           ok: false,
  324 |           reason: `离线引擎冒烟自检失败: ${smokeRes?.error || 'unknown'}`,
  325 |           activeEngineId,
  326 |           smokeRes
  327 |         }
  328 |       }
  329 | 
  330 |       // 与 WelcomeWizard.handleFinish() 对齐，落地向导完成标记
  331 |       await api.updateConfigValue('LANGUAGE_CONFIRMED', true, { preventAutoReload: true })
  332 |       await api.updateConfigValue('IS_FIRST_RUN', false, { preventAutoReload: true })
  333 |       localStorage.setItem('languageConfirmed', 'true')
  334 | 
  335 |       return {
  336 |         ok: true,
  337 |         activeEngineId,
  338 |         installedCount: Array.isArray(installedList) ? installedList.length : 0,
  339 |         smokeRes
  340 |       }
  341 |     },
  342 |     { archivePath: bundlePath }
  343 |   )
  344 | 
  345 |   console.log('[V4-E2E:offline] 离线总包导入与冒烟自检结果:', JSON.stringify(importResult))
  346 |   expect(importResult.ok, importResult.reason || '离线导入失败').toBe(true)
  347 |   await captureScreenshot(page, 'step-05-offline-imported.png')
  348 | 
  349 |   // 4. 刷新主窗口让 App.tsx 执行真实的 resolveWelcomeGateState() 强校验门禁，自然退出欢迎向导进入登录页
  350 |   console.log('[V4-E2E:offline] 刷新渲染层以触发 resolveWelcomeGateState 启动门禁校验...')
  351 |   await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {})
  352 |   await new Promise(r => setTimeout(r, 2500))
  353 |   page = await app.getPage()
  354 |   return page
  355 | }
  356 | 
  357 | /**
  358 |  * 验证已退出欢迎向导并进入登录页（DeviceBindModal 或离线授权门禁 LicenseGateway），不执行登录
  359 |  */
  360 | export async function verifyLoginPageReached(
  361 |   app: ReleaseAppInstance,
  362 |   branchTag: string
  363 | ): Promise<Page> {
  364 |   let page = await app.getPage()
  365 | 
  366 |   // 1. 断言欢迎向导已退出（若门禁未通过会被强锁在 WelcomeWizard）
  367 |   const wizardContainer = page.locator('[data-testid="welcome-wizard-container"]')
  368 |   await expect(wizardContainer).toBeHidden({ timeout: 30000 })
  369 |   console.log(`[V4-E2E:${branchTag}] 欢迎向导已关闭，等待登录页挂载...`)
  370 | 
  371 |   // 2. 等待登录弹窗（CN/INTL 统一使用 data-testid="device-bind-modal"）或授权墙（LicenseGateway）出现
  372 |   const loginGateLocator = page
  373 |     .locator(
  374 |       '[data-testid="device-bind-modal"], [data-testid="region-tabs"], button:has-text("使用企业离线授权码激活"), button:has-text("在线登录"), button:has-text("重试"), button:has-text("Sign in")'
  375 |     )
  376 |     .first()
  377 | 
  378 |   const appeared = await loginGateLocator.isVisible({ timeout: 45000 }).catch(() => false)
  379 |   const gateSnapshot = await page.evaluate(() => {
  380 |     const hasBindModal = Boolean(document.querySelector('[data-testid="device-bind-modal"]'))
  381 |     const hasRegionTabs = Boolean(document.querySelector('[data-testid="region-tabs"]'))
  382 |     const bodyPreview = (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 240)
  383 |     return { hasBindModal, hasRegionTabs, bodyPreview }
  384 |   })
  385 |   console.log(`[V4-E2E:${branchTag}] 登录页探测状态:`, JSON.stringify(gateSnapshot))
  386 |   await captureScreenshot(page, `step-06-login-page-${branchTag}.png`)
  387 | 
  388 |   expect(
  389 |     appeared || gateSnapshot.hasBindModal || gateSnapshot.hasRegionTabs,
  390 |     `退出欢迎向导后未进入登录页/授权门禁 (body: ${gateSnapshot.bodyPreview})`
> 391 |   ).toBe(true)
      |     ^ Error: 退出欢迎向导后未进入登录页/授权门禁 (body: 萤核智能文件夹 AI 摘要功能已上线! extension 插件中心 settings 设置 minimize fullscreen close folder_open 未选择 arrow_drop_down sync_alt 切换工作区 0 暂无工作目录 共 0 个工作目录 create_new_folder 添加新工作目录 ⭐ rocket_launch add add 添加 极速目录 共享分析数据，极速分析 lock add add 添加 私有目录 分析数据不上云，数据)
  392 | 
  393 |   console.log(`[V4-E2E:${branchTag}] ✅ 已确认进入登录页，按测试策略跳过登录直接执行工作区文件分析`)
  394 |   page = await app.getPage()
  395 |   return page
  396 | }
  397 | 
  398 | /**
  399 |  * 免登录直接添加测试工作目录、入队目标样本文件并轮询校验 AI 分析完全成功
  400 |  */
  401 | export async function mountWorkspaceAndVerifyFileAnalysis(
  402 |   app: ReleaseAppInstance,
  403 |   workspaceDir: string,
  404 |   branchTag: string
  405 | ): Promise<void> {
  406 |   let page = await app.getPage()
  407 |   await page.waitForLoadState('domcontentloaded').catch(() => {})
  408 | 
  409 |   // 1. 添加并切换测试工作目录
  410 |   console.log(`[V4-E2E:${branchTag}] 挂载测试工作目录: ${workspaceDir}`)
  411 |   await page.evaluate(
  412 |     async (params: { wsPath: string; wsName: string }) => {
  413 |       const api = (window as any).electronAPI
  414 |       if (!api) throw new Error('electronAPI 未定义')
  415 |       if (typeof api.addWorkspaceDirectory === 'function') {
  416 |         await api.addWorkspaceDirectory({
  417 |           name: params.wsName,
  418 |           path: params.wsPath,
  419 |           type: 'SPEEDY'
  420 |         })
  421 |       }
  422 |       if (typeof api.setCurrentWorkspaceDirectory === 'function') {
  423 |         await api.setCurrentWorkspaceDirectory(params.wsPath)
  424 |       }
  425 |       window.dispatchEvent(new CustomEvent('workspace-directories-updated'))
  426 |     },
  427 |     { wsPath: workspaceDir, wsName: `SPEEDY-V4-${branchTag}` }
  428 |   )
  429 | 
  430 |   await new Promise(r => setTimeout(r, 3000))
  431 |   page = await app.getPage()
  432 | 
  433 |   let directories: any[] = []
  434 |   for (let attempt = 0; attempt < 10; attempt++) {
  435 |     directories = await page.evaluate(async () => {
  436 |       const api = (window as any).electronAPI
  437 |       return api && typeof api.getAllWorkspaceDirectories === 'function'
  438 |         ? await api.getAllWorkspaceDirectories()
  439 |         : []
  440 |     })
  441 |     if (directories.some((d: any) => d.path?.toLowerCase() === workspaceDir.toLowerCase())) break
  442 |     await new Promise(r => setTimeout(r, 600))
  443 |   }
  444 |   console.log(`[V4-E2E:${branchTag}] 当前已挂载工作区数量: ${directories.length}`)
  445 |   expect(
  446 |     directories.some((d: any) => d.path?.toLowerCase() === workspaceDir.toLowerCase()),
  447 |     `测试工作目录未成功挂载: ${workspaceDir}`
  448 |   ).toBe(true)
  449 | 
  450 |   // 2. 验证后端目录扫描有文件
  451 |   const dirContent = await page.evaluate(async wsPath => {
  452 |     const api = (window as any).electronAPI
  453 |     return api && typeof api.readDirectory === 'function'
  454 |       ? await api.readDirectory(wsPath)
  455 |       : { files: [], directories: [] }
  456 |   }, workspaceDir)
  457 |   const scannedFiles = dirContent.files || []
  458 |   const scannedDirs = dirContent.directories || []
  459 |   console.log(
  460 |     `[V4-E2E:${branchTag}] 扫描文件数: ${scannedFiles.length}, 子目录数: ${scannedDirs.length}`
  461 |   )
  462 |   expect(scannedFiles.length + scannedDirs.length).toBeGreaterThan(0)
  463 | 
  464 |   // 3. 确保 AI 服务已初始化就绪
  465 |   const aiInitInfo = await page.evaluate(async () => {
  466 |     const api = (window as any).electronAPI
  467 |     if (!api?.aiService) return { supported: false }
  468 |     const isInit = api.aiService.isInitialized ? await api.aiService.isInitialized() : false
  469 |     if (!isInit && api.aiService.initialize) {
  470 |       await api.aiService.initialize().catch(() => {})
  471 |     }
  472 |     const status = api.aiService.getStatus ? await api.aiService.getStatus() : 'unknown'
  473 |     return { supported: true, isInit, status }
  474 |   })
  475 |   console.log(`[V4-E2E:${branchTag}] AI 服务状态:`, JSON.stringify(aiInitInfo))
  476 | 
  477 |   const aiReadyStart = Date.now()
  478 |   while (Date.now() - aiReadyStart < 60000) {
  479 |     const status = await page
  480 |       .evaluate(async () => {
  481 |         const api = (window as any).electronAPI
  482 |         return api?.aiService?.getStatus ? await api.aiService.getStatus() : 'ready'
  483 |       })
  484 |       .catch(() => 'unknown')
  485 |     if (status === 'idle' || status === 'processing' || status === 'ready') {
  486 |       console.log(
  487 |         `[V4-E2E:${branchTag}] AI 服务已就绪 (${status})，耗时 ${Date.now() - aiReadyStart}ms`
  488 |       )
  489 |       break
  490 |     }
  491 |     await new Promise(r => setTimeout(r, 1500))
```