@echo off
chcp 65001 >nul 2>&1
setlocal
cd /d "%~dp0"

echo 正在预热热门影片的线路质量...
echo 这一步会让后续播放第一次就命中可用线路
echo.

node cli.js warmup

echo.
echo 预热完成，源质量已记录到 data\scores.json
pause
