; ── ProgramData 路径解析（内置 NSIS 3.04 没有 $COMMONAPPDATA / $PROGRAMSDATA）──
; electron-builder 调用 makensis 时把 warning 视为致命错误（warning 6000 会直接中断打包），
; 因此严禁直接引用未定义的内置变量；统一从系统环境变量 ProgramData 解析，
; 缺失时回落 $WINDIR\..\ProgramData（ProgramData 恒与 %WINDIR% 同盘）。
!macro ffCommonAppDataDir outVar
    ClearErrors
    ReadEnvStr ${outVar} "ProgramData"
    IfErrors 0 +2
        StrCpy ${outVar} "$WINDIR\..\ProgramData"
!macroend

; ── 结束所有可能占用安装目录或用户数据目录的应用/引擎进程 ──
!macro ffKillAppProcesses
    ${nsProcess::KillProcess} "firefly-ai-engine.exe" $R0
    ${nsProcess::KillProcess} "firefly-ai-folder_v4.exe" $R0
    ${nsProcess::KillProcess} "firefly-ai-folder_v4_cn.exe" $R0
    ${nsProcess::KillProcess} "firefly-ai-folder_v4_intl.exe" $R0
    ${nsProcess::KillProcess} "firefly-ai-folder-cn.exe" $R0
    ${nsProcess::KillProcess} "firefly-ai-folder-intl.exe" $R0
    ${nsProcess::KillProcess} "firefly-ai-folder.exe" $R0
    ${nsProcess::KillProcess} "Firefly-AI-Folder-CN.exe" $R0
    ${nsProcess::KillProcess} "Firefly-AI-Folder-INTL.exe" $R0
    ${nsProcess::KillProcess} "firefly-omni.exe" $R1
    ${nsProcess::KillProcess} "llama-server.exe" $R2
    ${nsProcess::KillProcess} "llamafile.exe" $R3
    ${nsProcess::KillProcess} "fastfetch.exe" $R4
    ${nsProcess::KillProcess} "ffmpeg.exe" $R5
    ${nsProcess::KillProcess} "llama-model-download.exe" $R6
    Sleep 500
!macroend

