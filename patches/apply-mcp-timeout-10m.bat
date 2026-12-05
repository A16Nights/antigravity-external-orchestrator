@echo off
chcp 65001 >nul
setlocal

echo ============================================================
echo   Antigravity MCP Tool Timeout Patch (3m / 180s -^> 10m / 600s)
echo   苍蓝星瞳 / 苍蓝协奏台 共用宿主补丁（两边只需打一次）
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [错误 / ERROR] 未检测到 Node.js，请先安装 Node.js 20+ 后重试。
  echo.
  pause
  exit /b 1
)

tasklist /FI "IMAGENAME eq language_server.exe" 2>nul | find /I "language_server.exe" >nul
if not errorlevel 1 (
  echo [提示 / NOTICE] 检测到 Antigravity (language_server.exe) 正在运行。
  echo 请先彻底退出 Antigravity（含系统托盘图标），然后再重新双击运行本脚本！
  echo Please completely quit Antigravity before running this patch.
  echo.
  pause
  exit /b 1
)

echo 正在应用 10 分钟（600s）MCP 工具调用超时补丁（首次运行会自动备份原文件）...
echo Applying 10-minute (600s) MCP timeout patch...
echo.
node "%~dp0patch-mcp-timeout.cjs" --apply --timeout 600
set "EXIT_CODE=%errorlevel%"
echo.
if "%EXIT_CODE%"=="0" (
  echo [完成 / DONE] 补丁已就绪！现在可以重新打开 Antigravity 畅用星瞳与协奏台啦~
  echo [提示] 每次 Antigravity 官方版本更新后，重新双击运行本脚本一次即可。
) else (
  echo [失败 / FAILED] 补丁未成功完成，请查看上方提示信息（如已产生备份，可运行 restore-mcp-timeout-3m.bat 还原）。
)
echo.
pause
exit /b %EXIT_CODE%
