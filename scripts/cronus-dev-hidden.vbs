' Hidden launcher for the Cronus dev stack — no console window ever appears.
' Used by the restart ritual so Cronus runs windowless (Alan's ruling 2027-01-01:
' no command windows on his screen).
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "D:\Running_Tools\cronus"
sh.Run "cmd /c npm run dev", 0, False