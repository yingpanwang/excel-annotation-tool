@echo off
chcp 65001 >nul
echo ============================================
echo   Excel标注工具 - 局域网访问防火墙配置
echo ============================================
echo.

:: 检查管理员权限
net session >nul 2>&1
if %errorLevel% neq 0 (
    echo [错误] 需要管理员权限运行！
    echo.
    echo 请右键此文件 → "以管理员身份运行"
    pause
    exit /b 1
)

:: 添加防火墙规则（如已存在先删除）
echo [1/2] 删除旧规则（如有）...
netsh advfirewall firewall delete rule name="Excel标注工具-5000端口" >nul 2>&1

echo [2/2] 添加入站放行规则: TCP 5000 端口...
netsh advfirewall firewall add rule name="Excel标注工具-5000端口" dir=in action=allow protocol=TCP localport=5000 profile=any

if %errorLevel% equ 0 (
    echo.
    echo ============================================
    echo   配置成功！
    echo ============================================
    echo.
    echo 局域网其他设备现在可以通过以下地址访问:
    echo.
    for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /C:"IPv4"') do (
        for /f "tokens=* delims= " %%b in ("%%a") do echo   http://%%b:5000
    )
    echo.
) else (
    echo.
    echo [错误] 添加规则失败，请检查权限
)

echo 按任意键关闭...
pause >nul
