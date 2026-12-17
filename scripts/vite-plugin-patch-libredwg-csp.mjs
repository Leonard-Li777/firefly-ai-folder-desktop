import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'

export const LIBREDWG_CSP_PATCH_MARKER = '/* ff-libredwg-csp-patched:v1 */'

const CREATE_JS_INVOKER_AND_CRAFT_ORIGINAL =
  'function createJsInvoker(argTypes,isClassMethodFunc,returns,isAsync){var needsDestructorStack=usesDestructorStack(argTypes);var argCount=argTypes.length-2;var argsList=[];var argsListWired=["fn"];if(isClassMethodFunc){argsListWired.push("thisWired")}for(var i=0;i<argCount;++i){argsList.push(`arg${i}`);argsListWired.push(`arg${i}Wired`)}argsList=argsList.join(",");argsListWired=argsListWired.join(",");var invokerFnBody=`return function (${argsList}) {\\n`;if(needsDestructorStack){invokerFnBody+="var destructors = [];\\n"}var dtorStack=needsDestructorStack?"destructors":"null";var args1=["humanName","throwBindingError","invoker","fn","runDestructors","fromRetWire","toClassParamWire"];if(isClassMethodFunc){invokerFnBody+=`var thisWired = toClassParamWire(${dtorStack}, this);\\n`}for(var i=0;i<argCount;++i){var argName=`toArg${i}Wire`;invokerFnBody+=`var arg${i}Wired = ${argName}(${dtorStack}, arg${i});\\n`;args1.push(argName)}invokerFnBody+=(returns||isAsync?"var rv = ":"")+`invoker(${argsListWired});\\n`;if(needsDestructorStack){invokerFnBody+="runDestructors(destructors);\\n"}else{for(var i=isClassMethodFunc?1:2;i<argTypes.length;++i){var paramName=i===1?"thisWired":"arg"+(i-2)+"Wired";if(argTypes[i].destructorFunction!==null){invokerFnBody+=`${paramName}_dtor(${paramName});\\n`;args1.push(`${paramName}_dtor`)}}}if(returns){invokerFnBody+="var ret = fromRetWire(rv);\\n"+"return ret;\\n"}else{}invokerFnBody+="}\\n";return new Function(args1,invokerFnBody)}function craftInvokerFunction(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc,isAsync){var argCount=argTypes.length;if(argCount<2){throwBindingError("argTypes array size mismatch! Must at least get return value and \'this\' types!")}var isClassMethodFunc=argTypes[1]!==null&&classType!==null;var needsDestructorStack=usesDestructorStack(argTypes);var returns=!argTypes[0].isVoid;var retType=argTypes[0];var instType=argTypes[1];var closureArgs=[humanName,throwBindingError,cppInvokerFunc,cppTargetFunc,runDestructors,retType.fromWireType.bind(retType),instType?.toWireType.bind(instType)];for(var i=2;i<argCount;++i){var argType=argTypes[i];closureArgs.push(argType.toWireType.bind(argType))}if(!needsDestructorStack){for(var i=isClassMethodFunc?1:2;i<argTypes.length;++i){if(argTypes[i].destructorFunction!==null){closureArgs.push(argTypes[i].destructorFunction)}}}let invokerFactory=createJsInvoker(argTypes,isClassMethodFunc,returns,isAsync);var invokerFn=invokerFactory(...closureArgs);return createNamedFunction(humanName,invokerFn)}'

const CREATE_JS_INVOKER_AND_CRAFT_PATCHED =
  'function craftInvokerFunction(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc,isAsync){var argCount=argTypes.length;if(argCount<2){throwBindingError("argTypes array size mismatch! Must at least get return value and \'this\' types!")}var isClassMethodFunc=argTypes[1]!==null&&classType!==null;var needsDestructorStack=usesDestructorStack(argTypes);var returns=!argTypes[0].isVoid;var retType=argTypes[0];var instType=argTypes[1];var paramTypes=argTypes.slice(2);var paramCount=paramTypes.length;var invokerFn=function(...jsArgs){var destructors=needsDestructorStack?[]:null;var wiredArgs=[cppTargetFunc];var thisWired;if(isClassMethodFunc){thisWired=instType.toWireType(destructors,this);wiredArgs.push(thisWired)}for(var i=0;i<paramCount;++i){wiredArgs.push(paramTypes[i].toWireType(destructors,jsArgs[i]))}var rv=cppInvokerFunc(...wiredArgs);if(needsDestructorStack){runDestructors(destructors)}else{if(isClassMethodFunc&&instType.destructorFunction!==null){instType.destructorFunction(thisWired)}var wiredOffset=isClassMethodFunc?2:1;for(var i=0;i<paramCount;++i){if(paramTypes[i].destructorFunction!==null){paramTypes[i].destructorFunction(wiredArgs[wiredOffset+i])}}}if(returns){return retType.fromWireType(rv)}};return createNamedFunction(humanName,invokerFn)}'

