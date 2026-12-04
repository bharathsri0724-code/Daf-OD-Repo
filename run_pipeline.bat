@echo off
cd /d "C:\Users\Bharath Kumar\Desktop\ovrline-terminal"
:loop
echo [%date% %time%] Running Dafabet collector and grader...
python dafabet_auto_runner.py
python dafabet_grader.py
timeout /t 300 /nobreak >nul
goto loop
