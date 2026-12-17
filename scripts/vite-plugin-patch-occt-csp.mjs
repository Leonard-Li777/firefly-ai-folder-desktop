import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'

export const OCCT_CSP_PATCH_MARKER = '/* ff-occt-csp-patched:v1 */'

const CRAFT_INVOKER_ORIGINAL =
  'function craftInvokerFunction(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc,isAsync){var argCount=argTypes.length;if(argCount<2){throwBindingError("argTypes array size mismatch! Must at least get return value and \'this\' types!")}var isClassMethodFunc=argTypes[1]!==null&&classType!==null;var needsDestructorStack=usesDestructorStack(argTypes);var returns=argTypes[0].name!=="void";var closureArgs=[humanName,throwBindingError,cppInvokerFunc,cppTargetFunc,runDestructors,argTypes[0],argTypes[1]];for(var i=0;i<argCount-2;++i){closureArgs.push(argTypes[i+2])}if(!needsDestructorStack){for(var i=isClassMethodFunc?1:2;i<argTypes.length;++i){if(argTypes[i].destructorFunction!==null){closureArgs.push(argTypes[i].destructorFunction)}}}let[args,invokerFnBody]=createJsInvoker(argTypes,isClassMethodFunc,returns,isAsync);args.push(invokerFnBody);var invokerFn=newFunc(Function,args)(...closureArgs);return createNamedFunction(humanName,invokerFn)}'

const CRAFT_INVOKER_PATCHED =
  'function craftInvokerFunction(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc,isAsync){var argCount=argTypes.length;if(argCount<2){throwBindingError("argTypes array size mismatch! Must at least get return value and \'this\' types!")}var isClassMethodFunc=argTypes[1]!==null&&classType!==null;var needsDestructorStack=usesDestructorStack(argTypes);var returns=argTypes[0].name!=="void";var retType=argTypes[0];var classParam=argTypes[1];var paramTypes=argTypes.slice(2);var paramCount=paramTypes.length;var invokerFn=function(...jsArgs){var destructors=needsDestructorStack?[]:null;var wiredArgs=[cppTargetFunc];var thisWired;if(isClassMethodFunc){thisWired=classParam["toWireType"](destructors,this);wiredArgs.push(thisWired)}for(var i=0;i<paramCount;++i){wiredArgs.push(paramTypes[i]["toWireType"](destructors,jsArgs[i]))}var rv=cppInvokerFunc(...wiredArgs);if(needsDestructorStack){runDestructors(destructors)}else{if(isClassMethodFunc&&classParam.destructorFunction!==null){classParam.destructorFunction(thisWired)}var wiredOffset=isClassMethodFunc?2:1;for(var i=0;i<paramCount;++i){if(paramTypes[i].destructorFunction!==null){paramTypes[i].destructorFunction(wiredArgs[wiredOffset+i])}}}if(returns){return retType["fromWireType"](rv)}};return createNamedFunction(humanName,invokerFn)}'

const EMVAL_METHOD_CALLER_ORIGINAL =
  'var __emval_get_method_caller=(argCount,argTypes,kind)=>{var types=emval_lookupTypes(argCount,argTypes);var retType=types.shift();argCount--;var functionBody=`return function (obj, func, destructorsRef, args) {\\n`;var offset=0;var argsList=[];if(kind===0){argsList.push("obj")}var params=["retType"];var args=[retType];for(var i=0;i<argCount;++i){argsList.push("arg"+i);params.push("argType"+i);args.push(types[i]);functionBody+=`  var arg${i} = argType${i}.readValueFromPointer(args${offset?"+"+offset:""});\\n`;offset+=types[i].argPackAdvance}var invoker=kind===1?"new func":"func.call";functionBody+=`  var rv = ${invoker}(${argsList.join(", ")});\\n`;if(!retType.isVoid){params.push("emval_returnValue");args.push(emval_returnValue);functionBody+="  return emval_returnValue(retType, destructorsRef, rv);\\n"}functionBody+="};\\n";params.push(functionBody);var invokerFunction=newFunc(Function,params)(...args);var functionName=`methodCaller<(${types.map(t=>t.name).join(", ")}) => ${retType.name}>`;return emval_addMethodCaller(createNamedFunction(functionName,invokerFunction))};'

const EMVAL_METHOD_CALLER_BRACKET_ORIGINAL = EMVAL_METHOD_CALLER_ORIGINAL.replace(
  'types[i].argPackAdvance',
  'types[i]["argPackAdvance"]'
)

