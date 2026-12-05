@echo off
chcp 65001 >nul
setlocal

echo ============================================================
echo   Restore Antigravity Official MCP Timeout (10m -^> 3m / 180s)
echo   一键还原 Antigravity 官方默认 3 分钟（180s）MCP 超时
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
  echo Please completely quit Antigravity before restoring.
  echo.
  pause
  exit /b 1
)

echo 正在将 language_server.exe 还原回官方 3 分钟（180s）超时...
echo Restoring official 3-minute (180s) MCP timeout...
echo.
node "%~dp0patch-mcp-timeout.cjs" --restore
set "EXIT_CODE=%errorlevel%"
echo.
if "%EXIT_CODE%"=="0" (
  echo [完成 / DONE] 已比特级还原回 Antigravity 官方默认 3 分钟超时！
) else (
  echo [失败 / FAILED] 还原未完成，请查看上方提示信息。
)
echo.
pause
exit /b %EXIT_CODE%
