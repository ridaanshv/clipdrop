@echo off
title ClipDrop Server (127.0.0.1:3220)
cd /d "%~dp0"
set HOST=127.0.0.1
set PORT=3220
echo Starting ClipDrop on http://%HOST%:%PORT% ...
node server.js