const EMVAL_METHOD_CALLER_PATCHED =
  'var __emval_get_method_caller=(argCount,argTypes,kind)=>{var types=emval_lookupTypes(argCount,argTypes);var retType=types.shift();argCount--;var offsets=new Array(argCount);var offset=0;for(var i=0;i<argCount;++i){offsets[i]=offset;offset+=types[i].argPackAdvance}var invokerFunction=function(obj,func,destructorsRef,args){var callArgs=new Array(argCount);for(var i=0;i<argCount;++i){callArgs[i]=types[i].readValueFromPointer(args+offsets[i])}var rv=kind===0?func.apply(obj,callArgs):kind===1?Reflect.construct(func,callArgs):func.call(...callArgs);if(!retType.isVoid){return emval_returnValue(retType,destructorsRef,rv)}};var functionName=`methodCaller<(${types.map(t=>t.name).join(", ")}) => ${retType.name}>`;return emval_addMethodCaller(createNamedFunction(functionName,invokerFunction))};'

const EMVAL_GET_GLOBAL_ORIGINAL =
  'var emval_get_global=()=>{if(typeof globalThis=="object"){return globalThis}return function(){return Function}()("return this")()};'

const EMVAL_GET_GLOBAL_PATCHED =
  'var emval_get_global=()=>{if(typeof globalThis=="object"){return globalThis}return typeof self=="object"?self:typeof global=="object"?global:undefined};'

const DYNAMIC_GLOBAL_FALLBACK_PATTERN = 'Function}()("return this")'

/**
 * Patch Emscripten embind dynamic code-generation calls (`newFunc(Function, ...)`)
 * inside `occt-import-js.js` into static closure invokers equivalent to
 * `-sDYNAMIC_EXECUTION=0`, so STEP/IGES parsing works under strict CSP without
 * `'unsafe-eval'`.
 *
 * @param {string} source
 * @returns {{ code: string, patched: boolean, alreadyPatched: boolean }}
 */
export function patchOcctImportJsSource(source) {
  if (typeof source !== 'string') {
    throw new TypeError('[patch-occt-csp] source must be a string')
  }

  const hasDynamicInvoker = source.includes('newFunc(Function,')
  const hasDynamicGlobal = source.includes(DYNAMIC_GLOBAL_FALLBACK_PATTERN)

  if (source.includes(OCCT_CSP_PATCH_MARKER)) {
    if (hasDynamicInvoker || hasDynamicGlobal) {
      throw new Error(
        '[patch-occt-csp] Patched marker present but dynamic Function execution still exists'
      )
    }
    return { code: source, patched: false, alreadyPatched: true }
  }

  if (!hasDynamicInvoker && !hasDynamicGlobal) {
    return { code: source, patched: false, alreadyPatched: false }
  }

  let next = source
  if (hasDynamicInvoker) {
    if (!next.includes(CRAFT_INVOKER_ORIGINAL)) {
      throw new Error(
        '[patch-occt-csp] Upstream occt-import-js.js format changed: craftInvokerFunction signature not found'
      )
    }
    next = next.replace(CRAFT_INVOKER_ORIGINAL, () => CRAFT_INVOKER_PATCHED)

    if (next.includes(EMVAL_METHOD_CALLER_ORIGINAL)) {
      next = next.replace(EMVAL_METHOD_CALLER_ORIGINAL, () => EMVAL_METHOD_CALLER_PATCHED)
    } else if (next.includes(EMVAL_METHOD_CALLER_BRACKET_ORIGINAL)) {
      next = next.replace(EMVAL_METHOD_CALLER_BRACKET_ORIGINAL, () => EMVAL_METHOD_CALLER_PATCHED)
    } else {
      throw new Error(
        '[patch-occt-csp] Upstream occt-import-js.js format changed: __emval_get_method_caller signature not found'
      )
    }
  }

  if (hasDynamicGlobal) {
    if (!next.includes(EMVAL_GET_GLOBAL_ORIGINAL)) {
      throw new Error(
        '[patch-occt-csp] Upstream occt-import-js.js format changed: emval_get_global signature not found'
      )
    }
    next = next.replace(EMVAL_GET_GLOBAL_ORIGINAL, () => EMVAL_GET_GLOBAL_PATCHED)
  }

  if (next.includes('newFunc(Function,') || next.includes(DYNAMIC_GLOBAL_FALLBACK_PATTERN)) {
    throw new Error(
      '[patch-occt-csp] Residual dynamic Function execution detected after patching occt-import-js.js'
    )
  }

  return {
    code: `${OCCT_CSP_PATCH_MARKER}\n${next}`,
    patched: true,
    alreadyPatched: false
  }
}

