// 自动生成（pro/scripts/make-installers.js）：为 electron-installer-* / @electron/asar / electron-packager 定向改写 glob 解析
const Module = require('module')
const fs = require('fs')
const entry = process.env.FF_MAKER_GLOB_ENTRY
const GLOB7_CALLERS = ['electron-installer-', '@electron/asar', 'electron-packager']
const needsGlob7 = p => {
  if (typeof p !== 'string') return false
  const norm = p.replace(/\\/g, '/')
  return GLOB7_CALLERS.some(k => norm.indexOf(k) !== -1)
}
if (entry && fs.existsSync(entry)) {
  const orig = Module._resolveFilename
  if (!orig.__ffMakerGlobHook) {
    const patched = function (request, parent, isMain, options) {
      const fromLegacyGlob =
        (parent && needsGlob7(parent.filename)) ||
        (options && Array.isArray(options.paths) && options.paths.some(needsGlob7))
      if (request === 'glob' && fromLegacyGlob) {
        return entry
      }
      return orig.call(this, request, parent, isMain, options)
    }
    patched.__ffMakerGlobHook = true
    Module._resolveFilename = patched
  }
  const origLoad = Module._load
  if (!origLoad.__ffMakerGlobHook) {
    const patchedLoad = function (request, parent, isMain) {
      if (request === 'glob' && parent && needsGlob7(parent.filename)) {
        return origLoad.call(this, entry, parent, isMain)
      }
      return origLoad.call(this, request, parent, isMain)
    }
    patchedLoad.__ffMakerGlobHook = true
    Module._load = patchedLoad
  }
}
