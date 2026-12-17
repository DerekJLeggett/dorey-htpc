@echo off
REM Keep the faster-whisper speech-to-text server up on a Windows box
REM so a headless machine (media-box) can transcribe captures on its GPU.
REM
REM Point the app at it: About -> Connection & Storage -> Speech-to-text host
REM = http://<this-machine>:8021 (or THEDOREY_STT_URL for a deployment).
REM
REM Register it to start at logon (user-level, no admin needed):
REM   schtasks /Create /TN "TheDorey STT server" ^
REM     /TR "%CD%\scripts\stt-server.cmd" /SC ONLOGON /RL LIMITED /F
REM Remove it with:
REM   schtasks /Delete /TN "TheDorey STT server" /F
REM
REM Log: %LOCALAPPDATA%\TheDorey\stt-server.log (device choice, each job's
REM audio seconds, realtime factor, errors).
setlocal
set "PY=%LOCALAPPDATA%\TheDorey\.venv-whisper\Scripts\python.exe"
set "LOG=%LOCALAPPDATA%\TheDorey\stt-server.log"
if not exist "%PY%" set "PY=python"
if not exist "%LOCALAPPDATA%\TheDorey" mkdir "%LOCALAPPDATA%\TheDorey"
echo [%DATE% %TIME%] starting stt-server.py>>"%LOG%"
"%PY%" -u "%~dp0stt-server.py" --port 8021 >>"%LOG%" 2>&1
echo [%DATE% %TIME%] stt-server exited with %ERRORLEVEL%>>"%LOG%"
