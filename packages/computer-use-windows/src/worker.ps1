# Neo-owned read-only Windows worker for @ih-neo/computer-use-windows.
# Protocol: UTF-8 JSON Lines on stdin/stdout. The first frame is {"event":"ready","protocol":1}.
# Requests: {"id":<number>,"method":<name>,"params":{...}}.
# Responses: {"id":<number>,"ok":true,"result":{...}} or {"id":<number>,"ok":false,"code":"..."}.
# Only enumeration, bounds, UI Automation reads and PrintWindow capture are implemented.
# No input, clipboard, launch, activation, show or window mutation exists in this file.
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$inputReader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8, $false)
$outputWriter = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$outputWriter.AutoFlush = $true

$nativeSource = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

namespace NeoCuaReadOnly
{
    public sealed class WorkerFailure : Exception
    {
        public string Code { get; private set; }
        public WorkerFailure(string code) : base(code) { Code = code; }
    }

    public sealed class AppEntry
    {
        public string path;
        public string name;
        public int pid;
    }

    public sealed class WindowEntry
    {
        public string hwnd;
        public string title;
    }

    public sealed class AxNode
    {
        public string role;
        public string name;
        public List<AxNode> children;
    }

    public sealed class AxSnapshot
    {
        public List<AxNode> nodes;
        public bool truncated;
        public bool hasUnreadableElements;
    }

    public sealed class WindowSizeInfo
    {
        public int width;
        public int height;
    }

    public sealed class ScreenshotInfo
    {
        public string png;
        public int width;
        public int height;
    }

    public static class Native
    {
        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextLengthW(IntPtr hWnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int maxCount);
        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
        [DllImport("user32.dll")]
        private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

        private const int MaxTitle = 512;
        private const int MaxName = 1000;
        private const uint PwRenderFullContent = 2;
        private static readonly int CurrentSessionId = ReadCurrentSessionId();
        private static readonly int CurrentProcessId = ReadCurrentProcessId();

        static Native()
        {
            try
            {
                if (!SetProcessDpiAwarenessContext(new IntPtr(-4)))
                {
                    try { SetProcessDPIAware(); } catch (Exception) { }
                }
            }
            catch (Exception)
            {
                try { SetProcessDPIAware(); } catch (Exception) { }
            }
        }

        private static int ReadCurrentSessionId()
        {
            try { using (Process process = Process.GetCurrentProcess()) { return process.SessionId; } }
            catch (Exception) { return -1; }
        }

        private static int ReadCurrentProcessId()
        {
            try { using (Process process = Process.GetCurrentProcess()) { return process.Id; } }
            catch (Exception) { return -1; }
        }

