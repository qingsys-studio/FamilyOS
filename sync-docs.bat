@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

if not exist "%APPDATA%\family-os-desktop" mkdir "%APPDATA%\family-os-desktop"
copy /Y "%~dp0TOOL_INTEGRATION_GUIDE.md" "%APPDATA%\family-os-desktop\TOOL_INTEGRATION_GUIDE.md"
if errorlevel 1 (
  echo 规范文档复制失败。
  pause
  exit /b 1
)
echo 已同步工具接入规范到 %APPDATA%\family-os-desktop\TOOL_INTEGRATION_GUIDE.md
explorer "%APPDATA%\family-os-desktop"
