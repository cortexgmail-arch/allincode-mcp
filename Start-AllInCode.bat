@echo off
setlocal
cd /d "%~dp0"
title AllInCode MCP - One-Click Setup ^& Launcher

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\bootstrap-windows.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [ERROR] AllInCode setup exited with code %EXIT_CODE%. Review the output above.
  pause
  exit /b %EXIT_CODE%
)
exit /b 0
