Option Explicit

Dim sh, fso, dir, nodeCheckRc, ports, selectedPort, port, i, url, edge

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)

nodeCheckRc = -1
On Error Resume Next
nodeCheckRc = sh.Run("node.exe -e ""process.exit(parseInt(process.versions.node,10)>=18?0:2)""", 0, True)
If Err.Number <> 0 Then
  nodeCheckRc = -1
  Err.Clear
End If
On Error GoTo 0

If nodeCheckRc <> 0 Then
  MsgBox "Node.js 18+ is required to run KaiVesper Prep." & vbCrLf & vbCrLf & "Download Node.js LTS from: https://nodejs.org" & vbCrLf & "Then restart and double-click this launcher again.", vbExclamation, "KaiVesper Prep"
  WScript.Quit 1
End If

Function ServerReady(portNum)
  Dim http
  ServerReady = False
  On Error Resume Next
  Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
  http.SetTimeouts 300, 300, 300, 500
  http.Open "GET", "http://127.0.0.1:" & portNum & "/api/ping", False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then
      ServerReady = (InStr(http.ResponseText, """ok"":true") > 0 And InStr(http.ResponseText, """apiVersion"":") > 0)
    End If
  End If
  Err.Clear
  On Error GoTo 0
End Function

ports = Array(53917, 53918, 53919, 53920, 47822)
selectedPort = 0

' Reuse an already running Prep server.
For Each port In ports
  If ServerReady(port) Then
    selectedPort = port
    Exit For
  End If
Next

' Some Windows installations reserve port 47822 without showing a listening process.
' Try alternate ports and open Edge only after the server responds.
If selectedPort = 0 Then
  sh.CurrentDirectory = dir
  For Each port In ports
    sh.Environment("Process")("KV_PREP_PORT") = CStr(port)
    On Error Resume Next
    sh.Run "node.exe """ & fso.BuildPath(dir, "server.cjs") & """", 0, False
    Err.Clear
    On Error GoTo 0
    For i = 1 To 50
      WScript.Sleep 200
      If ServerReady(port) Then
        selectedPort = port
        Exit For
      End If
    Next
    If selectedPort <> 0 Then Exit For
  Next
End If

If selectedPort = 0 Then
  MsgBox "KaiVesper Prep could not start its local server." & vbCrLf & vbCrLf & "Check that Node.js 18+ can run from the app folder, then try again.", vbCritical, "KaiVesper Prep"
  WScript.Quit 1
End If

url = "http://127.0.0.1:" & selectedPort
edge = sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe")
If Not fso.FileExists(edge) Then edge = sh.ExpandEnvironmentStrings("%ProgramFiles%\Microsoft\Edge\Application\msedge.exe")

If fso.FileExists(edge) Then
  sh.Run """" & edge & """ --app=" & url & " --window-size=1060,840", 1, False
Else
  sh.Run url, 1, False
End If
