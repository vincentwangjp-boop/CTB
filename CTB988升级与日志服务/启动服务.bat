@echo off
cd /d "%~dp0"
set "PY=C:\Users\Administrator\Desktop\CTB跟投\.venv\Scripts\python.exe"
if not exist "%PY%" set "PY=E:\CTB跟投\.venv\Scripts\python.exe"
if not exist "%PY%" set "PY=python"
echo 正在启动 CTB988 自动升级与故障日志服务...
echo 网页管理后台: http://127.0.0.1:8788/
echo 默认管理密码: ctb988admin
echo.
"%PY%" server.py
pause