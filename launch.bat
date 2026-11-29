@echo off
cd /d "%~dp0"
cscript //nologo "Launch KaiVesper Prep.vbs"
if errorlevel 1 pause
