@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"
set "BUILD_OUT=%TEMP%\family-os-build"

echo [1/7] 结束正在运行的 Family OS...
taskkill /F /IM "Family OS.exe" /T >nul 2>&1
timeout /t 2 /nobreak >nul

echo [2/7] 语法检查...
node --check main.js
if errorlevel 1 (
  echo main.js 语法检查失败。
  pause
  exit /b 1
)
node --check preload.js
if errorlevel 1 (
  echo preload.js 语法检查失败。
  pause
  exit /b 1
)
node --check topbar-preload.js
if errorlevel 1 (
  echo topbar-preload.js 语法检查失败。
  pause
  exit /b 1
)

echo [3/7] 在临时目录打包...
if exist "%BUILD_OUT%" rmdir /s /q "%BUILD_OUT%"
if exist "%BUILD_OUT%" echo 提示：无法完全删除 %BUILD_OUT%，继续尝试打包。
call npm run build:win -- "-c.directories.output=%TEMP%\family-os-build"
if not "%ERRORLEVEL%"=="0" (
  echo 安装包构建失败，错误码 %ERRORLEVEL%。
  pause
  exit /b %ERRORLEVEL%
)

echo [4/7] 仅复制安装包到 dist...
set "SETUP_EXE="
for %%F in ("%BUILD_OUT%\Family OS Setup *.exe") do set "SETUP_EXE=%%~fF"
if not defined SETUP_EXE (
  echo 未在 %BUILD_OUT% 找到 Family OS Setup *.exe。
  pause
  exit /b 1
)
if not exist "dist" mkdir "dist"
del /q "dist\Family OS Setup *.exe" >nul 2>&1
copy /Y "!SETUP_EXE!" "dist\" >nul
if errorlevel 1 (
  echo 复制安装包到 dist 失败。
  pause
  exit /b 1
)

echo [5/7] 同步工具接入规范...
if not exist "%APPDATA%\family-os-desktop" mkdir "%APPDATA%\family-os-desktop"
copy /Y "%~dp0TOOL_INTEGRATION_GUIDE.md" "%APPDATA%\family-os-desktop\TOOL_INTEGRATION_GUIDE.md" >nul
if errorlevel 1 (
  echo 规范文档复制失败。
  pause
  exit /b 1
)

echo [6/7] 清理临时构建目录...
rmdir /s /q "%BUILD_OUT%"
if exist "%BUILD_OUT%" echo 提示：临时目录 %BUILD_OUT% 未能完全删除。

echo [7/7] 打开 dist...
set "DIST_EXE="
for %%F in ("dist\Family OS Setup *.exe") do set "DIST_EXE=%%~fF"
if not defined DIST_EXE (
  echo dist 中没有 Family OS Setup *.exe。
  pause
  exit /b 1
)
echo 安装包：!DIST_EXE!
explorer "%CD%\dist"
