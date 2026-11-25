Set WshShell = CreateObject("WScript.Shell")
WshShell.Run "cmd /c cd /d ""D:\hana\QCCHECK\server"" && npm start", 0, False