; ── 从完整离线安装包文件名解析区域标记（EdgeOne 回源重写 -cn / -intl 轻量闭环）──
; 触发条件：仅非覆盖升级（!isUpdated）且安装目录尚无既有 app_env.json / .region_cn（不覆盖在线引导器或存量配置）。
; 匹配规则（大小写不敏感，兼容浏览器重复下载追加的 " (1)" / "(1)" 后缀）：
;   - 含 "-cn" 且紧邻 ".", " ", "(" 或结尾 -> 写入 app_env.json ({"region": "cn"}) 与 .region_cn
;   - 含 "-intl" 且紧邻 ".", " ", "(" 或结尾 -> 写入 app_env.json ({"region": "intl"})
;   - 未命中（如 GitHub Release 无后缀母包或改名转发包）-> 不写任何文件，交由 ADR-0083 启动后双区兜底
!macro ffWriteRegionFromExeFilename
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    Push $R6
    Push $R7
    Push $R9

    ${ifNot} ${isUpdated}
        ${unless} ${FileExists} "$INSTDIR\app_env.json"
            ${unless} ${FileExists} "$INSTDIR\.region_cn"
                StrCpy $R9 ""
                StrLen $R6 $EXEFILE
                StrCpy $R5 0
                ${while} $R5 < $R6
                    ; 优先检查 5 字符 "-intl"
                    StrCpy $R4 $EXEFILE 5 $R5
                    ${if} $R4 == "-intl"
                        IntOp $R2 $R5 + 5
                        StrCpy $R3 $EXEFILE 1 $R2
                        ${if} $R3 == "."
                        ${orif} $R3 == " "
                        ${orif} $R3 == "("
                        ${orif} $R3 == ""
                            StrCpy $R9 "intl"
                            ${break}
                        ${endif}
                    ${endif}
                    ; 再检查 3 字符 "-cn"
                    StrCpy $R4 $EXEFILE 3 $R5
                    ${if} $R4 == "-cn"
                        IntOp $R2 $R5 + 3
                        StrCpy $R3 $EXEFILE 1 $R2
                        ${if} $R3 == "."
                        ${orif} $R3 == " "
                        ${orif} $R3 == "("
                        ${orif} $R3 == ""
                            StrCpy $R9 "cn"
                            ${break}
                        ${endif}
                    ${endif}
                    IntOp $R5 $R5 + 1
                ${endwhile}

                ${if} $R9 == "cn"
                    ClearErrors
                    FileOpen $R7 "$INSTDIR\app_env.json" w
                    ${unless} ${Errors}
                        FileWrite $R7 '{"region": "cn"}'
                        ${if} ${Errors}
                            FileClose $R7
                            Delete "$INSTDIR\app_env.json"
                            DetailPrint "RegionSeed: 写入 app_env.json 失败，已清理残片并交由 ADR-0083 兜底"
                        ${else}
                            FileClose $R7
                            ClearErrors
                            FileOpen $R7 "$INSTDIR\.region_cn" w
                            ${unless} ${Errors}
                                FileWrite $R7 "1"
                                ${if} ${Errors}
                                    FileClose $R7
                                    Delete "$INSTDIR\.region_cn"
                                    DetailPrint "RegionSeed: 写入 .region_cn 失败"
                                ${else}
                                    FileClose $R7
                                ${endif}
                            ${else}
                                DetailPrint "RegionSeed: 打开 .region_cn 失败"
                            ${endunless}
                        ${endif}
                    ${else}
                        DetailPrint "RegionSeed: 打开 app_env.json 失败，交由 ADR-0083 兜底"
                    ${endunless}
                    ClearErrors
                ${elseif} $R9 == "intl"
                    ClearErrors
                    FileOpen $R7 "$INSTDIR\app_env.json" w
                    ${unless} ${Errors}
                        FileWrite $R7 '{"region": "intl"}'
                        ${if} ${Errors}
                            FileClose $R7
                            Delete "$INSTDIR\app_env.json"
                            DetailPrint "RegionSeed: 写入 app_env.json 失败，已清理残片并交由 ADR-0083 兜底"
                        ${else}
                            FileClose $R7
                        ${endif}
                    ${else}
                        DetailPrint "RegionSeed: 打开 app_env.json 失败，交由 ADR-0083 兜底"
                    ${endunless}
                    ClearErrors
                ${endif}
            ${endunless}
        ${endunless}
    ${endif}

    Pop $R9
    Pop $R7
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
!macroend

; ── 三态区域解析（对齐 worktree-env.ts 与快捷方式命名判定）──
; 1) 存在 .region_cn 哨兵 -> "cn"
; 2) 存在 app_env.json -> 读取首行内容，含 "cn" 判 "cn"，否则判 "intl"
; 3) 两者均不存在（直接运行完整通用母包）-> 按安装程序系统语言判定（2052 简体中文 -> "cn"，其余 -> "intl"）
!macro ffResolveRegion outVar
    ${if} ${FileExists} "$INSTDIR\.region_cn"
        StrCpy ${outVar} "cn"
    ${elseif} ${FileExists} "$INSTDIR\app_env.json"
        StrCpy ${outVar} "intl"
        ClearErrors
        FileOpen $R7 "$INSTDIR\app_env.json" r
        ${unless} ${Errors}
            ${do}
                ClearErrors
                FileRead $R7 $R8
                ${if} ${Errors}
                    ${exitdo}
                ${endif}
                StrLen $R6 $R8
                StrCpy $R5 0
                ${while} $R5 < $R6
                    StrCpy $R4 $R8 4 $R5
                    ${if} $R4 == '"cn"'
                        StrCpy ${outVar} "cn"
                        ${break}
                    ${endif}
                    IntOp $R5 $R5 + 1
                ${endwhile}
                ${if} ${outVar} == "cn"
                    ${exitdo}
                ${endif}
            ${loop}
            FileClose $R7
        ${endunless}
        ClearErrors
    ${elseif} $LANGUAGE == 2052
        StrCpy ${outVar} "cn"
    ${else}
        StrCpy ${outVar} "intl"
    ${endif}
