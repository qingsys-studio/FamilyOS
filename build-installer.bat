@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"
set "BUILD_OUT=%TEMP%\family-os-build"

echo [1/8] 选择打包版本...
for /f "delims=" %%V in ('node scripts\set-version.js current') do set "CUR_VER=%%V"
if not defined CUR_VER (
  echo 无法读取当前版本。
  pause
  exit /b 1
)
node -e "process.exit(/^[0-9]+\.[0-9]+\.[0-9]+$/.test(process.env.CUR_VER||'')?0:1)"
if errorlevel 1 (
  echo 当前 package.json 版本「!CUR_VER!」不是 x.y.z。
  pause
  exit /b 1
)

for /f "tokens=1-3 delims=." %%A in ("!CUR_VER!") do (
  set /a MAJOR=%%A
  set /a MINOR=%%B
  set /a PATCH=%%C
)
set /a NEXT_PATCH_N=!PATCH!+1
set /a NEXT_MINOR_N=!MINOR!+1
set /a NEXT_MAJOR_N=!MAJOR!+1
set "NEXT_PATCH=!MAJOR!.!MINOR!.!NEXT_PATCH_N!"
set "NEXT_MINOR=!MAJOR!.!NEXT_MINOR_N!.0"
set "NEXT_MAJOR=!NEXT_MAJOR_N!.0.0"

echo 当前版本：!CUR_VER!
echo.
echo 请选择本次打包版本（格式固定为 x.y.z）：
echo   [1] 修订号  !NEXT_PATCH!
echo   [2] 次版本  !NEXT_MINOR!
echo   [3] 主版本  !NEXT_MAJOR!
echo   [4] 保持当前  !CUR_VER!
echo   [5] 手动输入
echo   [0] 取消打包
echo.

:choose_version
set "CHOICE="
set /p CHOICE=请输入选项 [0-5]，直接回车使用修订号 !NEXT_PATCH!： 
if not defined CHOICE set "CHOICE=1"
if "!CHOICE!"=="1" (
  set "NEW_VER=!NEXT_PATCH!"
  goto apply_version
)
if "!CHOICE!"=="2" (
  set "NEW_VER=!NEXT_MINOR!"
  goto apply_version
)
if "!CHOICE!"=="3" (
  set "NEW_VER=!NEXT_MAJOR!"
  goto apply_version
)
if "!CHOICE!"=="4" (
  set "NEW_VER=!CUR_VER!"
  goto apply_version
)
if "!CHOICE!"=="5" goto custom_version
if "!CHOICE!"=="0" (
  echo 已取消打包。
  pause
  exit /b 1
)
echo 无效选项，请输入 0-5。
goto choose_version

:custom_version
set "CUSTOM_VER="
set /p CUSTOM_VER=请输入版本号 (x.y.z)：
if not defined CUSTOM_VER (
  echo 未输入版本号。
  goto custom_version
)
set "NEW_VER=!CUSTOM_VER!"
node -e "process.exit(/^[0-9]+\.[0-9]+\.[0-9]+$/.test(process.env.NEW_VER||'')?0:1)"
if errorlevel 1 (
  echo 版本号格式必须是 x.y.z，例如 0.3.1
  goto custom_version
)
goto apply_version

:apply_version
echo 本次打包版本：!NEW_VER!
if "!NEW_VER!"=="!CUR_VER!" (
  echo 保持当前版本，不改写版本文件。
) else (
  echo 正在写入 !CUR_VER! -^> !NEW_VER! ...
  node scripts\set-version.js apply !NEW_VER!
  if errorlevel 1 (
    echo 版本号写入失败。
    pause
    exit /b 1
  )
)

echo [2/8] 结束正在运行的 Family OS...
taskkill /F /IM "Family OS.exe" /T >nul 2>&1
timeout /t 2 /nobreak >nul

echo [3/8] 语法检查...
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
node --check scripts\set-version.js
if errorlevel 1 (
  echo scripts\set-version.js 语法检查失败。
  pause
  exit /b 1
)

echo [4/8] 在临时目录打包...
if exist "%BUILD_OUT%" rmdir /s /q "%BUILD_OUT%"
if exist "%BUILD_OUT%" echo 提示：无法完全删除 %BUILD_OUT%，继续尝试打包。
call npm run build:win -- "-c.directories.output=%TEMP%\family-os-build"
if not "%ERRORLEVEL%"=="0" (
  echo 安装包构建失败，错误码 %ERRORLEVEL%。
  pause
  exit /b %ERRORLEVEL%
)

echo [5/8] 仅复制安装包到 dist...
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

echo [6/8] 同步工具接入规范...
if not exist "%APPDATA%\family-os-desktop" mkdir "%APPDATA%\family-os-desktop"
copy /Y "%~dp0TOOL_INTEGRATION_GUIDE.md" "%APPDATA%\family-os-desktop\TOOL_INTEGRATION_GUIDE.md" >nul
if errorlevel 1 (
  echo 规范文档复制失败。
  pause
  exit /b 1
)

echo [7/8] 清理临时构建目录...
rmdir /s /q "%BUILD_OUT%"
if exist "%BUILD_OUT%" echo 提示：临时目录 %BUILD_OUT% 未能完全删除。

echo [8/8] 打开 dist...
set "DIST_EXE="
for %%F in ("dist\Family OS Setup *.exe") do set "DIST_EXE=%%~fF"
if not defined DIST_EXE (
  echo dist 中没有 Family OS Setup *.exe。
  pause
  exit /b 1
)
echo 安装包：!DIST_EXE!
echo 版本：!NEW_VER!
explorer "%CD%\dist"