/**
 * Patch `occt-import-js.js` in-place on disk if it exists.
 *
 * @param {string} filePath
 * @returns {{ exists: boolean, patched: boolean, alreadyPatched: boolean }}
 */
export function patchOcctFileOnDisk(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, patched: false, alreadyPatched: false }
  }
  const raw = fs.readFileSync(filePath, 'utf8')
  const result = patchOcctImportJsSource(raw)
  if (result.patched) {
    fs.writeFileSync(filePath, result.code, 'utf8')
  }
  return {
    exists: true,
    patched: result.patched,
    alreadyPatched: result.alreadyPatched
  }
}

/**
 * Resolve `occt-import-js.js` (and sibling `.wasm`) across pnpm strict hoisting
 * layouts (`@file-viewer/assets-model`, `@file-viewer/renderer-3d`, direct dep).
 *
 * @param {string} [publicDir]
 * @returns {{ jsPath: string, wasmPath: string } | null}
 */
export function resolveOcctAssetPaths(publicDir) {
  const req = createRequire(import.meta.url)

  const candidates = []
  if (publicDir) {
    candidates.push(path.join(publicDir, 'file-viewer', 'wasm', 'model', 'occt-import-js.js'))
  }

  for (const pkgEntry of [
    '@file-viewer/assets-model/package.json',
    '@file-viewer/renderer-3d/package.json'
  ]) {
    try {
      const pkgPath = req.resolve(pkgEntry)
      const pkgDir = path.dirname(pkgPath)
      candidates.push(path.join(pkgDir, 'dist', 'occt-import-js.js'))
      candidates.push(path.join(pkgDir, 'occt-import-js.js'))
      try {
        const nestedReq = createRequire(pkgPath)
        candidates.push(nestedReq.resolve('occt-import-js/dist/occt-import-js.js'))
      } catch {
        // ignore nested resolution miss
      }
    } catch {
      // ignore package miss
    }
  }

  try {
    candidates.push(req.resolve('occt-import-js/dist/occt-import-js.js'))
  } catch {
    // ignore direct resolution miss
  }

  for (const jsPath of candidates) {
    if (fs.existsSync(jsPath)) {
      const wasmPath = path.join(path.dirname(jsPath), 'occt-import-js.wasm')
      return { jsPath, wasmPath }
    }
  }
  return null
}

/**
 * Vite plugin ensuring `file-viewer/wasm/model/occt-import-js.js` is always
 * served (dev) and emitted (build) without `new Function` / `eval`.
 *
 * @param {{ publicDir: string, outViewerDir: string }} options
 */
export function patchOcctCspPlugin({ publicDir, outViewerDir }) {
  const publicOcctPath = path.join(publicDir, 'file-viewer', 'wasm', 'model', 'occt-import-js.js')
  const outOcctPath = path.join(outViewerDir, 'wasm', 'model', 'occt-import-js.js')
  let cached = { filePath: '', mtimeMs: -1, size: -1, code: '' }

  return {
    name: 'ff-patch-occt-csp',
    enforce: 'pre',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return next()
        }
        const pathname = (req.url || '').split('?')[0]
        if (!pathname.endsWith('/file-viewer/wasm/model/occt-import-js.js')) {
          return next()
        }
        const resolved = fs.existsSync(publicOcctPath)
          ? { jsPath: publicOcctPath }
          : resolveOcctAssetPaths(publicDir)
        const targetPath = resolved?.jsPath
        if (!targetPath || !fs.existsSync(targetPath)) {
          return next()
        }
        try {
          const stat = fs.statSync(targetPath)
          if (
            cached.filePath !== targetPath ||
            cached.mtimeMs !== stat.mtimeMs ||
            cached.size !== stat.size
          ) {
            const raw = fs.readFileSync(targetPath, 'utf8')
            const { code } = patchOcctImportJsSource(raw)
            cached = { filePath: targetPath, mtimeMs: stat.mtimeMs, size: stat.size, code }
          }
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
          res.setHeader('Cache-Control', 'no-cache')
          if (req.method === 'HEAD') {
            res.end()
          } else {
            res.end(cached.code)
          }
        } catch (err) {
          next(err)
        }
      })
    },
    closeBundle: {
      order: 'post',
      sequential: true,
      handler() {
        if (!fs.existsSync(outViewerDir)) return
        const result = patchOcctFileOnDisk(outOcctPath)
        if (!result.exists) {
          throw new Error(
            `[patch-occt-csp] Expected build artifact not found at ${outOcctPath}; refusing to ship unverified OCCT bundle`
          )
        }
      }
    }
  }
}
