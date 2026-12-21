@echo off
title Cronus (dev)
cd /d D:\WorkingOnAI\cosmos_assistant
echo Starting CRONUS... log: C:\temp\cronus.log
powershell -NoProfile -Command "& npm run dev 2>&1 | Tee-Object -FilePath C:\temp\cronus.log"
pause
