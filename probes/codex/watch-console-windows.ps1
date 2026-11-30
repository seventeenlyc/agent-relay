param([Parameter(Mandatory=$true)][string]$OutputPath, [int]$Seconds = 90)
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public static class RelayWindowWatch {
  delegate void Callback(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr mod, Callback cb, uint process, uint thread, uint flags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int count);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  static Callback callback;
  public static void Run(string path, int seconds) {
    using (var writer = new StreamWriter(path, false, new UTF8Encoding(false))) {
      writer.AutoFlush = true;
      callback = (hook, evt, hwnd, obj, child, thread, time) => {
        if (obj != 0 || hwnd == IntPtr.Zero || !IsWindowVisible(hwnd)) return;
        var name = new StringBuilder(256); GetClassName(hwnd, name, 256);
        var cls = name.ToString();
        if (cls != "ConsoleWindowClass" && cls != "CASCADIA_HOSTING_WINDOW_CLASS") return;
        uint pid; GetWindowThreadProcessId(hwnd, out pid);
        writer.WriteLine("{\"time\":\"" + DateTime.UtcNow.ToString("o") + "\",\"pid\":" + pid + ",\"class\":\"" + cls + "\",\"hwnd\":" + hwnd.ToInt64() + "}");
      };
      var handle = SetWinEventHook(0x8002, 0x8002, IntPtr.Zero, callback, 0, 0, 0);
      if (handle == IntPtr.Zero) throw new Exception("SetWinEventHook failed");
      writer.WriteLine("{\"watcher\":\"ready\"}");
      var timer = new Timer(); timer.Interval = seconds * 1000;
      timer.Tick += (sender, args) => Application.ExitThread(); timer.Start();
      Application.Run(); timer.Dispose(); UnhookWinEvent(handle);
      writer.WriteLine("{\"watcher\":\"completed\"}");
    }
  }
}
'@
[RelayWindowWatch]::Run($OutputPath, $Seconds)
