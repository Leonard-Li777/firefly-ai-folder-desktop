/**
 * 编译期产品形态常量声明（由 electron.vite.config.mts & vitest.config.mts define 注入）
 * - 'full'        ：萤核智能文件夹（完整版）
 * - 'search_free' ：萤核千寻（Firefly Alight 免费离线搜索版）
 */
declare const __FIREFLY_EDITION__: 'full' | 'search_free'
declare const __IS_SEARCH_FREE__: boolean
