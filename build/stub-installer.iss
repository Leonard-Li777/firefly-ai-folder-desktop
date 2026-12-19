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

#ifndef APP_VERSION
#define APP_VERSION "4.2.0"
#endif

#define AppName "Firefly AI Folder"
#define AppVersion APP_VERSION
#if LowerCase(APP_REGION) == "cn"
#define AppPublisher "李伦"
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
VersionInfoCompany={#AppPublisher}
VersionInfoCopyright=Copyright (C) 2026 {#AppPublisher}
VersionInfoProductName={#SHORTCUT_NAME}
VersionInfoDescription={#SHORTCUT_NAME} 安装程序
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
  MultiDownloadPage: TOutputProgressWizardPage;
  ActualDownloadUrl: String;
  ExpectedSha256: String;
  ExpectedFileSize: Int64;
  MultiDownloadActive: Boolean;
  MultiDownloadAborted: Boolean;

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
      MsgText('正在下载 {#SHORTCUT_NAME} 安装包… ', 'Downloading {#SHORTCUT_NAME} installer... ') +
      IntToStr(Percent) + '% (' + FormatSizeMB(Progress) + ' / ' + FormatSizeMB(ProgressMax) + ')',
      ''
    );
  end
  else
  begin
    DownloadPage.SetText(
      MsgText('正在下载 {#SHORTCUT_NAME} 安装包… ', 'Downloading {#SHORTCUT_NAME} installer... ') +
      FormatSizeMB(Progress),
      ''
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

  MultiDownloadPage := CreateOutputProgressPage(
    MsgText('正在多线程下载安装程序', 'Downloading Installer'),
    MsgText('正在通过 6 线程动态分片加速下载最新版 {#SHORTCUT_NAME}，下载期间可正常拖动或取消。', 'Downloading the latest {#SHORTCUT_NAME} with 6 parallel chunk streams. You can move the window or cancel at any time.')
  );
end;

// 探测在线清单；命中则覆盖下载地址、期望哈希与文件大小。整体失败不致命，回退构建期固化配置。
function TryFetchManifest(const UrlWithTimestamp: String): Boolean;
var
  ManifestFile, OnlineUrl, OnlineHash, OnlineSizeStr: String;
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
  OnlineSizeStr := GetIniString('Release', 'size', '', ManifestFile);
  if (OnlineUrl <> '') and (OnlineHash <> '') then
  begin
    ActualDownloadUrl := OnlineUrl;
    ExpectedSha256 := OnlineHash;
    ExpectedFileSize := StrToInt64Def(OnlineSizeStr, 0);
    Log('命中在线最新发布母包: ' + OnlineUrl + ' (Hash: ' + OnlineHash + ', Size: ' + IntToStr(ExpectedFileSize) + ')');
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

function TerminateProcess(hProcess: THandle; uExitCode: UINT): BOOL;
  external 'TerminateProcess@kernel32.dll stdcall';

function GetTickCount(): DWORD;
  external 'GetTickCount@kernel32.dll stdcall';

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

// 格式化实时下载速率（KB/s 或 MB/s），纯整数运算避免浮点类型问题
function FormatSpeedMBps(const BytesDelta: Int64; const ElapsedMs: DWORD): String;
var
  KBps, TenthsMB: Int64;
begin
  if (ElapsedMs = 0) or (BytesDelta <= 0) then
  begin
    Result := '0.0 MB/s';
    exit;
  end;
  KBps := (BytesDelta * 1000) div (Int64(ElapsedMs) * 1024);
  if KBps >= 1024 then
  begin
    TenthsMB := (KBps * 10) div 1024;
    Result := Format('%d.%d MB/s', [Integer(TenthsMB div 10), Integer(TenthsMB mod 10)]);
  end
  else
    Result := IntToStr(Integer(KBps)) + ' KB/s';
end;

procedure CleanupChunkFiles(const TmpDir: String);
var
  I: Integer;
  PartPath: String;
begin
  for I := 0 to 63 do
  begin
    PartPath := AddBackslash(TmpDir) + 'mother-chunk-' + IntToStr(I) + '.tmp';
    if FileExists(PartPath) then
      DeleteFile(PartPath);
  end;
end;

procedure CancelButtonClick(CurPageID: Integer; var Cancel, Confirm: Boolean);
begin
  if MultiDownloadActive then
  begin
    MultiDownloadAborted := True;
    Cancel := False;
    Confirm := False;
  end;
end;

function ChunkPartPath(const TmpDir: String; const ChunkIdx: Integer): String;
begin
  Result := AddBackslash(TmpDir) + 'mother-chunk-' + IntToStr(ChunkIdx) + '.tmp';
end;

// 6 线程 × 16 MB 动态小分片并发下载（基于 Windows 10/11 内置 curl.exe + 非阻塞消息泵）：
// - 动态抢片队列消除静态大块分片的“尾部单线程木桶效应”，下载至 90%+ 依然多线程满载；
// - 单分片收紧低速超时（<100 KB/s 持续 10 秒即重连，最多重试 4 次），卡顿仅重下 16 MB；
// - 进度条每 300ms 平滑刷新，速率按 1 秒滑动窗口计算，避免 NTFS 写缓冲导致的 0.0 MB/s 抖动；
// - 任何环境不满足（无 curl.exe / 未知大小 / 分片耗尽）自动无缝回退至原生 TDownloadWizardPage。
function TryMultiThreadDownload(const Url, DestFile, ExpectedHash: String; const TotalSize: Int64): Boolean;
var
  CurlPath, TmpDir, CmdLine, ActualHash, SpeedStr, PartPath: String;
  ChunkStart, ChunkEnd, ChunkExpected: array[0..63] of Int64;
  ChunkState, ChunkRetries: array[0..63] of Integer;
  WorkerChunk: array[0..5] of Integer;
  WorkerProc, WorkerThread: array[0..5] of THandle;
  ChunkSize, DoneBytes, TotalDownloaded, LastSpeedBytes, PartSz, FinalSize: Int64;
  SI: TStartupInfo;
  PI: TProcessInformation;
  NumChunks, MaxWorkers, ActiveWorkers, DoneChunks, I, W, C, NextChunk, Percent, Permille: Integer;
  ExitCode, NowTick, LastUiTick, LastSpeedTick: DWORD;
  AnyFailed: Boolean;
  ChunkBuf: AnsiString;
begin
  Result := False;
  CurlPath := ExpandConstant('{sys}\curl.exe');
  if (not FileExists(CurlPath)) or (TotalSize < 8388608) then
  begin
    Log('跳过多线程分片下载（curl 不可用或文件大小未知），回退单连接下载');
    exit;
  end;

  TmpDir := ExpandConstant('{tmp}');
  CleanupChunkFiles(TmpDir);

  ChunkSize := 16777216; // 16 MiB
  NumChunks := Integer((TotalSize + ChunkSize - 1) div ChunkSize);
  if NumChunks > 64 then
  begin
    ChunkSize := (TotalSize + 63) div 64;
    NumChunks := Integer((TotalSize + ChunkSize - 1) div ChunkSize);
  end;
  if NumChunks < 1 then
    NumChunks := 1;

  MaxWorkers := 6;
  if NumChunks < MaxWorkers then
    MaxWorkers := NumChunks;

  for I := 0 to NumChunks - 1 do
  begin
    ChunkStart[I] := Int64(I) * ChunkSize;
    if I = NumChunks - 1 then
      ChunkEnd[I] := TotalSize - 1
    else
      ChunkEnd[I] := ChunkStart[I] + ChunkSize - 1;
    ChunkExpected[I] := ChunkEnd[I] - ChunkStart[I] + 1;
    ChunkState[I] := 0; // 0=pending, 1=running, 2=done
    ChunkRetries[I] := 0;
  end;

  for W := 0 to 5 do
  begin
    WorkerChunk[W] := -1;
    WorkerProc[W] := 0;
    WorkerThread[W] := 0;
  end;

  MultiDownloadAborted := False;
  MultiDownloadActive := True;
  AnyFailed := False;
  ActiveWorkers := 0;
  DoneChunks := 0;
  DoneBytes := 0;
  SpeedStr := '...';

  MultiDownloadPage.SetText(
    MsgText('正在连接 6 线程加速下载服务器…', 'Connecting 6 parallel download streams...'),
    '0.0 MB / ' + FormatSizeMB(TotalSize)
  );
  MultiDownloadPage.SetProgress(0, 1000);
  MultiDownloadPage.Show;
  WizardForm.CancelButton.Enabled := True;
  try
    LastUiTick := GetTickCount();
    LastSpeedTick := LastUiTick;
    LastSpeedBytes := 0;

    while (DoneChunks < NumChunks) and (not AnyFailed) do
    begin
      // 1. 填充空闲工作槽位（动态抢片）
      if ActiveWorkers < MaxWorkers then
      begin
        for W := 0 to MaxWorkers - 1 do
        begin
          if WorkerChunk[W] = -1 then
          begin
            NextChunk := -1;
            for I := 0 to NumChunks - 1 do
            begin
              if ChunkState[I] = 0 then
              begin
                NextChunk := I;
                break;
              end;
            end;
            if NextChunk = -1 then
              break;

            PartPath := ChunkPartPath(TmpDir, NextChunk);
            DeleteFile(PartPath);
            CmdLine := '"' + CurlPath + '" -f -L -s -S --retry 3 --retry-delay 1 --connect-timeout 10 --speed-limit 102400 --speed-time 10 -r ' +
              IntToStr(ChunkStart[NextChunk]) + '-' + IntToStr(ChunkEnd[NextChunk]) + ' -o "' + PartPath + '" "' + Url + '"';
            SI.cb := SizeOf(SI);
            SI.dwFlags := STARTF_USESHOWWINDOW;
            SI.wShowWindow := SW_HIDE;
            if CreateProcessW(0, CmdLine, 0, 0, False, 0, 0, 0, SI, PI) then
            begin
              WorkerChunk[W] := NextChunk;
              WorkerProc[W] := PI.hProcess;
              WorkerThread[W] := PI.hThread;
              ChunkState[NextChunk] := 1;
              ActiveWorkers := ActiveWorkers + 1;
            end
            else
            begin
              Log('启动分片下载进程失败 #' + IntToStr(NextChunk));
              AnyFailed := True;
              break;
            end;
          end;
        end;
      end;

      if AnyFailed then
        break;

      PumpWindowMessages();
      Sleep(40);

      if MultiDownloadAborted then
        break;

      // 2. 回收已完成或异常退出的工作槽位
      for W := 0 to MaxWorkers - 1 do
      begin
        if (WorkerChunk[W] <> -1) and (WaitForSingleObject(WorkerProc[W], 0) <> WAIT_TIMEOUT) then
        begin
          C := WorkerChunk[W];
          ExitCode := 1;
          GetExitCodeProcess(WorkerProc[W], ExitCode);
          CloseHandle(WorkerThread[W]);
          CloseHandle(WorkerProc[W]);
          WorkerProc[W] := 0;
          WorkerThread[W] := 0;
          WorkerChunk[W] := -1;
          ActiveWorkers := ActiveWorkers - 1;

          PartPath := ChunkPartPath(TmpDir, C);
          PartSz := 0;
          if (ExitCode = 0) and FileSize64(PartPath, PartSz) and (PartSz = ChunkExpected[C]) then
          begin
            ChunkState[C] := 2;
            DoneChunks := DoneChunks + 1;
            DoneBytes := DoneBytes + PartSz;
          end
          else if ChunkRetries[C] < 4 then
          begin
            ChunkRetries[C] := ChunkRetries[C] + 1;
            Log('分片 #' + IntToStr(C) + ' 异常或低速中断 (code=' + IntToStr(Integer(ExitCode)) + ', size=' + IntToStr(PartSz) + '/' + IntToStr(ChunkExpected[C]) + ')，重新入队重试第 ' + IntToStr(ChunkRetries[C]) + ' 次');
            DeleteFile(PartPath);
            ChunkState[C] := 0;
          end
          else
          begin
            Log('分片 #' + IntToStr(C) + ' 重试耗尽，回退单连接下载');
            AnyFailed := True;
            break;
          end;
        end;
      end;

      if AnyFailed or MultiDownloadAborted then
        break;

      // 3. 每 300ms 刷新进度条，每 1000ms 更新平滑速率
      NowTick := GetTickCount();
      if NowTick - LastUiTick >= 300 then
      begin
        TotalDownloaded := DoneBytes;
        for W := 0 to MaxWorkers - 1 do
        begin
          if WorkerChunk[W] <> -1 then
          begin
            PartSz := 0;
            if FileSize64(ChunkPartPath(TmpDir, WorkerChunk[W]), PartSz) then
              TotalDownloaded := TotalDownloaded + PartSz;
          end;
        end;
        if TotalDownloaded > TotalSize then
          TotalDownloaded := TotalSize;

        if NowTick - LastSpeedTick >= 1000 then
        begin
          SpeedStr := FormatSpeedMBps(TotalDownloaded - LastSpeedBytes, NowTick - LastSpeedTick);
          LastSpeedBytes := TotalDownloaded;
          LastSpeedTick := NowTick;
        end;

        Percent := Integer(TotalDownloaded * 100 div TotalSize);
        Permille := Integer(TotalDownloaded * 1000 div TotalSize);
        MultiDownloadPage.SetProgress(Permille, 1000);
        MultiDownloadPage.SetText(
          MsgText('正在 6 线程加速下载 {#SHORTCUT_NAME} 安装包… ', 'Downloading {#SHORTCUT_NAME} installer (6 streams)... ') + IntToStr(Percent) + '%',
          FormatSizeMB(TotalDownloaded) + ' / ' + FormatSizeMB(TotalSize) + '   (' + SpeedStr + ')'
        );
        LastUiTick := NowTick;
      end;
    end;

    // 取消或异常时清理所有仍在运行的子进程与临时分片
    if MultiDownloadAborted or AnyFailed or (DoneChunks < NumChunks) then
    begin
      for W := 0 to MaxWorkers - 1 do
      begin
        if WorkerChunk[W] <> -1 then
        begin
          TerminateProcess(WorkerProc[W], 1);
          CloseHandle(WorkerThread[W]);
          CloseHandle(WorkerProc[W]);
          WorkerProc[W] := 0;
          WorkerThread[W] := 0;
          WorkerChunk[W] := -1;
        end;
      end;
      CleanupChunkFiles(TmpDir);
      exit;
    end;

    // 4. 逐片二进制追加合并所有 16 MB 分片（AnsiString 零编码转换、无命令行长度限制、每片间泵消息保持响应）
    MultiDownloadPage.SetProgress(1000, 1000);
    MultiDownloadPage.SetText(
      MsgText('正在合并安装包分片…', 'Assembling installer chunks...'),
      FormatSizeMB(TotalSize)
    );
    PumpWindowMessages();

    DeleteFile(DestFile);
    for I := 0 to NumChunks - 1 do
    begin
      PartPath := ChunkPartPath(TmpDir, I);
      ChunkBuf := '';
      if (not LoadStringFromFile(PartPath, ChunkBuf)) or (not SaveStringToFile(DestFile, ChunkBuf, I > 0)) then
      begin
        Log('合并分片失败 #' + IntToStr(I));
        ChunkBuf := '';
        DeleteFile(DestFile);
        CleanupChunkFiles(TmpDir);
        exit;
      end;
      ChunkBuf := '';
      DeleteFile(PartPath);
      PumpWindowMessages();
    end;

    CleanupChunkFiles(TmpDir);

    FinalSize := 0;
    if (not FileSize64(DestFile, FinalSize)) or (FinalSize <> TotalSize) then
    begin
      Log('合并后文件大小不匹配: ' + IntToStr(FinalSize) + ' vs ' + IntToStr(TotalSize));
      DeleteFile(DestFile);
      exit;
    end;

    if ExpectedHash <> '' then
    begin
      MultiDownloadPage.SetText(
        MsgText('正在校验安装包完整性 (SHA-256)…', 'Verifying installer integrity (SHA-256)...'),
        FormatSizeMB(TotalSize)
      );
      PumpWindowMessages();
      ActualHash := GetSHA256OfFile(DestFile);
      if CompareText(ActualHash, ExpectedHash) <> 0 then
      begin
        Log('多线程下载 SHA-256 校验不匹配: actual=' + ActualHash + ' expected=' + ExpectedHash);
        DeleteFile(DestFile);
        exit;
      end;
    end;

    Log('6 线程动态分片下载与完整性校验通过: ' + DestFile);
    Result := True;
  finally
    MultiDownloadActive := False;
    MultiDownloadPage.Hide;
  end;
end;

// 根据 R2 下载地址推导 GitHub Releases 兜底回退 URL（Spec §3.6）
// 例：https://download.iocn.cn/firefly-ai-folder/4.1.4/Firefly-AI-Folder-4.1.4-win-x64.exe
//  -> https://github.com/Leonard-Li777/firefly-ai-folder-desktop/releases/download/v4.1.4/Firefly-AI-Folder-4.1.4-win-x64.exe
function BuildGitHubFallbackUrl(const R2Url: String): String;
var
  MarkerPos, SlashPos, QPos, HPos: Integer;
  Tail, VerPart, FilePart: String;
begin
  Result := '';
  if Pos('github.com/', LowerCase(R2Url)) > 0 then
    exit;

  MarkerPos := Pos('/firefly-ai-folder/', R2Url);
  if MarkerPos > 0 then
  begin
    Tail := Copy(R2Url, MarkerPos + Length('/firefly-ai-folder/'), Length(R2Url));
    QPos := Pos('?', Tail);
    if QPos > 0 then
      Tail := Copy(Tail, 1, QPos - 1);
    HPos := Pos('#', Tail);
    if HPos > 0 then
      Tail := Copy(Tail, 1, HPos - 1);

    SlashPos := Pos('/', Tail);
    if SlashPos > 1 then
    begin
      VerPart := Copy(Tail, 1, SlashPos - 1);
      FilePart := Copy(Tail, SlashPos + 1, Length(Tail));
      if (VerPart <> '') and (LowerCase(VerPart) <> 'candidates') and (FilePart <> '') and (Pos('/', FilePart) = 0) then
      begin
        if (Copy(VerPart, 1, 1) <> 'v') and (Copy(VerPart, 1, 1) <> 'V') then
          VerPart := 'v' + VerPart;
        Result := 'https://github.com/Leonard-Li777/firefly-ai-folder-desktop/releases/download/' + VerPart + '/' + FilePart;
        exit;
      end;
    end;
  end;

  Result := 'https://github.com/Leonard-Li777/firefly-ai-folder-desktop/releases/download/v{#APP_VERSION}/{#MOTHER_BASENAME}';
end;

// 单连接 TDownloadWizardPage 下载封装（支持主源与 GitHub Releases 兜底源复用）
function TrySingleConnectionDownload(const Url, DestFile, ExpectedHash: String; out UserAborted: Boolean; out ErrMsg: String): Boolean;
begin
  Result := False;
  UserAborted := False;
  ErrMsg := '';
  DeleteFile(DestFile);
  DownloadPage.Show;
  try
    try
      DownloadPage.Clear;
      DownloadPage.SetText(
        MsgText('正在连接下载服务器…', 'Connecting to download server...'),
        ''
      );
      DownloadPage.Add(Url, '{#MOTHER_BASENAME}', ExpectedHash);
      DownloadPage.Download;

      if not FileExists(DestFile) then
      begin
        ErrMsg := 'Downloaded file missing after transfer';
        exit;
      end;

      Log('母包单连接下载与完整性校验通过: ' + DestFile + ' | URL: ' + Url);
      Result := True;
    except
      DeleteFile(DestFile);
      if DownloadPage.AbortedByUser or (GetExceptionMessage = 'USER_ABORTED') then
      begin
        UserAborted := True;
      end
      else
      begin
        ErrMsg := GetExceptionMessage;
        Log('单连接下载或校验失败: ' + ErrMsg + ' | URL: ' + Url);
      end;
    end;
  finally
    DownloadPage.Hide;
  end;
end;

// 用户在选盘页点击「安装」后，先探测在线清单，优先走 4 线程分片加速下载，不满足条件则回退原生单连接下载；
// 若主源 R2 失败/404，自动切换至 GitHub Releases 兜底下载并执行同等 SHA-256 完整性校验（Spec §3.6）。
function NextButtonClick(CurPageID: Integer): Boolean;
var
  DownloadedFile, ManifestUrl, CacheBust, ErrMsg, GhFallbackUrl: String;
  MultiOk, SingleOk, UserAborted: Boolean;
begin
  Result := True;
  if CurPageID <> wpSelectDir then
    exit;

  ActualDownloadUrl := '{#FALLBACK_DOWNLOAD_URL}';
  ExpectedSha256 := LowerCase('{#FALLBACK_SHA256}');
  ExpectedFileSize := 0;
  CacheBust := GetDateTimeString('yyyymmddhhnnss', #0, #0);
  if Pos('?', '{#MANIFEST_URL}') > 0 then
    ManifestUrl := '{#MANIFEST_URL}' + '&_t=' + CacheBust
  else
    ManifestUrl := '{#MANIFEST_URL}' + '?_t=' + CacheBust;

  DownloadedFile := ExpandConstant('{tmp}\{#MOTHER_BASENAME}');
  DeleteFile(DownloadedFile);

  // 1. 探测在线最新版本清单
  DownloadPage.Show;
  try
    try
      Log('正在探测最新发布清单: ' + ManifestUrl);
      TryFetchManifest(ManifestUrl);
    except
      if DownloadPage.AbortedByUser or (GetExceptionMessage = 'USER_ABORTED') then
      begin
        Log('用户主动取消了清单探测');
        Result := False;
        exit;
      end;
    end;
  finally
    DownloadPage.Hide;
  end;

  // 2. 优先尝试 6 线程并发分片下载（内置低速超时重试与实时速率显示）
  MultiOk := TryMultiThreadDownload(ActualDownloadUrl, DownloadedFile, ExpectedSha256, ExpectedFileSize);
  if MultiOk then
    exit;

  if MultiDownloadAborted then
  begin
    Log('用户主动取消了多线程下载');
    Result := False;
    exit;
  end;

  // 3. 回退到 Inno Setup 原生 TDownloadWizardPage 单连接下载（兼容无 curl 或企业代理认证环境）
  SingleOk := TrySingleConnectionDownload(ActualDownloadUrl, DownloadedFile, ExpectedSha256, UserAborted, ErrMsg);
  if SingleOk then
    exit;

  if UserAborted then
  begin
    Log('用户主动取消了下载');
    Result := False;
    exit;
  end;

  // 4. 主源 R2 失败或 404 时，自动回退至 GitHub Releases 兜底源并执行同等 SHA-256 校验（Spec §3.6）
  // 保留 ActualDownloadUrl 不变，以便 GitHub 在国内不可达时 PromptFallbackBrowserDownload 仍引导至主下载源
  GhFallbackUrl := BuildGitHubFallbackUrl(ActualDownloadUrl);
  if (GhFallbackUrl <> '') and (CompareText(GhFallbackUrl, ActualDownloadUrl) <> 0) then
  begin
    Log('主源下载失败，自动切换 GitHub Releases 兜底源: ' + GhFallbackUrl);

    MultiOk := TryMultiThreadDownload(GhFallbackUrl, DownloadedFile, ExpectedSha256, ExpectedFileSize);
    if MultiOk then
      exit;

    if MultiDownloadAborted then
    begin
      Log('用户主动取消了 GitHub Releases 兜底多线程下载');
      Result := False;
      exit;
    end;

    SingleOk := TrySingleConnectionDownload(GhFallbackUrl, DownloadedFile, ExpectedSha256, UserAborted, ErrMsg);
    if SingleOk then
      exit;

    if UserAborted then
    begin
      Log('用户主动取消了 GitHub Releases 兜底下载');
      Result := False;
      exit;
    end;
  end;

  PromptFallbackBrowserDownload(
    MsgText(
      '安装包下载中断、网络连接异常或文件完整性校验未通过，请检查网络后重试。',
      'The download was interrupted, a network error occurred, or integrity verification failed. Please check your connection and try again.'
    )
  );
  Result := False;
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
  // 用户中途取消时，确保清理临时下载残片与分片文件
  CleanupChunkFiles(ExpandConstant('{tmp}'));
  if FileExists(ExpandConstant('{tmp}\{#MOTHER_BASENAME}')) then
    DeleteFile(ExpandConstant('{tmp}\{#MOTHER_BASENAME}'));
  if FileExists(ExpandConstant('{tmp}\{#MANIFEST_BASENAME}')) then
    DeleteFile(ExpandConstant('{tmp}\{#MANIFEST_BASENAME}'));
end;