        private static List<IntPtr> TopLevelWindows()
        {
            List<IntPtr> handles = new List<IntPtr>();
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) { handles.Add(hWnd); return true; }, IntPtr.Zero);
            return handles;
        }

        private static string ProcessPath(uint processId)
        {
            try
            {
                using (Process process = Process.GetProcessById((int)processId))
                {
                    if (process.SessionId != CurrentSessionId) return null;
                    ProcessModule module = process.MainModule;
                    if (module == null) return null;
                    string path = module.FileName;
                    return string.IsNullOrWhiteSpace(path) ? null : path;
                }
            }
            catch (Exception) { return null; }
        }

        private static string WindowTitle(IntPtr hwnd)
        {
            int length = GetWindowTextLengthW(hwnd);
            if (length <= 0) return "";
            if (length > MaxTitle) length = MaxTitle;
            StringBuilder text = new StringBuilder(length + 1);
            GetWindowTextW(hwnd, text, text.Capacity);
            return text.ToString().Trim();
        }

        private static string DisplayName(string path)
        {
            try
            {
                string description = FileVersionInfo.GetVersionInfo(path).FileDescription;
                if (!string.IsNullOrWhiteSpace(description))
                {
                    string trimmed = description.Trim();
                    if (trimmed.Length > 200) trimmed = trimmed.Substring(0, 200);
                    return trimmed;
                }
            }
            catch (Exception) { }
            return Path.GetFileNameWithoutExtension(path);
        }

        private static IntPtr ParseHwnd(string hex)
        {
            if (string.IsNullOrEmpty(hex) || hex.Length > 16) throw new WorkerFailure("INVALID_ARGUMENT");
            long value;
            if (!long.TryParse(hex, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out value) || value <= 0)
                throw new WorkerFailure("INVALID_ARGUMENT");
            return new IntPtr(value);
        }

        private static void RequireOwned(IntPtr hwnd, string path)
        {
            if (!IsWindow(hwnd)) throw new WorkerFailure("WINDOW_NOT_FOUND");
            uint processId;
            GetWindowThreadProcessId(hwnd, out processId);
            string actual = ProcessPath(processId);
            if (actual == null || !string.Equals(actual, path, StringComparison.OrdinalIgnoreCase))
                throw new WorkerFailure("WINDOW_NOT_FOUND");
        }

        public static AppEntry[] ListApps()
        {
            Dictionary<string, AppEntry> grouped = new Dictionary<string, AppEntry>(StringComparer.OrdinalIgnoreCase);
            List<IntPtr> handles = TopLevelWindows();
            foreach (IntPtr hwnd in handles)
            {
                if (!IsWindowVisible(hwnd)) continue;
                if (GetWindowTextLengthW(hwnd) <= 0) continue;
                uint processId;
                GetWindowThreadProcessId(hwnd, out processId);
                if (processId == 0 || processId == (uint)CurrentProcessId) continue;
                string path = ProcessPath(processId);
                if (path == null) continue;
                if (!grouped.ContainsKey(path))
                {
                    AppEntry entry = new AppEntry();
                    entry.path = path;
                    entry.name = DisplayName(path);
                    entry.pid = (int)processId;
                    grouped.Add(path, entry);
                }
            }
            List<AppEntry> result = new List<AppEntry>(grouped.Values);
            result.Sort(delegate(AppEntry a, AppEntry b)
            {
                int byName = string.Compare(a.name, b.name, StringComparison.OrdinalIgnoreCase);
                return byName != 0 ? byName : string.Compare(a.path, b.path, StringComparison.OrdinalIgnoreCase);
            });
            return result.ToArray();
        }

        public static WindowEntry[] ListWindows(string path)
        {
            if (string.IsNullOrWhiteSpace(path)) throw new WorkerFailure("INVALID_ARGUMENT");
            List<WindowEntry> result = new List<WindowEntry>();
            List<IntPtr> handles = TopLevelWindows();
            foreach (IntPtr hwnd in handles)
            {
                if (!IsWindowVisible(hwnd)) continue;
                uint processId;
                GetWindowThreadProcessId(hwnd, out processId);
                if (processId == 0 || processId == (uint)CurrentProcessId) continue;
                string actual = ProcessPath(processId);
                if (actual == null || !string.Equals(actual, path, StringComparison.OrdinalIgnoreCase)) continue;
                WindowEntry entry = new WindowEntry();
                entry.hwnd = hwnd.ToInt64().ToString("x", CultureInfo.InvariantCulture);
                entry.title = WindowTitle(hwnd);
                result.Add(entry);
            }
            return result.ToArray();
        }

        public static WindowSizeInfo WindowSize(string hwndHex, string path)
        {
            IntPtr hwnd = ParseHwnd(hwndHex);
            RequireOwned(hwnd, path);
            RECT rect;
            if (!GetWindowRect(hwnd, out rect)) throw new WorkerFailure("WINDOW_NOT_FOUND");
            int width = rect.Right - rect.Left;
            int height = rect.Bottom - rect.Top;
            if (width <= 0 || height <= 0) throw new WorkerFailure("WINDOW_NOT_FOUND");
            WindowSizeInfo info = new WindowSizeInfo();
            info.width = width;
            info.height = height;
            return info;
        }

        private static string RoleOf(AutomationElement element)
        {
            ControlType type = element.Current.ControlType;
            if (type != null)
            {
                string name = type.ProgrammaticName;
                if (name == null) name = "";
                if (name.StartsWith("ControlType.", StringComparison.Ordinal)) name = name.Substring(12);
                if (name.Length > 64) name = name.Substring(0, 64);
                if (name.Length > 0) return name.ToLowerInvariant();
            }
            return "element";
        }

        private sealed class Walker
        {
            public int MaxElements;
            public int MaxDepth;
            public int Count;
            public bool Truncated;
            public bool Unreadable;

            public AxNode Visit(AutomationElement element, int depth, bool isRoot)
            {
                string role;
                string name;
                try
                {
                    role = RoleOf(element);
                    name = element.Current.Name;
                    if (name == null) name = "";
                    name = name.Trim();
                    if (name.Length > MaxName)
                    {
                        name = name.Substring(0, MaxName);
                        Truncated = true;
                    }
                }
                catch (Exception)
                {
                    if (isRoot) throw new WorkerFailure("ACCESSIBILITY_UNAVAILABLE");
                    Unreadable = true;
                    return null;
                }
                if (Count >= MaxElements)
                {
                    Truncated = true;
                    return null;
                }
                Count++;
                AxNode node = new AxNode();
                node.role = role;
                node.name = name;
                AutomationElement child = null;
                try { child = TreeWalker.ControlViewWalker.GetFirstChild(element); }
                catch (Exception) { Unreadable = true; }
                if (child == null) return node;
                if (depth >= MaxDepth)
                {
                    Truncated = true;
                    return node;
                }
                List<AxNode> children = null;
                while (child != null)
                {
                    if (Count >= MaxElements)
                    {
                        Truncated = true;
                        break;
                    }
                    AxNode visited = Visit(child, depth + 1, false);
                    if (visited != null)
                    {
                        if (children == null) children = new List<AxNode>();
                        children.Add(visited);
                    }
                    AutomationElement next = null;
                    try { next = TreeWalker.ControlViewWalker.GetNextSibling(child); }
                    catch (Exception) { Unreadable = true; break; }
                    child = next;
                }
                if (children != null) node.children = children;
                return node;
            }
        }

        public static AxSnapshot ReadAccessibility(string hwndHex, string path, int maxElements, int maxDepth)
        {
            IntPtr hwnd = ParseHwnd(hwndHex);
            RequireOwned(hwnd, path);
            if (maxElements < 1) maxElements = 1;
            if (maxElements > 1000) maxElements = 1000;
            if (maxDepth < 0) maxDepth = 0;
            if (maxDepth > 32) maxDepth = 32;
            AutomationElement root = null;
            try { root = AutomationElement.FromHandle(hwnd); }
            catch (Exception) { throw new WorkerFailure("ACCESSIBILITY_UNAVAILABLE"); }
            if (root == null) throw new WorkerFailure("ACCESSIBILITY_UNAVAILABLE");
            Walker walker = new Walker();
            walker.MaxElements = maxElements;
            walker.MaxDepth = maxDepth;
            AxNode top = walker.Visit(root, 0, true);
            if (top == null) throw new WorkerFailure("ACCESSIBILITY_UNAVAILABLE");
            AxSnapshot snapshot = new AxSnapshot();
            snapshot.nodes = new List<AxNode>();
            snapshot.nodes.Add(top);
            snapshot.truncated = walker.Truncated;
            snapshot.hasUnreadableElements = walker.Unreadable;
            return snapshot;
        }

        public static ScreenshotInfo Capture(string hwndHex, string path)
        {
            IntPtr hwnd = ParseHwnd(hwndHex);
            RequireOwned(hwnd, path);
            if (IsIconic(hwnd)) throw new WorkerFailure("SCREENSHOT_UNAVAILABLE");
            RECT before;
            if (!GetWindowRect(hwnd, out before)) throw new WorkerFailure("WINDOW_NOT_FOUND");
            int width = before.Right - before.Left;
            int height = before.Bottom - before.Top;
            if (width <= 0 || height <= 0 || width > 16384 || height > 16384 || (long)width * height > 67108864L)
                throw new WorkerFailure("SCREENSHOT_UNAVAILABLE");
            try
            {
                using (Bitmap bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb))
                {
                    using (Graphics graphics = Graphics.FromImage(bitmap))
                    {
                        IntPtr hdc = graphics.GetHdc();
                        bool drawn;
                        try
                        {
                            drawn = PrintWindow(hwnd, hdc, PwRenderFullContent);
                            if (!drawn) drawn = PrintWindow(hwnd, hdc, 0);
                        }
                        finally { graphics.ReleaseHdc(hdc); }
                        if (!drawn) throw new WorkerFailure("SCREENSHOT_UNAVAILABLE");
                    }
                    RECT after;
                    if (!IsWindow(hwnd) || !GetWindowRect(hwnd, out after)
                        || after.Left != before.Left || after.Top != before.Top
                        || after.Right != before.Right || after.Bottom != before.Bottom)
                        throw new WorkerFailure("WINDOW_CHANGED");
                    using (MemoryStream stream = new MemoryStream())
                    {
                        bitmap.Save(stream, ImageFormat.Png);
                        byte[] encoded = stream.ToArray();
                        if (encoded.Length > 11534336) throw new WorkerFailure("SCREENSHOT_UNAVAILABLE");
                        ScreenshotInfo info = new ScreenshotInfo();
                        info.png = Convert.ToBase64String(encoded);
                        info.width = width;
                        info.height = height;
                        return info;
                    }
                }
            }
            catch (WorkerFailure) { throw; }
            catch (Exception) { throw new WorkerFailure("SCREENSHOT_UNAVAILABLE"); }
        }
    }
}
'@

