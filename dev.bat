@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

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

call npm start
exit /b %ERRORLEVEL%
