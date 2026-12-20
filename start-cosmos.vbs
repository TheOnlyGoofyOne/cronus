Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "D:\WorkingOnAI\cosmos_assistant"
sh.Run "cmd /c npm run dev > C:\temp\cosmos.log 2>&1", 0, False
