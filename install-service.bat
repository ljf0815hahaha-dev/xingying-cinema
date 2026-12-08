@echo off
chcp 65001 >nul 2>&1
setlocal
cd /d "%~dp0"

set SERVICE_NAME=DDMediaAPI
set NSSM=nssm.exe

echo ============================================
echo   注册 Windows 服务 (NSSM)
echo ============================================
echo.

if not exist "%NSSM%" (
    echo [错误] 未找到 nssm.exe
    echo.
    echo 请先下载 NSSM:
    echo   https://nssm.cc/download
    echo   解压后把 win64\nssm.exe 复制到本目录
    echo.
    pause
    exit /b 1
)

where node >nul 2>&1
if errorlevel 1 (
    echo [错误] 未找到 Node.js
    pause
    exit /b 1
)

for /f "tokens=*" %%v in ('where node') do (
    set NODE_PATH=%%v
    goto :got_node
)
:got_node

for /f "tokens=*" %%v in ('cd') do set APP_DIR=%%v
if not exist "data" mkdir data

echo [信息] Node: %NODE_PATH%
echo [信息] 目录: %APP_DIR%
echo [信息] 服务名: %SERVICE_NAME%
echo.

echo 正在安装服务（需要管理员权限，如失败请右键以管理员身份运行）...
"%NSSM%" install %SERVICE_NAME% "%NODE_PATH%" "cli.js serve"
if errorlevel 1 (
    echo [错误] 安装失败，请以管理员身份运行本脚本
    pause
    exit /b 1
)

"%NSSM%" set %SERVICE_NAME% AppDirectory "%APP_DIR%"
"%NSSM%" set %SERVICE_NAME% AppStdout "%APP_DIR%\data\service-out.log"
"%NSSM%" set %SERVICE_NAME% AppStderr "%APP_DIR%\data\service-err.log"
"%NSSM%" set %SERVICE_NAME% AppRotateFiles 1
"%NSSM%" set %SERVICE_NAME% AppRotateBytes 10485760
"%NSSM%" set %SERVICE_NAME% Start SERVICE_AUTO_START
"%NSSM%" set %SERVICE_NAME% DisplayName "影视聚合平台 API"
"%NSSM%" set %SERVICE_NAME% Description "影视聚合后端服务 (dduotv + MacCMS)"

echo.
"%NSSM%" start %SERVICE_NAME%

echo.
echo ============================================
echo   服务已注册并启动
echo ============================================
echo.
echo 管理命令：
echo   启动: net start %SERVICE_NAME%
echo   停止: net stop %SERVICE_NAME%
echo   卸载: nssm remove %SERVICE_NAME% confirm
echo   查看: services.msc
echo.
echo 日志: %APP_DIR%\data\service-out.log
echo.
pause
