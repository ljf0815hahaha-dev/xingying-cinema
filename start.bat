@echo off
chcp 65001 >nul 2>&1
setlocal

cd /d "%~dp0"

echo ============================================
echo   影视聚合平台 - Windows 启动器
echo ============================================
echo.

where node >nul 2>&1
if errorlevel 1 (
    echo [错误] 未找到 Node.js
    echo.
    echo 请先安装 Node.js 18 或更高版本：
    echo   https://nodejs.org/zh-cn/download
    echo.
    pause
    exit /b 1
)

for /f "tokens=*" %%v in ('node -v') do set NODE_VER=%%v
echo [信息] Node.js 版本: %NODE_VER%
echo.

if not exist "assets\web_app_wasm_bg.wasm" (
    echo [错误] 缺少 wasm 文件: assets\web_app_wasm_bg.wasm
    echo        该文件是播放地址解码的必需依赖（45747 字节）
    echo.
    pause
    exit /b 1
)

if not exist "data" mkdir data

if "%PORT%"=="" (
    if not "%DD_PORT%"=="" (
        set PORT=%DD_PORT%
    ) else (
        set PORT=8849
    )
)

netstat -ano | findstr ":%PORT% " | findstr "LISTENING" >nul 2>&1
if not errorlevel 1 (
    echo [警告] 端口 %PORT% 已被占用
    echo.
    echo 占用进程：
    for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":%PORT% " ^| findstr "LISTENING"') do (
        echo   PID %%p
    )
    echo.
    echo 可选操作：
    echo   1. 关闭占用该端口的程序
    echo   2. 换个端口启动:  set PORT=8850 ^&^& start.bat
    echo.
    pause
    exit /b 1
)

echo [信息] 监听端口: %PORT%
echo [信息] 本机访问: http://127.0.0.1:%PORT%
echo.
echo 提示：如需局域网/公网访问，需在 Windows 防火墙放行端口：
echo   netsh advfirewall firewall add rule name="DD-Media-API-%PORT%" dir=in action=allow protocol=TCP localport=%PORT%
echo.
echo 按 Ctrl+C 停止服务
echo ============================================
echo.

node cli.js serve --port %PORT%

if errorlevel 1 (
    echo.
    echo [错误] 服务异常退出，退出码 %errorlevel%
    pause
)
