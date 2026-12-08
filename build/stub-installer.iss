; stub-installer.iss - 在线引导安装器模板
;
; 【重要】本模板已从已停止维护的第三方 InnoDownloadPlugin (IDP) 迁移到
; Inno Setup 6.1+ 的原生下载能力（DownloadTemporaryFile），理由是：
;   1. IDP 上游仓库 github.com/mitrichsoftware/innodownloadplugin 已 404，
;      CI 中下载 idp-1.5.1.zip 恒定失败，导致引导器编译步骤中断；
;   2. 原生下载无需随包分发第三方 dll（idp.dll），也没有 ansis/unicode 子目录依赖；
;   3. 原生下载自带 SHA-256 校验能力与代理/重定向支持。
; 【编码注意】本文件必须保持 UTF-8 with BOM 编码，确保 Inno Setup 6 在英文环境 CI Runner 上
; 正确识别中文文案不乱码。
; 下载落地目录为 Setup 的 {tmp}（ExpandConstant('{tmp}')），与旧实现保持一致。
#ifndef APP_REGION
#define APP_REGION "GLOBAL"
#endif

#ifndef SHORTCUT_NAME
#define SHORTCUT_NAME "Firefly AI folder"
#endif

; 构建时回退版本配置（当在线拉取最新版本清单失败时兜底使用）
#ifndef FALLBACK_DOWNLOAD_URL
#define FALLBACK_DOWNLOAD_URL "https://download.iocn.cn/firefly-ai-folder/releases/latest/firefly-ai-folder-setup-full-x64.exe"
#endif

#ifndef FALLBACK_SHA256
#define FALLBACK_SHA256 ""
#endif

; 在线最新版本清单地址 (由 CI 同步发布，用于感知最新版本防 404)
#ifndef MANIFEST_URL
#define MANIFEST_URL "https://download.iocn.cn/firefly-ai-folder/latest-global.ini"
#endif

#define AppName "Firefly AI Folder"
#define AppVersion "4.0.0"
#if LowerCase(APP_REGION) == "cn"
#define AppPublisher "萤核"
#else
#define AppPublisher "Firefly"
#endif
; 母包与清单在临时目录中的落地文件名
#define MOTHER_BASENAME "mother-setup.exe"
#define MANIFEST_BASENAME "latest.ini"

