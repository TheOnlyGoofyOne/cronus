' Start-Cronus sequence — fully idempotent.
' Probes BOTH services before launching anything:
'   Cronus  = ANY known CDP debug port (9223/9224/9225) answering
'             /json/version — see the zombie-socket lesson below
'   Kokoro  = http://127.0.0.1:8002/health
' If a service already answers, it is left alone — no second instance.
' DECISION (Alan, 2026-12-29): the Kokoro :8002 sidecar launch block is BACK.
' It was removed 2026-12-28 (voice moved to pocket-tts :8094 + SAPI fallback);
' Alan re-ruled the next day to keep :8002 warm for streaming-latency testing
' against cohere nano. Note: this only keeps the server hot — WHICH engine
' Cronus actually speaks through is still the Settings → Voice & Speech choice.
'
' Lesson of 2026-12-22: a stale exclusive lock on the log file (some zombie
' process holding a handle) makes `cmd /c npm run dev > log` die SILENTLY —
' cmd aborts before npm ever runs, no window, no error, nothing on screen.
' So: probe the log before launching, fall back to a timestamped file when
' it is locked, and pop a message box if the service still fails to come up.
' Never fail quiet from a desktop shortcut.

Set sh = CreateObject("WScript.Shell")
Set oEnv = sh.Environment("Process")
sh.CurrentDirectory = "D:\WorkingOnAI\cosmos_assistant"
Set http = CreateObject("MSXML2.XMLHTTP")

' True when url answers 200 (synchronous probe; connection errors = down)
Function HttpUp(url)
    HttpUp = False
    On Error Resume Next
    http.Open "GET", url, False
    http.Send
    If Err.Number = 0 And http.Status = 200 Then HttpUp = True
    Err.Clear
    On Error GoTo 0
End Function

' True when we can open path for append RIGHT NOW. A locked log kills the
' redirected launch below with zero feedback.
Function LogWritable(path)
    Dim ts
    LogWritable = False
    On Error Resume Next
    Set ts = CreateObject("Scripting.FileSystemObject").OpenTextFile(path, 8, True)
    If Err.Number = 0 Then
        ts.Close
        LogWritable = True
    End If
    Err.Clear
    On Error GoTo 0
End Function

' The log path to use: the fixed name when writable, a timestamped sibling
' when some zombie holds a handle on it.
Function FreshLog(base)
    If LogWritable(base) Then
        FreshLog = base
    Else
        FreshLog = Replace(base, ".log", _
            "-" & Year(Now) & Right("0" & Month(Now), 2) & Right("0" & Day(Now), 2) & _
            "-" & Hour(Now) & Minute(Now) & ".log")
    End If
End Function

' --- Cronus: start only if NO instance is answering on any known CDP port ---
' Zombie-socket lesson (2026-12-29, Alan's "it didn't come up" night): a dead
' process can leak its LISTEN socket into the kernel — netstat shows a
' LISTENING entry under a PID that no longer exists, bind() fails with 0x2740,
' and ONLY a reboot clears it. 9223 was zombified 2026-12-22, 9224 the next
' month-day. A fixed-port probe therefore BOTH double-launches next to a
' healthy instance (running app sits on 9225, probe checks 9224, concludes
' "down") AND cries "did not come up" at a perfectly healthy app whose CDP
' bind failed on a zombie port. So: probe ALL known ports for liveness, and
' pin the new instance's CDP to 9225 via CRONUS_CDP_PORT (the override
' src/main/index.ts documents for exactly this). If 9225 ever joins the
' zombie club, add the next port here and bump the pin.
Function CronusUp()
    CronusUp = HttpUp("http://127.0.0.1:9223/json/version") _
             Or HttpUp("http://127.0.0.1:9224/json/version") _
             Or HttpUp("http://127.0.0.1:9225/json/version")
End Function

If Not CronusUp() Then
    logPath = FreshLog("C:\temp\cronus.log")
    cmd = "%SystemRoot%\System32\cmd.exe /c npm run dev > """ & logPath & """ 2>&1"
    ' Launch fully detached with a blanked console env, so Windows Terminal
    ' never gets to claim the window.
    oEnv("WT_SESSION") = ""
    oEnv("WT_PROFILE_ID") = ""
    oEnv("CRONUS_CDP_PORT") = "9225"
    sh.Run cmd, 0, False
    ' give vite + electron + CDP time to come up before we judge
    WScript.Sleep 12000
    If Not CronusUp() Then
        MsgBox "Cronus did not come up." & vbCrLf & vbCrLf & _
               "Log file:" & vbCrLf & logPath & vbCrLf & vbCrLf & _
               "Open it and look at the tail — the launcher is not failing quiet anymore.", _
               48, "Start CRONUS"
    End If
End If

' --- Kokoro voice sidecar: start only if :8002 is not answering ---
' (re-added 2026-12-29 per Alan's ruling — streaming tests vs cohere nano;
'  original block preserved verbatim from commit 1c96857)
If Not HttpUp("http://127.0.0.1:8002/health") Then
    kLogPath = FreshLog("C:\temp\kokoro.log")
    oEnv("WT_SESSION") = ""
    oEnv("WT_PROFILE_ID") = ""
    sh.CurrentDirectory = "D:\WorkingOnAI\cosmos_assistant\services"
    ' /S + outer quote pair: cmd strips the FIRST+LAST quote pair and keeps the
    ' inner ones verbatim. Without /S the quoted exe path gets mangled into one
    ' unrecognized command token and the launch dies silent (found 2026-12-26:
    ' kokoro never started after a Cronus restart, no error anywhere).
    sh.Run "%SystemRoot%\System32\cmd.exe /S /c """"D:\WorkingOnAI\bitmon\venv\Scripts\python.exe"" kokoro_server.py > """ & kLogPath & """ 2>&1""", 0, False
End If
