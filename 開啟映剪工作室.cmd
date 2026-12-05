@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
title 映剪工作室
pushd "%~dp0"
if errorlevel 1 exit /b 1
set "STUDIO_PY="
set "STUDIO_OPTION="
if /I "%~1"=="--no-browser" set "STUDIO_OPTION=--no-browser"
for %%P in ("%USERPROFILE%\miniconda3\python.exe" "%USERPROFILE%\anaconda3\python.exe" "%LOCALAPPDATA%\Programs\Python\Python313\python.exe" "%LOCALAPPDATA%\Programs\Python\Python312\python.exe") do if not defined STUDIO_PY if exist "%%~P" set "STUDIO_PY=%%~P"
if defined STUDIO_PY goto launch
py -3 -c "import sys; sys.exit(sys.version_info < (3, 9))" >nul 2>&1
if not errorlevel 1 goto launch_py
python -c "import sys; sys.exit(sys.version_info < (3, 9))" >nul 2>&1
if not errorlevel 1 goto launch_python
echo 請先安裝 Windows 版 Python 3.9 或更新版本，再開啟映剪工作室。
pause
popd
exit /b 1

:launch
"%STUDIO_PY%" -B -X utf8 server.py %STUDIO_OPTION%
goto finished
:launch_py
py -3 -B -X utf8 server.py %STUDIO_OPTION%
goto finished
:launch_python
python -B -X utf8 server.py %STUDIO_OPTION%
:finished
if errorlevel 1 pause
popd
endlocal