!macroend

; 卸载时清理数据目录
!macro customRemoveFiles
    ; 卸载前先结束主程序与托管引擎/子进程，避免文件句柄占用导致 RMDir /r 静默失败
    !insertmacro ffKillAppProcesses

    ; 仅在真正卸载（非覆盖升级 isUpdated）时清理用户数据目录，防止自动更新/覆盖安装误清用户数据
    ${ifNot} ${isUpdated}
        ; 用户级数据目录位于 %APPDATA% / %LOCALAPPDATA% 下；perMachine 安装时本宏运行在 all 上下文，
        ; $APPDATA 会解析成 C:\ProgramData，必须先切回 current，否则用户数据永远删不到。
        ${if} $installMode == "all"
            SetShellVarContext current
        ${endif}

        ; 单一通用母包统一用户数据与更新缓存目录（Spec §2.1 / ADR-0083，严格位于 ${ifNot} ${isUpdated} 守卫内）
        RMDir /r "$APPDATA\firefly-ai-folder_v4"
        RMDir /r "$LOCALAPPDATA\firefly-ai-folder_v4-updater"

        ; 历史分包双目录兼容清理：真卸载时一并清理旧版 CN/INTL 残留，避免单边漏清
        RMDir /r "$APPDATA\firefly-ai-folder_v4_cn"
        RMDir /r "$APPDATA\firefly-ai-folder-cn"
        RMDir /r "$LOCALAPPDATA\firefly-ai-folder_v4_cn-updater"
        RMDir /r "$APPDATA\firefly-ai-folder_v4_intl"
        RMDir /r "$APPDATA\firefly-ai-folder-intl"
        RMDir /r "$LOCALAPPDATA\firefly-ai-folder_v4_intl-updater"

        ; 同步清理随包托管的萤核 AI 引擎用户数据目录与 WebView 本地缓存
        ; （与 apps/firefly-ai-engine/scripts/clear-user-data.cjs 保持一致）
        RMDir /r "$APPDATA\com.firefly.ai-engine"
        RMDir /r "$LOCALAPPDATA\com.firefly.ai-engine"
        ClearErrors

        ; 恢复 all 上下文：下面的公共快捷方式（$SMPROGRAMS/$DESKTOP）与 ProgramData 副本清理依赖 all
        ${if} $installMode == "all"
            SetShellVarContext all
        ${endif}
    ${endif}
    ; 覆盖升级（isUpdated）时先备份区域标记文件，避免引导器写入的 .region_cn / app_env.json 被卸载流程清空
    ${if} ${isUpdated}
        IfFileExists "$INSTDIR\.region_cn" 0 +2
            CopyFiles /SILENT "$INSTDIR\.region_cn" "$PLUGINSDIR\.region_cn"
        IfFileExists "$INSTDIR\app_env.json" 0 +2
            CopyFiles /SILENT "$INSTDIR\app_env.json" "$PLUGINSDIR\app_env.json"
    ${endif}
    Delete "$INSTDIR\.region_cn"
    Delete "$INSTDIR\app_env.json"
    ; 清理用户根目录下的 llamafile GPU 驱动
    Delete "$PROFILE\ggml-cuda.dll"
    Delete "$PROFILE\ggml-rocm.dll"
    Delete "$PROFILE\ggml-vulkan.dll"

    ; 清理 resources 目录下的所有子目录
    RMDir /r "$INSTDIR\resources\bin"
    RMDir /r "$INSTDIR\resources\models"
    RMDir /r "$INSTDIR\resources\configs"
    RMDir /r "$INSTDIR\resources\fileDimension"
    RMDir /r "$INSTDIR\resources\.VirtualDirectory"
    RMDir /r "$INSTDIR\resources\stubs"
    RMDir /r "$INSTDIR\resources\model"
    RMDir /r "$INSTDIR\resources\app.asar.unpacked"

    ; 删除 resources 下的文件
    Delete "$INSTDIR\resources\app.asar"

    ; 清理根目录下的 DLL 文件（Electron 运行时依赖）
    Delete "$INSTDIR\d3dcompiler_47.dll"
    Delete "$INSTDIR\dxcompiler.dll"
    Delete "$INSTDIR\dxil.dll"
    Delete "$INSTDIR\ffmpeg.dll"
    Delete "$INSTDIR\libEGL.dll"
    Delete "$INSTDIR\libGLESv2.dll"
    Delete "$INSTDIR\vk_swiftshader.dll"
    Delete "$INSTDIR\vulkan-1.dll"

    ; 删除可能创建的快捷方式
    Delete "$SMPROGRAMS\萤核智能文件夹.lnk"
    Delete "$DESKTOP\萤核智能文件夹.lnk"
    Delete "$SMPROGRAMS\Firefly AI Folder.lnk"
    Delete "$DESKTOP\Firefly AI Folder.lnk"
    Delete "$SMPROGRAMS\Firefly AI folder.lnk"
    Delete "$DESKTOP\Firefly AI folder.lnk"

    ; 删除主程序可执行文件（兼容多种命名格式）
    Delete "$INSTDIR\firefly-ai-folder_v4.exe"
    Delete "$INSTDIR\firefly-ai-folder-cn.exe"
    Delete "$INSTDIR\firefly-ai-folder-intl.exe"
    Delete "$INSTDIR\firefly-ai-folder.exe"
    Delete "$INSTDIR\Firefly-AI-Folder-CN.exe"
    Delete "$INSTDIR\Firefly-AI-Folder-INTL.exe"
    Delete "$INSTDIR\Uninstall firefly-ai-folder.exe"
    Delete "$INSTDIR\uninstall.exe"
    Delete "$INSTDIR\Uninstall.exe"

    ; 删除其他可能的 Electron 文件
    Delete "$INSTDIR\LICENSE"
    Delete "$INSTDIR\LICENSES.chromium.html"
    Delete "$INSTDIR\version"

    ; 尝试删除整个安装目录（递归删除所有剩余内容）
    RMDir /r "$INSTDIR"

    ; 覆盖升级（isUpdated）时恢复区域标记文件，供随后的 customInstall 准确识别区域
    ${if} ${isUpdated}
        CreateDirectory "$INSTDIR"
        IfFileExists "$PLUGINSDIR\.region_cn" 0 +2
            CopyFiles /SILENT "$PLUGINSDIR\.region_cn" "$INSTDIR\.region_cn"
        IfFileExists "$PLUGINSDIR\app_env.json" 0 +2
            CopyFiles /SILENT "$PLUGINSDIR\app_env.json" "$INSTDIR\app_env.json"
    ${endif}

    ; ── 卸载时清理 ProgramData 共享副本（P0-2 · A1 B 路径）───────────────
    ; 仅清本产品目录，不动用户级 installer.exe（由各用户自行管理）
    ClearErrors
    !insertmacro ffCommonAppDataDir $0
    RMDir /r "$0\firefly-ai-folder\installer"
    RMDir "$0\firefly-ai-folder"
    ClearErrors
