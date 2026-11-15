@echo off
title ClipDrop Server
cd /d "%~dp0"
echo Starting ClipDrop on http://127.0.0.1:3220 ...
echo.
echo To expose over Tailscale Serve, run:
echo   tailscale serve --bg --https=8443 http://127.0.0.1:3220
echo.
node server.js
pause