function Write-Frame($frame) {
  # Depth 64 leaves room for the frame wrapper plus the maximum AX depth of 32.
  $outputWriter.WriteLine(($frame | ConvertTo-Json -Depth 64 -Compress))
}

function Invoke-WorkerMethod([string]$method, $params) {
  switch ($method) {
    'listApps' {
      $apps = [NeoCuaReadOnly.Native]::ListApps()
      return @{ apps = $apps }
    }
    'listWindows' {
      $path = [string]$params.path
      $windows = [NeoCuaReadOnly.Native]::ListWindows($path)
      return @{ windows = $windows }
    }
    'windowSize' {
      $size = [NeoCuaReadOnly.Native]::WindowSize([string]$params.hwnd, [string]$params.path)
      return @{ width = $size.width; height = $size.height }
    }
    'readAccessibility' {
      $maxElements = 250
      $maxDepth = 8
      if ($null -ne $params.maxElements) { $maxElements = [int]$params.maxElements }
      if ($null -ne $params.maxDepth) { $maxDepth = [int]$params.maxDepth }
      $snap = [NeoCuaReadOnly.Native]::ReadAccessibility([string]$params.hwnd, [string]$params.path, $maxElements, $maxDepth)
      return @{ nodes = $snap.nodes; truncated = [bool]$snap.truncated; hasUnreadableElements = [bool]$snap.hasUnreadableElements }
    }
    'screenshot' {
      $shot = [NeoCuaReadOnly.Native]::Capture([string]$params.hwnd, [string]$params.path)
      return @{ png = $shot.png; width = $shot.width; height = $shot.height }
    }
    default {
      throw (New-Object NeoCuaReadOnly.WorkerFailure('INVALID_ARGUMENT'))
    }
  }
}

