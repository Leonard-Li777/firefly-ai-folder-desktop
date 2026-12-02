# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: golden-path.spec.ts >> Release 生产安装包 E2E 黄金主链路验证 >> 02. 欢迎向导与系统初始化检查 (Onboarding Check)
- Location: pro/tests/e2e/release-pkg/suites/golden-path.spec.ts:138:7

# Error details

```
Test timeout of 300000ms exceeded.
```

```
Error: expect(locator).toBeVisible() failed

Locator:  locator('#root, body, main').first()
Expected: visible
Received: undefined

Call log:
  - Expect "toBeVisible" with timeout 20000ms
  - waiting for locator('#root, body, main').first()

```

# Test source

```ts
  86  |       console.log('[E2E Teardown] 正在将原始 userData/logs 复制备份到测试报告归档目录...')
  87  |       ReleaseAppLauncher.saveLogsToReport(userDataDir, reportLogsDir)
  88  |       ReleaseAppLauncher.saveLogsToReport(userDataDir, reportsDir)
  89  |       ReleaseAppLauncher.saveLogsToReport(userDataDir, reportHtmlDir)
  90  |     } catch (err) {
  91  |       console.warn('[E2E Teardown] 保存日志到报告目录异常:', err)
  92  |     }
  93  | 
  94  |     console.log('==================== [E2E TEARDOWN COMPLETED] ====================\n')
  95  |   })
  96  | 
  97  |   test('01. 生产包启动与主窗口渲染健康检查', async () => {
  98  |     console.log('--- [Step 01] 检查应用窗口状态与基本 DOM 渲染 ---')
  99  |     expect(app).toBeDefined()
  100 |     page = await app.getPage()
  101 |     expect(page).toBeDefined()
  102 | 
  103 |     await page.waitForLoadState('domcontentloaded').catch(() => {})
  104 |     await new Promise(r => setTimeout(r, 1500))
  105 | 
  106 |     const title = await page.title().catch(() => '')
  107 |     const url = page.url()
  108 |     console.log(`[Step 01] 当前页面 URL: ${url}, 标题: ${title}`)
  109 | 
  110 |     expect(url).toBeTruthy()
  111 | 
  112 |     // 验证 window.electronAPI 正常注入
  113 |     const hasElectronAPI = await page.evaluate(() => {
  114 |       return typeof (window as any).electronAPI !== 'undefined'
  115 |     })
  116 |     console.log(`[Step 01] window.electronAPI 存在性: ${hasElectronAPI}`)
  117 |     expect(hasElectronAPI).toBe(true)
  118 | 
  119 |     // 获取并打印测试机完整硬件信息与 fastfetch 诊断数据 (诊断 GPU unknown 原因)
  120 |     const hardwareInfo = await page.evaluate(async () => {
  121 |       const api = (window as any).electronAPI
  122 |       if (!api || !api.getHardwareInfo) return null
  123 |       try {
  124 |         return await api.getHardwareInfo()
  125 |       } catch (e) {
  126 |         return { error: String(e) }
  127 |       }
  128 |     })
  129 |     console.log('\n🖥️ [Step 01 硬件检测诊断] 测试机硬件与 fastfetch 检测结果:')
  130 |     console.log(JSON.stringify(hardwareInfo, null, 2), '\n')
  131 | 
  132 |     // 截图保存阶段健康状态
  133 |     await page
  134 |       .screenshot({ path: path.join(__dirname, '../reports/html/step-01-healthy-launch.png') })
  135 |       .catch(() => {})
  136 |   })
  137 | 
  138 |   test('02. 欢迎向导与系统初始化检查 (Onboarding Check)', async () => {
  139 |     console.log('--- [Step 02] 检查欢迎向导或首屏配置 ---')
  140 |     page = await app.getPage()
  141 |     await new Promise(r => setTimeout(r, 1500))
  142 | 
  143 |     // 检查是否存在向导/语言选择或配置引导蒙层（兼容中文与国际版英文）
  144 |     const wizardVisible = await page
  145 |       .locator(
  146 |         '[role="radiogroup"], button:has-text("继续"), button:has-text("开始使用"), button:has-text("下一步"), button:has-text("Continue"), button:has-text("Get Started"), button:has-text("Next")'
  147 |       )
  148 |       .first()
  149 |       .isVisible({ timeout: 5000 })
  150 |       .catch(() => false)
  151 | 
  152 |     if (wizardVisible) {
  153 |       console.log('[Step 02] 发现欢迎向导界面，正在完成初始配置交互...')
  154 | 
  155 |       // 尝试选择中文或默认语言
  156 |       const zhOption = page
  157 |         .locator(
  158 |           'label:has-text("简体中文"), label:has-text("English"), input[value="zh-CN"], input[value="en-US"]'
  159 |         )
  160 |         .first()
  161 |       if (await zhOption.isVisible().catch(() => false)) {
  162 |         await zhOption.click().catch(() => {})
  163 |         await new Promise(r => setTimeout(r, 500))
  164 |       }
  165 | 
  166 |       // 点击“继续”或“开始”
  167 |       const nextBtn = page
  168 |         .locator(
  169 |           'button:has-text("继续"), button:has-text("下一步"), button:has-text("开始使用"), button:has-text("Continue"), button:has-text("Next"), button:has-text("Get Started")'
  170 |         )
  171 |         .first()
  172 |       if (await nextBtn.isVisible().catch(() => false)) {
  173 |         await nextBtn.click().catch(() => {})
  174 |       }
  175 |     } else {
  176 |       console.log('[Step 02] 无向导蒙层或已直接进入主界面。')
  177 |     }
  178 | 
  179 |     // 给页面初始化与授权探测预留稳定时间
  180 |     await new Promise(r => setTimeout(r, 4000))
  181 |     page = await app.getPage()
  182 |     await page.waitForLoadState('domcontentloaded').catch(() => {})
  183 | 
  184 |     // 断言主应用界面容器已挂载
  185 |     const rootElement = page.locator('#root, body, main').first()
> 186 |     await expect(rootElement).toBeVisible({ timeout: 20000 })
      |                               ^ Error: expect(locator).toBeVisible() failed
  187 |     await page
  188 |       .screenshot({ path: path.join(__dirname, '../reports/html/step-02-main-ready.png') })
  189 |       .catch(() => {})
  190 |   })
  191 | 
  192 |   test('03. 挂载测试快照工作区 (Mount Golden Workspace)', async () => {
  193 |     console.log(`--- [Step 03] 挂载测试快照工作区: ${workspaceDir} ---`)
  194 |     page = await app.getPage()
  195 |     await page.waitForLoadState('domcontentloaded').catch(() => {})
  196 | 
  197 |     // 通过 electronAPI 添加工作目录、设置当前工作区并触发同步
  198 |     await page.evaluate(async wsPath => {
  199 |       const api = (window as any).electronAPI
  200 |       if (!api) throw new Error('electronAPI 未定义')
  201 | 
  202 |       // 1. 添加工作区
  203 |       if (typeof api.addWorkspaceDirectory === 'function') {
  204 |         await api.addWorkspaceDirectory({
  205 |           name: 'SPEEDY-Golden-Workspace',
  206 |           path: wsPath,
  207 |           type: 'SPEEDY'
  208 |         })
  209 |       }
  210 | 
  211 |       // 2. 切换当前工作区
  212 |       if (typeof api.setCurrentWorkspaceDirectory === 'function') {
  213 |         await api.setCurrentWorkspaceDirectory(wsPath)
  214 |       }
  215 | 
  216 |       // 3. 广播前端更新事件
  217 |       window.dispatchEvent(new CustomEvent('workspace-directories-updated'))
  218 |     }, workspaceDir)
  219 | 
  220 |     // 等待 UI 响应并刷新工作区
  221 |     await new Promise(r => setTimeout(r, 3500))
  222 |     page = await app.getPage()
  223 | 
  224 |     // 验证工作区列表已成功记录（支持慢 IO 异步写入短轮询）
  225 |     let directories: any[] = []
  226 |     for (let attempt = 0; attempt < 10; attempt++) {
  227 |       directories = await page.evaluate(async () => {
  228 |         const api = (window as any).electronAPI
  229 |         return api && typeof api.getAllWorkspaceDirectories === 'function'
  230 |           ? await api.getAllWorkspaceDirectories()
  231 |           : []
  232 |       })
  233 |       if (directories.length >= 1) break
  234 |       await new Promise(r => setTimeout(r, 600))
  235 |     }
  236 | 
  237 |     console.log(`[Step 03] 当前已挂载工作区数量: ${directories.length}`)
  238 |     expect(directories.length).toBeGreaterThanOrEqual(1)
  239 | 
  240 |     const currentDir = directories.find(
  241 |       (d: any) => d.path === workspaceDir || d.path.toLowerCase() === workspaceDir.toLowerCase()
  242 |     )
  243 |     expect(currentDir).toBeDefined()
  244 | 
  245 |     await page
  246 |       .screenshot({ path: path.join(__dirname, '../reports/html/step-03-workspace-mounted.png') })
  247 |       .catch(() => {})
  248 |   })
  249 | 
  250 |   test('04. 文件探测与列表/详情展示 (File Explorer & Details Panel)', async () => {
  251 |     console.log('--- [Step 04] 验证文件列表展示与详情面板交互 ---')
  252 |     page = await app.getPage()
  253 | 
  254 |     // 主动触发目录读取并获取快照内的文件结构
  255 |     const dirContent = await page.evaluate(async wsPath => {
  256 |       const api = (window as any).electronAPI
  257 |       if (api && typeof api.readDirectory === 'function') {
  258 |         return await api.readDirectory(wsPath)
  259 |       }
  260 |       return { files: [], directories: [] }
  261 |     }, workspaceDir)
  262 | 
  263 |     const scannedFiles = dirContent.files || []
  264 |     const scannedDirs = dirContent.directories || []
  265 |     console.log(
  266 |       `[Step 04] 后端扫描到的文件数: ${scannedFiles.length}, 子目录数: ${scannedDirs.length}`
  267 |     )
  268 | 
  269 |     // 验证扫描到的文件数不为 0
  270 |     expect(scannedFiles.length + scannedDirs.length).toBeGreaterThan(0)
  271 |     console.log(`[Step 04] 文件名样本: ${scannedFiles.map((f: any) => f.name).join(', ')}`)
  272 | 
  273 |     // 等待 UI 渲染
  274 |     await new Promise(r => setTimeout(r, 2000))
  275 | 
  276 |     // 检查页面渲染的文件元素或文件名文本
  277 |     const fileElements = page.locator(
  278 |       'div:has-text("成都市"), div:has-text("项目模块"), span:has-text("通知"), span:has-text("需求"), [class*="truncate"], tbody tr, [class*="card"]'
  279 |     )
  280 |     const domFileCount = await fileElements.count().catch(() => 0)
  281 |     console.log(`[Step 04] 页面匹配到的文件相关 DOM 元素数量: ${domFileCount}`)
  282 | 
  283 |     // 验证页面至少能匹配到主工作区与文件相关元素
  284 |     expect(domFileCount).toBeGreaterThan(0)
  285 | 
  286 |     // 尝试点击第一个文件项以唤起详情交互
```