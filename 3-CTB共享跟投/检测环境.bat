@echo off
chcp 65001 >nul
pushd "%~dp0"
echo === CTB988 运行环境自检 ===
echo 当前目录: %CD%
echo.
if not exist ".venv\Scripts\python.exe" (
  echo [错误] 找不到 .venv\Scripts\python.exe
  pause
  exit /b 1
)
".venv\Scripts\python.exe" -c "import os, sys, urllib.request; print('Python:', sys.version.split()[0]); import ctb988_login; print('PLAYWRIGHT_BROWSERS_PATH:', os.environ.get('PLAYWRIGHT_BROWSERS_PATH')); import ddddocr, onnxruntime, PIL, cv2, playwright; print('核心模块导入: OK'); from playwright.sync_api import sync_playwright; pw = sync_playwright().start(); exe = pw.chromium.executable_path; print('Chromium路径:', exe, '存在:', os.path.exists(exe)); b = pw.chromium.launch(headless=True); b.close(); pw.stop(); print('无头浏览器启动: OK'); req = urllib.request.Request('https://www.ctbwp.com', headers={'User-Agent': 'Mozilla/5.0'}); r = urllib.request.urlopen(req, timeout=10); print('网站连通性 ctbwp.com: HTTP', r.status)"
echo.
if errorlevel 1 (
  echo [检测发现异常] 请把上面红色/报错文字拍照发给技术人员！
) else (
  echo [全部正常] 环境与网络均无问题！
)
popd
pause
