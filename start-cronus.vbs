Set sh = CreateObject("WScript.Shell")
Set oEnv = sh.Environment("Process")
sh.CurrentDirectory = "D:\WorkingOnAI\cosmos_assistant"
cmd = "%SystemRoot%\System32\cmd.exe /c npm run dev > C:\temp\cronus.log 2>&1"
' Launch fully detached with a blanked console env, so Windows Terminal
' never gets to claim the window.
oEnv("WT_SESSION") = ""
oEnv("WT_PROFILE_ID") = ""
sh.Run cmd, 0, False