!macroend

; 安装前检测 VC++ Redistributable 并关闭正在运行的应用
!macro customInit
    !insertmacro ffKillAppProcesses

    ; 如果是静默更新安装模式 (/S)，直接跳过交互式 VC++ 弹窗，防止安装挂死
    IfSilent done 0

    ; 检测 VC++ 运行库 (MSVCP140.dll) 是否已安装
    ; 先检查 System32 (64位系统上64位DLL实际在 SysWOW64 中，但 System32 的 Sysnative 重定向也指向原生64位)
    IfFileExists "$WINDIR\System32\MSVCP140.dll" done
    IfFileExists "$WINDIR\SysWOW64\MSVCP140.dll" done
    ; 如果在 Program Files 下运行（x64 安装程序），System32 实际指向 Sysnative
    IfFileExists "$WINDIR\Sysnative\MSVCP140.dll" done

    ; VC++ 2015-2022 未找到，提示用户安装
    MessageBox MB_YESNO|MB_ICONINFORMATION \
        "检测到缺少 Microsoft Visual C++ Redistributable for Visual Studio 2015-2022。$\r$\n$\r$\nAI 引擎 (llama-server) 需要此运行库才能启动。$\r$\n$\r$\n是否立即下载并安装？" \
        IDYES downloadVC IDNO abortInstall

    downloadVC:
        NSISdl::download /TIMEOUT=30000 \
            "https://aka.ms/vs/17/release/vc_redist.x64.exe" \
            "$TEMP\vc_redist.x64.exe"
        Pop $R0
        StrCmp $R0 "success" installVC downloadFailed

    downloadFailed:
        MessageBox MB_ICONSTOP "下载失败 (错误: $R0)。$\r$\n请手动安装后重新运行安装程序。$\r$\nhttps://aka.ms/vs/17/release/vc_redist.x64.exe"
        Abort

    installVC:
        ExecWait '"$TEMP\vc_redist.x64.exe" /install /quiet /norestart' $R1
        ; 重新检查 DLL 是否安装成功
        IfFileExists "$WINDIR\System32\MSVCP140.dll" done
        IfFileExists "$WINDIR\SysWOW64\MSVCP140.dll" done
        ; 安装后仍有问题，提示用户重启
        MessageBox MB_ICONSTOP "VC++ Redistributable 安装完成，但系统未能检测到运行库。$\r$\n请重启计算机后重新运行安装程序。"
        Abort

    abortInstall:
        Abort

    done:
!macroend

; 安装后写入语言选择记录
!macro customInstall
    ; perMachine 安装默认处于 all 上下文，写用户级 %APPDATA% 前先切回 current
    ${if} $installMode == "all"
        SetShellVarContext current
    ${endif}
    ; 单一通用母包统一写入 %APPDATA%\firefly-ai-folder_v4\installer_language.txt
    CreateDirectory "$APPDATA\firefly-ai-folder_v4"
    FileOpen $0 "$APPDATA\firefly-ai-folder_v4\installer_language.txt" w
    FileWrite $0 "$LANGUAGE"
    FileClose $0
    ClearErrors
    ${if} $installMode == "all"
        SetShellVarContext all
    ${endif}

    ; ── 差分基线播种（P0-2 · A1 裁决 B 路径）─────────────────────────────
    ; perMachine:true 提权上下文下，electron-builder 模板把 $EXEPATH 播种到提权账户的
    ;   $LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}，多用户场景路径错配（Spec F-7/EXT-ISS-A1）。
    ; B 路径：安装器只负责把本次安装包副本写入【ProgramData 共享只读缓存】与【INSTDIR 版本化副本】，
    ;   两者父目录默认继承 Users 读 ACL，无需 AccessControl 插件；
    ;   真正的用户级 installer.exe 播种由客户端 installer-baseline-seeder.ts 在普通用户上下文完成。
    ; $EXEPATH = 本次运行的安装器本体（即完整安装包），${VERSION} = appInfo.version。
    ClearErrors
    !insertmacro ffCommonAppDataDir $1
    CreateDirectory "$1\firefly-ai-folder\installer"
    IfFileExists "$1\firefly-ai-folder\installer\installer-${VERSION}.exe" 0 +2
        Delete "$1\firefly-ai-folder\installer\installer-${VERSION}.exe"
    CopyFiles /SILENT "$EXEPATH" "$1\firefly-ai-folder\installer\installer-${VERSION}.exe"
    IfErrors 0 seedInstDirCopy
        ; 严禁静默降级：ProgramData 副本写失败须留痕（DetailPrint 在 assisted 安装界面可见；
        ;   不阻断安装，差分届时退化为全量下载，客户端 seeder 会 logger.warn 上报 no-source-candidate）
        DetailPrint "BaselineSeeder: ProgramData 副本写入失败 installer-${VERSION}.exe"
        ClearErrors
    seedInstDirCopy:
    ; INSTDIR 版本化副本（客户端 seeder 的回退来源）
    ClearErrors
    CreateDirectory "$INSTDIR\installer"
    IfFileExists "$INSTDIR\installer\installer-${VERSION}.exe" 0 +2
        Delete "$INSTDIR\installer\installer-${VERSION}.exe"
    CopyFiles /SILENT "$EXEPATH" "$INSTDIR\installer\installer-${VERSION}.exe"
    IfErrors 0 +2
        ClearErrors
    SetOutPath "$INSTDIR"

    ; 若通过 EdgeOne 回源重写下载了带 -cn / -intl 后缀的 Windows 完整离线母包，先写入 app_env.json
    ; （须在 ffResolveRegion 之前执行，确保快捷方式名称与客户端首启区域判定一致）
    !insertmacro ffWriteRegionFromExeFilename

    ; 复用三态区域解析宏判定快捷方式显示名称，避免与用户数据目录区域判定漂移
    !insertmacro ffResolveRegion $R9
    ${if} $R9 == "cn"
        StrCpy $R0 "萤核智能文件夹"
        StrCpy $R1 "Firefly AI Folder"
    ${else}
        StrCpy $R0 "Firefly AI Folder"
        StrCpy $R1 "萤核智能文件夹"
    ${endif}

    ; 清理另一语言及旧大小写残留快捷方式，防止中英文快捷方式并存
        Delete "$SMPROGRAMS\$R1.lnk"
        Delete "$DESKTOP\$R1.lnk"
        Delete "$SMPROGRAMS\Firefly AI folder.lnk"
        Delete "$DESKTOP\Firefly AI folder.lnk"
        ; 优先创建指向统一母包 firefly-ai-folder.exe 的快捷方式，若不存在则回退兼容旧版可执行文件名
        IfFileExists "$INSTDIR\firefly-ai-folder.exe" 0 checkLegacyExe
        CreateShortCut "$SMPROGRAMS\$R0.lnk" "$INSTDIR\firefly-ai-folder.exe"
        CreateShortCut "$DESKTOP\$R0.lnk" "$INSTDIR\firefly-ai-folder.exe"
        Goto doneCreate

    checkLegacyExe:
        IfFileExists "$INSTDIR\firefly-ai-folder-cn.exe" legacyCN
        IfFileExists "$INSTDIR\firefly-ai-folder-intl.exe" legacyINTL
        Goto doneCreate
    legacyCN:
        CreateShortCut "$SMPROGRAMS\萤核智能文件夹.lnk" "$INSTDIR\firefly-ai-folder-cn.exe"
        CreateShortCut "$DESKTOP\萤核智能文件夹.lnk" "$INSTDIR\firefly-ai-folder-cn.exe"
        Goto doneCreate
    legacyINTL:
        Delete "$SMPROGRAMS\Firefly AI folder.lnk"
        Delete "$DESKTOP\Firefly AI folder.lnk"
        CreateShortCut "$SMPROGRAMS\Firefly AI Folder.lnk" "$INSTDIR\firefly-ai-folder-intl.exe"
        CreateShortCut "$DESKTOP\Firefly AI Folder.lnk" "$INSTDIR\firefly-ai-folder-intl.exe"
        Goto doneCreate

    doneCreate:

    ; 按区域覆写 64 位卸载注册表 DisplayName，对齐国内软著名称（萤核智能文件夹）与国际品牌名（Firefly AI Folder）
    ; 使用 SetRegView 64 精准写入 64 位视图（避免落入 WOW6432Node），写完立即恢复视图防止污染后续宏
    SetRegView 64
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayName" "$R0"
    SetRegView lastused
!macroend