const EMVAL_CREATE_INVOKER_ORIGINAL =
  'var __emval_create_invoker=function(argCount,argTypesPtr,kind){argTypesPtr>>>=0;var GenericWireTypeSize=8;var[retType,...argTypes]=emval_lookupTypes(argCount,argTypesPtr);var toReturnWire=retType.toWireType.bind(retType);var argFromPtr=argTypes.map(type=>type.readValueFromPointer.bind(type));argCount--;var captures={toValue:Emval.toValue};var args=argFromPtr.map((argFromPtr,i)=>{var captureName=`argFromPtr${i}`;captures[captureName]=argFromPtr;return`${captureName}(args${i?"+"+i*GenericWireTypeSize:""})`});var functionBody;switch(kind){case 0:functionBody="toValue(handle)";break;case 2:functionBody="new (toValue(handle))";break;case 3:functionBody="";break;case 1:captures["getStringOrSymbol"]=getStringOrSymbol;functionBody="toValue(handle)[getStringOrSymbol(methodName)]";break}functionBody+=`(${args})`;if(!retType.isVoid){captures["toReturnWire"]=toReturnWire;captures["emval_returnValue"]=emval_returnValue;functionBody=`return emval_returnValue(toReturnWire, destructorsRef, ${functionBody})`}functionBody=`return function (handle, methodName, destructorsRef, args) {\\n${functionBody}\\n}`;var invokerFunction=new Function(Object.keys(captures),functionBody)(...Object.values(captures));var functionName=`methodCaller<(${argTypes.map(t=>t.name)}) => ${retType.name}>`;return emval_addMethodCaller(createNamedFunction(functionName,invokerFunction))};'

const EMVAL_CREATE_INVOKER_PATCHED =
  'var __emval_create_invoker=function(argCount,argTypesPtr,kind){argTypesPtr>>>=0;var GenericWireTypeSize=8;var[retType,...argTypes]=emval_lookupTypes(argCount,argTypesPtr);var toReturnWire=retType.toWireType.bind(retType);var argFromPtr=argTypes.map(type=>type.readValueFromPointer.bind(type));argCount--;var invokerFunction=function(handle,methodName,destructorsRef,args){var callArgs=new Array(argCount);for(var i=0;i<argCount;++i){callArgs[i]=argFromPtr[i](args+i*GenericWireTypeSize)}var rv;switch(kind){case 0:rv=Emval.toValue(handle)(...callArgs);break;case 2:rv=Reflect.construct(Emval.toValue(handle),callArgs);break;case 3:rv=callArgs.length?callArgs[callArgs.length-1]:undefined;break;case 1:rv=Emval.toValue(handle)[getStringOrSymbol(methodName)](...callArgs);break}if(!retType.isVoid){return emval_returnValue(toReturnWire,destructorsRef,rv)}};var functionName=`methodCaller<(${argTypes.map(t=>t.name)}) => ${retType.name}>`;return emval_addMethodCaller(createNamedFunction(functionName,invokerFunction))};'

