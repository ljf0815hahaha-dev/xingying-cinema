@echo off
chcp 65001 >nul 2>&1
setlocal
cd /d "%~dp0"

echo ============================================
echo   上游源可播率测试
echo ============================================
echo.
echo 逐源测试 share页 -^> m3u8 -^> 分片 的完整链路
echo 在国内服务器上跑，可播率应显著高于海外
echo.

node cli.js playrate --all --samples 10

echo.
pause
