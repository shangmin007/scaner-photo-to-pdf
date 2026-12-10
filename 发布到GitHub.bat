@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================================
echo   扫描器 发布到 GitHub 一键脚本
echo ============================================================
echo.
echo  使用说明：
echo   1) 在 https://github.com/settings/tokens 生成 Personal Access Token (classic)
echo      勾选 repo 权限，复制生成的 token
echo   2) 下面粘贴 token（输入时不显示），回车即可自动建仓并推送
echo.
python publish_github.py
pause