const DYNAMIC_FUNCTION_RE = /\bnew\s+Function\s*\(/

/**
 * 将 `libredwg-web.js` 中 Emscripten Embind 的两处动态代码生成（`new Function(...)`）
 * 替换为等价静态闭包调用器（等效 `-sDYNAMIC_EXECUTION=0`），使 DWG 预览在严格 CSP
 * （`script-src 'self' 'wasm-unsafe-eval'`，不含 `'unsafe-eval'`）下正常工作。
 *
 * @param {string} source
 * @returns {{ code: string, patched: boolean, alreadyPatched: boolean }}
 */
export function patchLibredwgJsSource(source) {
  if (typeof source !== 'string') {
    throw new TypeError('[patch-libredwg-csp] source must be a string')
  }

  const hasDynamicFunction = DYNAMIC_FUNCTION_RE.test(source)

  if (source.includes(LIBREDWG_CSP_PATCH_MARKER)) {
    if (hasDynamicFunction) {
      throw new Error(
        '[patch-libredwg-csp] Patched marker present but dynamic Function execution still exists'
      )
    }
    return { code: source, patched: false, alreadyPatched: true }
  }

  if (!hasDynamicFunction) {
    return { code: source, patched: false, alreadyPatched: false }
  }

  let next = source
  if (!next.includes(CREATE_JS_INVOKER_AND_CRAFT_ORIGINAL)) {
    throw new Error(
      '[patch-libredwg-csp] Upstream libredwg-web.js format changed: createJsInvoker/craftInvokerFunction signature not found'
    )
  }
  next = next.replace(
    CREATE_JS_INVOKER_AND_CRAFT_ORIGINAL,
    () => CREATE_JS_INVOKER_AND_CRAFT_PATCHED
  )

  if (!next.includes(EMVAL_CREATE_INVOKER_ORIGINAL)) {
    throw new Error(
      '[patch-libredwg-csp] Upstream libredwg-web.js format changed: __emval_create_invoker signature not found'
    )
  }
  next = next.replace(EMVAL_CREATE_INVOKER_ORIGINAL, () => EMVAL_CREATE_INVOKER_PATCHED)

  if (DYNAMIC_FUNCTION_RE.test(next)) {
    throw new Error(
      '[patch-libredwg-csp] Residual dynamic Function execution detected after patching libredwg-web.js'
    )
  }

  return {
    code: `${LIBREDWG_CSP_PATCH_MARKER}\n${next}`,
    patched: true,
    alreadyPatched: false
  }
}

/**
 * 原地对磁盘上的 `libredwg-web.js` 应用 CSP 安全补丁。
 *
 * @param {string} filePath
 * @returns {{ exists: boolean, patched: boolean, alreadyPatched: boolean }}
 */
export function patchLibredwgFileOnDisk(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, patched: false, alreadyPatched: false }
  }
  const raw = fs.readFileSync(filePath, 'utf8')
  const result = patchLibredwgJsSource(raw)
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
 * 在 pnpm 严格隔离布局下解析 `libredwg-web.js` 路径。
 *
 * @param {string} [publicDir]
 * @returns {{ jsPath: string, wasmPath: string } | null}
 */
export function resolveLibredwgAssetPaths(publicDir) {
  const req = createRequire(import.meta.url)

  const candidates = []
  if (publicDir) {
    candidates.push(path.join(publicDir, 'file-viewer', 'wasm', 'cad', 'libredwg-web.js'))
  }

  for (const pkgEntry of [
    '@file-viewer/assets-cad/package.json',
    '@file-viewer/renderer-cad/package.json'
  ]) {
    try {
      const pkgPath = req.resolve(pkgEntry)
      const pkgDir = path.dirname(pkgPath)
      candidates.push(path.join(pkgDir, 'dist', 'libredwg-web.js'))
      candidates.push(path.join(pkgDir, 'libredwg-web.js'))
    } catch {
      // ignore package miss
    }
  }

  for (const jsPath of candidates) {
    if (fs.existsSync(jsPath)) {
      const wasmPath = path.join(path.dirname(jsPath), 'libredwg-web.wasm')
      return { jsPath, wasmPath }
    }
  }
  return null
}

/**
 * Vite 插件：确保开发态与生产态输出的 `file-viewer/wasm/cad/libredwg-web.js`
 * 均不包含 `new Function` / `eval`，兼容严格 CSP。
 *
 * @param {{ publicDir: string, outViewerDir: string }} options
 */
export function patchLibredwgCspPlugin({ publicDir, outViewerDir }) {
  const publicLibredwgPath = path.join(publicDir, 'file-viewer', 'wasm', 'cad', 'libredwg-web.js')
  const outLibredwgPath = path.join(outViewerDir, 'wasm', 'cad', 'libredwg-web.js')
  let cached = { filePath: '', mtimeMs: -1, size: -1, code: '' }

  return {
    name: 'ff-patch-libredwg-csp',
    enforce: 'pre',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return next()
        }
        const pathname = (req.url || '').split('?')[0]
        if (!pathname.endsWith('/file-viewer/wasm/cad/libredwg-web.js')) {
          return next()
        }
        const resolved = fs.existsSync(publicLibredwgPath)
          ? { jsPath: publicLibredwgPath }
          : resolveLibredwgAssetPaths(publicDir)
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
            const { code } = patchLibredwgJsSource(raw)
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
        if (fs.existsSync(outLibredwgPath)) {
          patchLibredwgFileOnDisk(outLibredwgPath)
        }
      }
    }
  }
}