$loaded = $false
try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type -AssemblyName System.Drawing
  Add-Type -TypeDefinition $nativeSource -ReferencedAssemblies @('UIAutomationClient', 'UIAutomationTypes', 'System.Drawing')
  $loaded = $true
} catch {
  $loaded = $false
}
if (-not $loaded) { exit 1 }

try {
  Write-Frame @{ event = 'ready'; protocol = 1 }
  while ($true) {
    $line = $inputReader.ReadLine()
    if ($null -eq $line) { break }
    if ($line.Length -eq 0) { continue }
    if ($line.Length -gt 2097152) { break }
    $request = $null
    try { $request = $line | ConvertFrom-Json } catch { break }
    if ($null -eq $request -or $null -eq $request.id -or $null -eq $request.method) { break }
    $id = $request.id
    $method = [string]$request.method
    $params = $request.params
    try {
      $result = Invoke-WorkerMethod $method $params
      Write-Frame @{ id = $id; ok = $true; result = $result }
    } catch {
      $failureCode = 'NATIVE_OPERATION'
      $ex = $_.Exception
      while ($null -ne $ex -and $ex.GetType().FullName -ne 'NeoCuaReadOnly.WorkerFailure' -and $null -ne $ex.InnerException) {
        $ex = $ex.InnerException
      }
      if ($null -ne $ex -and $ex.GetType().FullName -eq 'NeoCuaReadOnly.WorkerFailure') {
        $failureCode = [string]$ex.Code
      }
      Write-Frame @{ id = $id; ok = $false; code = $failureCode }
    }
  }
} finally {
  try { $outputWriter.Dispose() } catch { }
  try { $inputReader.Dispose() } catch { }
}
