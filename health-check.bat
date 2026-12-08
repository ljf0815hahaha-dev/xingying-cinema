@echo off
chcp 65001 >nul 2>&1
setlocal
cd /d "%~dp0"

echo 正在执行双路线健康检查...
echo.

node cli.js health

echo.
pause
