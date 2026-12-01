; stub-installer.iss - 在线引导安装器模板
;
; 【重要】本模板已从已停止维护的第三方 InnoDownloadPlugin (IDP) 迁移到
; Inno Setup 6.1+ 的原生下载能力（DownloadTemporaryFile），理由是：
;   1. IDP 上游仓库 github.com/mitrichsoftware/innodownloadplugin 已 404，
;      CI 中下载 idp-1.5.1.zip 恒定失败，导致引导器编译步骤中断；
;   2. 原生下载无需随包分发第三方 dll（idp.dll），也没有 ansis/unicode 子目录依赖；
;   3. 原生下载自带 SHA-256 校验能力与代理/重定向支持。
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
; 母包与清单在临时目录中的落地文件名
#define MOTHER_BASENAME "mother-setup.exe"
#define MANIFEST_BASENAME "latest.ini"

[Setup]
AppId={{eb9b7d8c-2f8a-4d9f-9c8b-3e5f1a2b3c4d}}
AppName={#SHORTCUT_NAME}
AppVersion={#AppVersion}
DefaultDirName={autopf}\{#AppName}
DisableDirPage=no
DisableProgramGroupPage=yes
; 必须要求管理员权限，以契合母包 perMachine 的安装要求
PrivilegesRequired=admin
OutputDir=dist-installers
OutputBaseFilename=Firefly-AI-Folder-Setup-{#APP_REGION}
Compression=lzma2
SolidCompression=yes

[Files]
; 纯在线引导器，不打包主程序实体文件

[Code]
var
  ActualDownloadUrl: String;
  ExpectedSha256: String;

// 下载进度回调：把字节进度映射到安装向导进度条；返回 False 会中止下载
function OnDownloadProgress(const Url, FileName: String; const Progress, ProgressMax: Int64): Boolean;
var
  Percent: Integer;
begin
  Result := True;
  if ProgressMax > 0 then
  begin
    Percent := Integer(Progress * 100 div ProgressMax);
    WizardForm.ProgressGauge.Max := 1000;
    WizardForm.ProgressGauge.Position := Integer(Progress * 1000 div ProgressMax);
    WizardForm.StatusLabel.Caption := Format('正在下载安装文件… %d%%', [Percent]);
  end
  else
    WizardForm.StatusLabel.Caption := Format('正在下载安装文件… %d KB', [Integer(Progress div 1024)]);
end;

// 探测在线清单；命中则覆盖下载地址与期望哈希。整体失败不致命，回退构建期固化配置。
function TryFetchManifest(const UrlWithTimestamp: String): Boolean;
var
  ManifestFile, OnlineUrl, OnlineHash: String;
begin
  Result := False;
  ManifestFile := ExpandConstant('{tmp}\{#MANIFEST_BASENAME}');
  // 同一 URL 多次拉取时需先清理残留，避免读到上一次的清单
  DeleteFile(ManifestFile);

  try
    DownloadTemporaryFile(UrlWithTimestamp, '{#MANIFEST_BASENAME}', '', @OnDownloadProgress);
  except
    Log('⚠️ 在线清单不可达，回退使用构建期固化配置: ' + GetExceptionMessage);
    exit;
  end;

  if not FileExists(ManifestFile) then
  begin
    Log('⚠️ 在线清单未落盘，回退使用构建期固化配置');
    exit;
  end;

  OnlineUrl := GetIniString('Release', 'url', '', ManifestFile);
  OnlineHash := LowerCase(GetIniString('Release', 'sha256', '', ManifestFile));
  if (OnlineUrl <> '') and (OnlineHash <> '') then
  begin
    ActualDownloadUrl := OnlineUrl;
    ExpectedSha256 := OnlineHash;
    Log('✅ 命中在线最新发布母包: ' + OnlineUrl + ' (Hash: ' + OnlineHash + ')');
    Result := True;
  end;

  DeleteFile(ManifestFile);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
  TargetDir, EnvFile, DownloadedFile, ActualHash, ManifestUrl, CacheBust: String;
begin
  if CurStep = ssInstall then
  begin
    // 1. 用户选盘完成、正式进入安装阶段：先探测在线清单（带时间戳破除 CDN/EdgeOne 缓存）
    // 注意：GetTickCount 是旧 IDP 脚本里的 kernel32 外部声明，迁移到原生能力后不可再用，
    // 这里改用 Inno Setup 内置的 GetDateTimeString 生成等价的时间戳串。
    ActualDownloadUrl := '{#FALLBACK_DOWNLOAD_URL}';
    ExpectedSha256 := LowerCase('{#FALLBACK_SHA256}');
    CacheBust := GetDateTimeString('yyyymmddhhnnss', #0, #0);
    if Pos('?', '{#MANIFEST_URL}') > 0 then
      ManifestUrl := '{#MANIFEST_URL}' + '&_t=' + CacheBust
    else
      ManifestUrl := '{#MANIFEST_URL}' + '?_t=' + CacheBust;
    Log('正在探测最新发布清单: ' + ManifestUrl);
    TryFetchManifest(ManifestUrl);

    // 2. 下载母包到 {tmp}，进度回调驱动原生进度条
    DownloadedFile := ExpandConstant('{tmp}\{#MOTHER_BASENAME}');
    DeleteFile(DownloadedFile);
    try
      DownloadTemporaryFile(ActualDownloadUrl, '{#MOTHER_BASENAME}', '', @OnDownloadProgress);
    except
      MsgBox('安装包下载失败：' + GetExceptionMessage + #13#10 +
             '下载地址: ' + ActualDownloadUrl, mbCriticalError, MB_OK);
      Abort();
    end;

    if not FileExists(DownloadedFile) then
    begin
      MsgBox('安装母包下载未完成或文件丢失。', mbCriticalError, MB_OK);
      Abort();
    end;

    // 3. 密码学校验并防护未捕获异常
    if ExpectedSha256 <> '' then
    begin
      try
        ActualHash := LowerCase(GetSHA256OfFile(DownloadedFile));
      except
        MsgBox('计算安装包哈希失败，可能被占用或损坏。', mbCriticalError, MB_OK);
        DeleteFile(DownloadedFile);
        Abort();
      end;

      if CompareText(ActualHash, ExpectedSha256) <> 0 then
      begin
        MsgBox('安装包 SHA-256 完整性校验失败，文件已损坏或被劫持。' + #13#10 +
               '预期: ' + ExpectedSha256 + #13#10 +
               '实际: ' + ActualHash, mbCriticalError, MB_OK);
        DeleteFile(DownloadedFile);
        Abort();
      end;
      Log('✅ 母包 SHA-256 校验通过: ' + ActualHash);
    end;

    TargetDir := ExpandConstant('{app}');
    ForceDirectories(TargetDir);

    // ⭐ 核心死锁破除：必须在调起母包 Exec 之前写入环境标记与哨兵文件！
    EnvFile := TargetDir + '\app_env.json';
    SaveStringToFile(EnvFile, '{"region": "' + LowerCase('{#APP_REGION}') + '"}', False);
    if LowerCase('{#APP_REGION}') = 'cn' then
      SaveStringToFile(TargetDir + '\.region_cn', '1', False);

    // 4. 调用母包静默执行 (/S /D= 必须位于最后且无引号)
    if not Exec(DownloadedFile, '/S /D=' + TargetDir, '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    begin
      MsgBox('底层安装引擎启动失败 (错误码: ' + IntToStr(ResultCode) + ')。', mbError, MB_OK);
      Abort();
    end;

    // 5. 清理临时安装母包，防止占用 300MB+ 临时磁盘
    DeleteFile(DownloadedFile);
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