[Setup]
AppId={{eb9b7d8c-2f8a-4d9f-9c8b-3e5f1a2b3c4d}
AppName={#SHORTCUT_NAME}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={autopf}\{#AppName}
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
; 现代高 DPI 向导样式与品牌图标
WizardStyle=modern
SetupIconFile=icon.ico
; 精简向导步骤：保留欢迎页与选盘页，跳过冗余的“准备安装”二次确认页
DisableWelcomePage=no
DisableDirPage=no
DisableReadyPage=yes
DisableProgramGroupPage=yes
; 引导器本身不写入重复的 unins000.exe 与卸载注册表项，卸载完全交由母包 NSIS 统一管理
Uninstallable=no
; 必须要求管理员权限，以契合母包 perMachine 的安装要求
PrivilegesRequired=admin
OutputDir=dist-installers
OutputBaseFilename=Firefly-AI-Folder-Setup-{#APP_REGION}
Compression=lzma2
SolidCompression=yes

#if LowerCase(APP_REGION) == "cn"
; 国内版内置全中文向导文案（直接覆写官方 Default.isl 键位，零外部 .isl 文件依赖，确保 CI 稳定编译）
[Messages]
SetupAppTitle=安装
SetupWindowTitle=安装 - %1
InformationTitle=提示
ConfirmTitle=确认
ErrorTitle=错误
ExitSetupTitle=退出安装
ExitSetupMessage=安装尚未完成。如果现在退出，将不会安装 %1。%n%n您可以稍后重新运行安装程序以完成安装。%n%n确定要退出安装吗？
ButtonBack=< 上一步(&B)
ButtonNext=下一步(&N) >
ButtonInstall=安装(&I)
ButtonOK=确定
ButtonCancel=取消
ButtonYes=是(&Y)
ButtonNo=否(&N)
ButtonFinish=完成(&F)
ButtonBrowse=浏览(&B)...
ButtonWizardBrowse=浏览(&R)...
ButtonNewFolder=新建文件夹(&M)
ClickNext=点击“下一步”继续，或点击“取消”退出安装。
BrowseDialogTitle=选择文件夹
BrowseDialogLabel=请在下方选择一个安装文件夹，然后点击“确定”。
NewFolderName=新建文件夹
WelcomeLabel1=欢迎安装 [name]
WelcomeLabel2=本安装向导将自动为您下载并安装最新版 [name]。%n%n建议先关闭正在运行的旧版本后再继续。
WizardSelectDir=选择安装位置
SelectDirDesc=您希望将 [name] 安装到哪个文件夹？
SelectDirLabel3=[name] 将被安装到以下文件夹中。
SelectDirBrowseLabel=点击“安装”开始下载并安装；如需更换位置，请点击“浏览”。
DiskSpaceGBLabel=至少需要 [gb] GB 可用磁盘空间。
DiskSpaceMBLabel=至少需要 [mb] MB 可用磁盘空间。
WizardInstalling=正在安装
InstallingLabel=正在为您准备并安装 [name]，请稍候…
FinishedHeadingLabel=[name] 安装完成
FinishedLabelNoIcons=[name] 已成功安装到您的电脑。
FinishedLabel=[name] 已成功安装到您的电脑，您也可以随时通过桌面快捷方式启动。
ClickFinish=点击“完成”退出安装向导。

[CustomMessages]
LaunchProgram=立即运行 %1
#endif

[Files]
; 纯在线引导器，不打包主程序实体文件

[Run]
; 安装完成后在完成页提供「运行应用」勾选项（默认勾选），并以原始非提权用户身份启动主程序（避免管理员权限导致拖拽受 UIPI 阻断）
Filename: "{app}\firefly-ai-folder.exe"; Description: "{cm:LaunchProgram,{#StringChange(SHORTCUT_NAME, '&', '&&')}}"; Flags: nowait postinstall skipifsilent skipifdoesntexist runasoriginaluser

[Code]
var
  DownloadPage: TDownloadWizardPage;
  ActualDownloadUrl: String;
  ExpectedSha256: String;

function IsCN(): Boolean;
begin
  Result := LowerCase('{#APP_REGION}') = 'cn';
end;

function MsgText(const CnText, EnText: String): String;
begin
  if IsCN() then
    Result := CnText
  else
    Result := EnText;
end;

// 将字节数格式化为易读的 MB 字符串（纯 Int64 整数运算，避免类型转换问题）
function FormatSizeMB(const Bytes: Int64): String;
var
  Tenths: Int64;
begin
  Tenths := (Bytes * 10) div 1048576;
  Result := Format('%d.%d MB', [Integer(Tenths div 10), Integer(Tenths mod 10)]);
end;

// 弹窗提示失败并提供浏览器直链下载兜底（对齐 Spec §1.2）
procedure PromptFallbackBrowserDownload(const ReasonText: String);
var
  PromptText: String;
  ErrCode: Integer;
begin
  PromptText := ReasonText + #13#10 + #13#10 +
    MsgText(
      '是否立即打开浏览器直接下载完整安装包？',
      'Would you like to open your browser to download the full installer directly?'
    );
  if SuppressibleMsgBox(PromptText, mbCriticalError, MB_YESNO, IDNO) = IDYES then
    ShellExec('open', ActualDownloadUrl, '', '', SW_SHOWNORMAL, ewNoWait, ErrCode);
end;

// 原生下载页进度回调：保持窗口可拖动/最小化/取消，绝不阻塞主消息循环
function OnDownloadProgress(const Url, FileName: String; const Progress, ProgressMax: Int64): Boolean;
var
  Percent: Integer;
begin
  Result := True;
  if CompareText(FileName, '{#MANIFEST_BASENAME}') = 0 then
    exit;

  if ProgressMax > 0 then
  begin
    Percent := Integer(Progress * 100 div ProgressMax);
    DownloadPage.SetText(
      MsgText('正在下载 {#SHORTCUT_NAME} 安装包…', 'Downloading {#SHORTCUT_NAME} installer...'),
      IntToStr(Percent) + '% (' + FormatSizeMB(Progress) + ' / ' + FormatSizeMB(ProgressMax) + ')'
    );
  end
  else
  begin
    DownloadPage.SetText(
      MsgText('正在下载 {#SHORTCUT_NAME} 安装包…', 'Downloading {#SHORTCUT_NAME} installer...'),
      FormatSizeMB(Progress)
    );
  end;
end;

procedure InitializeWizard();
begin
  DownloadPage := CreateDownloadPage(
    MsgText('正在下载安装程序', 'Downloading Installer'),
    MsgText('正在为您下载最新版 {#SHORTCUT_NAME}，下载期间可正常拖动或取消。', 'Downloading the latest {#SHORTCUT_NAME}. You can move the window or cancel at any time.'),
    @OnDownloadProgress
  );
  DownloadPage.ShowBaseNameInsteadOfUrl := True;
end;

// 探测在线清单；命中则覆盖下载地址与期望哈希。整体失败不致命，回退构建期固化配置。
function TryFetchManifest(const UrlWithTimestamp: String): Boolean;
var
  ManifestFile, OnlineUrl, OnlineHash: String;
begin
  Result := False;
  ManifestFile := ExpandConstant('{tmp}\{#MANIFEST_BASENAME}');
  DeleteFile(ManifestFile);

  DownloadPage.Clear;
  DownloadPage.SetText(
    MsgText('正在获取最新版本信息…', 'Checking for the latest version...'),
    ''
  );
  DownloadPage.Add(UrlWithTimestamp, '{#MANIFEST_BASENAME}', '');
  try
    DownloadPage.Download;
  except
    if DownloadPage.AbortedByUser then
      RaiseException('USER_ABORTED');
    Log('在线清单不可达，回退使用构建期固化配置: ' + GetExceptionMessage);
    exit;
  end;

  if not FileExists(ManifestFile) then
  begin
    Log('在线清单未落盘，回退使用构建期固化配置');
    exit;
  end;

  OnlineUrl := GetIniString('Release', 'url', '', ManifestFile);
  OnlineHash := LowerCase(GetIniString('Release', 'sha256', '', ManifestFile));
  if (OnlineUrl <> '') and (OnlineHash <> '') then
  begin
    ActualDownloadUrl := OnlineUrl;
    ExpectedSha256 := OnlineHash;
    Log('命中在线最新发布母包: ' + OnlineUrl + ' (Hash: ' + OnlineHash + ')');
    Result := True;
  end;

  DeleteFile(ManifestFile);
end;

const
  MOVEFILE_REPLACE_EXISTING = $00000001;
  MOVEFILE_WRITE_THROUGH = $00000008;
  STARTF_USESHOWWINDOW = $00000001;
  WAIT_TIMEOUT = $00000102;
  PM_REMOVE = $0001;

type
  TStartupInfo = record
    cb: DWORD;
    lpReserved: DWORD;
    lpDesktop: DWORD;
    lpTitle: DWORD;
    dwX: DWORD;
    dwY: DWORD;
    dwXSize: DWORD;
    dwYSize: DWORD;
    dwXCountChars: DWORD;
    dwYCountChars: DWORD;
    dwFillAttribute: DWORD;
    dwFlags: DWORD;
    wShowWindow: Word;
    cbReserved2: Word;
    lpReserved2: DWORD;
    hStdInput: THandle;
    hStdOutput: THandle;
    hStdError: THandle;
  end;

  TProcessInformation = record
    hProcess: THandle;
    hThread: THandle;
    dwProcessId: DWORD;
    dwThreadId: DWORD;
  end;

  TWinMsg = record
    hwnd: HWND;
    message: UINT;
    wParam: Longint;
    lParam: Longint;
    time: DWORD;
    ptX: Longint;
    ptY: Longint;
  end;

function MoveFileExW(lpExistingFileName, lpNewFileName: string; dwFlags: DWORD): BOOL;
  external 'MoveFileExW@kernel32.dll stdcall';

function CreateProcessW(
  lpApplicationName: DWORD;
  lpCommandLine: String;
  lpProcessAttributes: DWORD;
  lpThreadAttributes: DWORD;
  bInheritHandles: BOOL;
  dwCreationFlags: DWORD;
  lpEnvironment: DWORD;
  lpCurrentDirectory: DWORD;
  var lpStartupInfo: TStartupInfo;
  var lpProcessInformation: TProcessInformation
): BOOL;
  external 'CreateProcessW@kernel32.dll stdcall';

function WaitForSingleObject(hHandle: THandle; dwMilliseconds: DWORD): DWORD;
  external 'WaitForSingleObject@kernel32.dll stdcall';

function GetExitCodeProcess(hProcess: THandle; var lpExitCode: DWORD): BOOL;
  external 'GetExitCodeProcess@kernel32.dll stdcall';

function CloseHandle(hObject: THandle): BOOL;
  external 'CloseHandle@kernel32.dll stdcall';

function PeekMessageW(var lpMsg: TWinMsg; hWnd: HWND; wMsgFilterMin, wMsgFilterMax, wRemoveMsg: UINT): BOOL;
  external 'PeekMessageW@user32.dll stdcall';

function TranslateMessage(const lpMsg: TWinMsg): BOOL;
  external 'TranslateMessage@user32.dll stdcall';

function DispatchMessageW(const lpMsg: TWinMsg): Longint;
  external 'DispatchMessageW@user32.dll stdcall';

procedure PumpWindowMessages();
var
  Msg: TWinMsg;
begin
  while PeekMessageW(Msg, 0, 0, 0, PM_REMOVE) do
  begin
    TranslateMessage(Msg);
    DispatchMessageW(Msg);
  end;
end;

// 非阻塞消息泵方式静默执行子安装程序：避免 Inno Setup 内置 Exec(ewWaitUntilTerminated)
// 禁用主窗口 (WS_DISABLED) 导致用户点击窗口发「啵啵」提示音与界面假死。
function ExecSilentResponsive(const FileName, Params: String; var ResultCode: Integer): Boolean;
var
  SI: TStartupInfo;
  PI: TProcessInformation;
  CmdLine: String;
  ExitCode: DWORD;
begin
  Result := False;
  ResultCode := -1;
  CmdLine := '"' + FileName + '" ' + Params;
  SI.cb := SizeOf(SI);
  SI.dwFlags := STARTF_USESHOWWINDOW;
  SI.wShowWindow := SW_HIDE;

  if not CreateProcessW(0, CmdLine, 0, 0, False, 0, 0, 0, SI, PI) then
  begin
    Log('CreateProcessW 启动母包失败，回退至内置 Exec');
    Result := Exec(FileName, Params, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    exit;
  end;

  try
    while WaitForSingleObject(PI.hProcess, 50) = WAIT_TIMEOUT do
    begin
      PumpWindowMessages();
    end;
    if GetExitCodeProcess(PI.hProcess, ExitCode) then
    begin
      ResultCode := Integer(ExitCode);
      Result := True;
    end;
  finally
    CloseHandle(PI.hThread);
    CloseHandle(PI.hProcess);
  end;
end;

function NormalizedRegion(): String;
begin
  if IsCN() then
    Result := 'cn'
  else
    Result := 'intl';
end;

// 原子写入 app_env.json：先写同目录 .tmp 临时文件再经 Win32 MoveFileExW 原子替换（MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH），
// 绝不先删原文件，并附带 5 次短退避重试抵御杀软短暂句柄扫描。
function WriteAppEnvAtomic(const TargetDir: String): Boolean;
var
  EnvFile, TmpFile, Payload: String;
  Attempt: Integer;
begin
  Result := False;
  EnvFile := AddBackslash(TargetDir) + 'app_env.json';
  TmpFile := AddBackslash(TargetDir) + 'app_env.json.tmp';
  Payload := '{"region": "' + NormalizedRegion() + '"}';
  DeleteFile(TmpFile);
  if not SaveStringToFile(TmpFile, Payload, False) then
  begin
    Log('写入临时文件 app_env.json.tmp 失败: ' + TmpFile);
    exit;
  end;
  for Attempt := 1 to 5 do
  begin
    if MoveFileExW(TmpFile, EnvFile, MOVEFILE_REPLACE_EXISTING or MOVEFILE_WRITE_THROUGH) then
    begin
      Result := True;
      exit;
    end;
    Sleep(50 * Attempt);
  end;
  Log('原子替换 app_env.json 失败（5 次重试耗尽）: ' + TmpFile + ' -> ' + EnvFile);
  DeleteFile(TmpFile);
end;

// 用户在选盘页点击「安装」后，先进入原生可交互的 DownloadPage 完成在线清单探测、母包下载与流式 SHA-256 校验
function NextButtonClick(CurPageID: Integer): Boolean;
var
  DownloadedFile, ManifestUrl, CacheBust, ErrMsg: String;
begin
  Result := True;
  if CurPageID <> wpSelectDir then
    exit;

  ActualDownloadUrl := '{#FALLBACK_DOWNLOAD_URL}';
  ExpectedSha256 := LowerCase('{#FALLBACK_SHA256}');
  CacheBust := GetDateTimeString('yyyymmddhhnnss', #0, #0);
  if Pos('?', '{#MANIFEST_URL}') > 0 then
    ManifestUrl := '{#MANIFEST_URL}' + '&_t=' + CacheBust
  else
    ManifestUrl := '{#MANIFEST_URL}' + '?_t=' + CacheBust;

  DownloadedFile := ExpandConstant('{tmp}\{#MOTHER_BASENAME}');
  DeleteFile(DownloadedFile);

  DownloadPage.Show;
  try
    try
      Log('正在探测最新发布清单: ' + ManifestUrl);
      TryFetchManifest(ManifestUrl);

      DownloadPage.Clear;
      DownloadPage.SetText(
        MsgText('正在连接下载服务器…', 'Connecting to download server...'),
        ''
      );
      // TDownloadWizardPage 原生支持流式下载 + 同步 SHA-256 校验，无需下载后再阻塞 UI 线程二次扫描
      DownloadPage.Add(ActualDownloadUrl, '{#MOTHER_BASENAME}', ExpectedSha256);
      DownloadPage.Download;

      if not FileExists(DownloadedFile) then
      begin
        PromptFallbackBrowserDownload(
          MsgText(
            '安装包未能完整保存到本地，可能被安全软件拦截或磁盘空间不足。',
            'The installer file could not be saved. It may have been blocked by security software or disk space may be low.'
          )
        );
        Result := False;
        exit;
      end;

      Log('母包下载与完整性校验通过: ' + DownloadedFile);
    except
      DeleteFile(DownloadedFile);
      if DownloadPage.AbortedByUser or (GetExceptionMessage = 'USER_ABORTED') then
      begin
        Log('用户主动取消了下载');
        Result := False;
      end
      else
      begin
        ErrMsg := GetExceptionMessage;
        Log('下载或校验失败: ' + ErrMsg + ' | URL: ' + ActualDownloadUrl);
        PromptFallbackBrowserDownload(
          MsgText(
            '安装包下载中断、网络连接异常或文件完整性校验未通过，请检查网络后重试。',
            'The download was interrupted, a network error occurred, or integrity verification failed. Please check your connection and try again.'
          )
        );
        Result := False;
      end;
    end;
  finally
    DownloadPage.Hide;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
  TargetDir, EnvFile, DownloadedFile: String;
begin
  if CurStep = ssInstall then
  begin
    DownloadedFile := ExpandConstant('{tmp}\{#MOTHER_BASENAME}');
    if not FileExists(DownloadedFile) then
    begin
      Log('安装阶段未找到已下载母包: ' + DownloadedFile);
      Abort();
    end;

    TargetDir := ExpandConstant('{app}');
    if not ForceDirectories(TargetDir) then
      Log('创建目标安装目录失败: ' + TargetDir);

    // ⭐ 核心死锁破除：必须在调起母包 Exec 之前原子写入环境标记与哨兵文件！
    // 跨区域覆装（CN -> Global）时必须清除旧 .region_cn 哨兵，避免 installer.nsh 误判为国内版。
    EnvFile := TargetDir + '\app_env.json';
    if not WriteAppEnvAtomic(TargetDir) then
      Log('原子写入 app_env.json 失败: ' + EnvFile);
    if IsCN() then
    begin
      if not SaveStringToFile(TargetDir + '\.region_cn', '1', False) then
        Log('写入 .region_cn 失败: ' + TargetDir + '\.region_cn');
    end
    else
      DeleteFile(TargetDir + '\.region_cn');

    // 调用 electron-builder NSIS 母包静默执行：
    // electron-builder 的 multiUser.nsh 通过 StdUtils.GetParameter 读取 /D 参数并覆写 $INSTDIR；
    // StdUtils.GetParameter 按空格分词，因此路径含空格（如 Program Files）时必须用双引号包裹 /D="..."，
    // 否则会被截断为 F:\Program 导致目标目录为空。
    WizardForm.ProgressGauge.Style := npbstMarquee;
    WizardForm.StatusLabel.Caption := MsgText(
      '正在安装 {#SHORTCUT_NAME}，可能需要十几秒，请稍候…',
      'Installing {#SHORTCUT_NAME}, this may take a moment...'
    );
    PumpWindowMessages();

    if (not ExecSilentResponsive(DownloadedFile, '/S /D="' + TargetDir + '"', ResultCode)) or (ResultCode <> 0) or (not FileExists(AddBackslash(TargetDir) + 'firefly-ai-folder.exe')) then
    begin
      Log('安装程序执行失败或主程序未落地 | ResultCode: ' + IntToStr(ResultCode) + ' | TargetDir: ' + TargetDir);
      DeleteFile(DownloadedFile);
      SuppressibleMsgBox(
        MsgText(
          '安装未能顺利完成（错误码: ' + IntToStr(ResultCode) + '）。请关闭旧版本或安全软件拦截后重试，或换一个磁盘目录安装。',
          'Installation did not complete (error code: ' + IntToStr(ResultCode) + '). Please close any running version or check disk space and try again.'
        ),
        mbError,
        MB_OK,
        IDOK
      );
      Abort();
    end;

    // 覆盖旧版（如 4.0.0）时旧卸载程序可能清空 .region_cn / app_env.json，安装完成后原子补写兜底
    if not WriteAppEnvAtomic(TargetDir) then
      Log('安装后原子补写 app_env.json 失败: ' + EnvFile);
    if IsCN() then
    begin
      if not SaveStringToFile(TargetDir + '\.region_cn', '1', False) then
        Log('安装后补写 .region_cn 失败: ' + TargetDir + '\.region_cn');
    end
    else
      DeleteFile(TargetDir + '\.region_cn');

    // 清理临时安装母包，防止占用 700MB+ 临时磁盘，并将进度条平滑置满
    DeleteFile(DownloadedFile);
    WizardForm.ProgressGauge.Style := npbstNormal;
    WizardForm.ProgressGauge.Max := 1000;
    WizardForm.ProgressGauge.Position := 1000;
    WizardForm.StatusLabel.Caption := MsgText('安装即将完成…', 'Finalizing installation...');
  end;
end;

procedure DeinitializeSetup();
begin
  // 用户中途取消时，确保清理临时下载残片
  if FileExists(ExpandConstant('{tmp}\{#MOTHER_BASENAME}')) then
    DeleteFile(ExpandConstant('{tmp}\{#MOTHER_BASENAME}'));
  if FileExists(ExpandConstant('{tmp}\{#MANIFEST_BASENAME}')) then
    DeleteFile(ExpandConstant('{tmp}\{#MANIFEST_BASENAME}'));
end;
