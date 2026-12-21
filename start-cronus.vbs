Set sh = CreateObject("WScript.Shell")
Set oEnv = sh.Environment("Process")
sh.CurrentDirectory = "D:\WorkingOnAI\cosmos_assistant"
cmd = "%SystemRoot%\System32\cmd.exe /c npm run dev > C:\temp\cronus.log 2>&1"
' Launch fully detached with a blanked console env, so Windows Terminal
' never gets to claim the window.
oEnv("WT_SESSION") = ""
oEnv("WT_PROFILE_ID") = ""
sh.Run cmd, 0, False

' --- Kokoro voice sidecar: start only if :8002 is not answering ---
Set http = CreateObject("MSXML2.XMLHTTP")
http.Open "GET", "http://127.0.0.1:8002/health", False
http.Send
If Err.Number <> 0 Then
    ' Health check failed = not running (or stale). Spawn it hidden.
    oEnv("WT_SESSION") = ""
    oEnv("WT_PROFILE_ID") = ""
    sh.CurrentDirectory = "D:\WorkingOnAI\cosmos_assistant\services"
    sh.Run "%SystemRoot%\System32\cmd.exe /c ""D:\WorkingOnAI\bitmon\venv\Scripts\python.exe"" kokoro_server.py > C:\temp\kokoro.log 2>&1", 0, False
End If