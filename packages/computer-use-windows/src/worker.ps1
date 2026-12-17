# Neo-owned Windows worker for @ih-neo/computer-use-windows.
# Protocol: UTF-8 JSON Lines on stdin/stdout. The first frame is {"event":"ready","protocol":1,"input":<bool>}.
# Requests: {"id":<number>,"method":<name>,"params":{...}}.
# Responses: {"id":<number>,"ok":true,"result":{...}} or {"id":<number>,"ok":false,"code":"..."}.
# Mode "read-only" (default): enumeration, bounds, UI Automation reads, PrintWindow capture and a
# lock-state probe only. Mode "input" (explicit -Mode input): also guarded system input via SendInput.
# No clipboard, launch, activation, show, foreground change or window mutation exists in this file.
param(
  [ValidateSet('read-only', 'input')]
  [string]$Mode = 'read-only'
)

$ErrorActionPreference = 'Stop'
$script:inputEnabled = ($Mode -eq 'input')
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
        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint desiredAccess);
        [DllImport("user32.dll")]
        private static extern IntPtr GetThreadDesktop(uint threadId);
        [DllImport("user32.dll")]
        private static extern bool CloseDesktop(IntPtr desktop);
        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder info, uint length, out uint needed);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr GetProcessWindowStation();
        [DllImport("user32.dll", EntryPoint = "GetUserObjectInformationW", SetLastError = true)]
        private static extern bool GetWindowStationFlags(IntPtr handle, int index, out USEROBJECTFLAGS info, uint length, out uint needed);

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
        [StructLayout(LayoutKind.Sequential)]
        private struct USEROBJECTFLAGS { public int fInherit; public int fReserved; public uint dwFlags; }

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

        private static string DesktopName(IntPtr desktop)
        {
            if (desktop == IntPtr.Zero) return null;
            try
            {
                uint needed;
                StringBuilder probe = new StringBuilder(256);
                if (GetUserObjectInformationW(desktop, 2, probe, (uint)(probe.Capacity * 2), out needed))
                {
                    string name = probe.ToString();
                    return name.Length == 0 ? null : name;
                }
                if (Marshal.GetLastWin32Error() != 122 || needed <= 2 || needed > 65536) return null;
                StringBuilder full = new StringBuilder((int)(needed / 2) + 1);
                uint ignored;
                if (!GetUserObjectInformationW(desktop, 2, full, (uint)(full.Capacity * 2), out ignored)) return null;
                string expanded = full.ToString();
                return expanded.Length == 0 ? null : expanded;
            }
            catch (Exception) { return null; }
        }

        // Returns 0 only when the active input desktop is confirmed to be this worker's desktop,
        // 1 only when it is positively a secure lock/logon desktop, and 2 (unknown) otherwise.
        // Desktop names are compared in-process and are never returned or logged.
        public static int LockState()
        {
            IntPtr inputDesktop = IntPtr.Zero;
            try
            {
                IntPtr threadDesktop = GetThreadDesktop(GetCurrentThreadId());
                string threadName = DesktopName(threadDesktop);
                if (threadName == null) return 2;
                IntPtr station = GetProcessWindowStation();
                if (station == IntPtr.Zero) return 2;
                USEROBJECTFLAGS stationFlags;
                uint stationNeeded;
                if (!GetWindowStationFlags(station, 1, out stationFlags, (uint)Marshal.SizeOf(typeof(USEROBJECTFLAGS)), out stationNeeded)) return 2;
                if ((stationFlags.dwFlags & 0x0001) == 0) return 2;
                inputDesktop = OpenInputDesktop(0, false, 0x0001);
                if (inputDesktop == IntPtr.Zero) return 2;
                string inputName = DesktopName(inputDesktop);
                if (inputName == null) return 2;
                if (string.Equals(inputName, threadName, StringComparison.OrdinalIgnoreCase)) return 0;
                if (string.Equals(inputName, "Winlogon", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(inputName, "LockApp", StringComparison.OrdinalIgnoreCase)) return 1;
                return 2;
            }
            catch (Exception) { return 2; }
            finally
            {
                if (inputDesktop != IntPtr.Zero)
                {
                    try { CloseDesktop(inputDesktop); } catch (Exception) { }
                }
            }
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

# Compiled only when the worker was explicitly launched with -Mode input.
# This file is ASCII; non-ASCII text arrives as UTF-16 through the protocol.
$inputSource = @'
namespace NeoCuaInput
{
    using System;
    using System.Collections.Generic;
    using System.Diagnostics;
    using System.Globalization;
    using System.Runtime.InteropServices;
    using System.Threading;

    public static class Input
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct INPUTUNION
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public uint type;
            public INPUTUNION u;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);
        [DllImport("user32.dll")]
        private static extern uint MapVirtualKeyW(uint uCode, uint uMapType);
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        private const uint InputMouse = 0;
        private const uint InputKeyboard = 1;
        private const uint FlagMove = 0x0001;
        private const uint LeftDown = 0x0002;
        private const uint LeftUp = 0x0004;
        private const uint RightDown = 0x0008;
        private const uint RightUp = 0x0010;
        private const uint MiddleDown = 0x0020;
        private const uint MiddleUp = 0x0040;
        private const uint FlagWheel = 0x0800;
        private const uint FlagHWheel = 0x1000;
        private const uint VirtualDesk = 0x4000;
        private const uint Absolute = 0x8000;
        private const uint KeyExtended = 0x0001;
        private const uint KeyUp = 0x0002;
        private const uint KeyUnicode = 0x0004;
        private const int MaxHoldMs = 5000;
        private const int MaxTextUnits = 4096;
        private const int MaxWheelSteps = 100;
        private const int WheelDelta = 120;
        private const int DragSteps = 12;
        private const int DragStepDelayMs = 10;
        private const int WheelStepDelayMs = 8;
        private static readonly int CurrentSessionId = ReadCurrentSessionId();

        static Input()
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

        private static NeoCuaReadOnly.WorkerFailure Fail(string code)
        {
            return new NeoCuaReadOnly.WorkerFailure(code);
        }

        private static int ReadCurrentSessionId()
        {
            try { using (Process process = Process.GetCurrentProcess()) { return process.SessionId; } }
            catch (Exception) { return -1; }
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

        private static IntPtr ParseHwnd(string hex)
        {
            if (string.IsNullOrEmpty(hex) || hex.Length > 16) throw Fail("INVALID_ARGUMENT");
            long value;
            if (!long.TryParse(hex, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out value) || value <= 0)
                throw Fail("INVALID_ARGUMENT");
            return new IntPtr(value);
        }

        private static void RequireOwned(IntPtr hwnd, string path)
        {
            if (!IsWindow(hwnd)) throw Fail("WINDOW_NOT_FOUND");
            uint processId;
            GetWindowThreadProcessId(hwnd, out processId);
            string actual = ProcessPath(processId);
            if (actual == null || !string.Equals(actual, path, StringComparison.OrdinalIgnoreCase))
                throw Fail("WINDOW_NOT_FOUND");
        }

        private static IntPtr Prepare(string hwndHex, string path, out RECT rect)
        {
            if (string.IsNullOrWhiteSpace(path)) throw Fail("INVALID_ARGUMENT");
            IntPtr hwnd = ParseHwnd(hwndHex);
            RequireOwned(hwnd, path);
            if (IsIconic(hwnd)) throw Fail("WINDOW_MINIMIZED");
            if (!GetWindowRect(hwnd, out rect)) throw Fail("WINDOW_NOT_FOUND");
            if (rect.Right - rect.Left <= 0 || rect.Bottom - rect.Top <= 0) throw Fail("WINDOW_NOT_FOUND");
            return hwnd;
        }

        private static void RequireForeground(IntPtr hwnd)
        {
            if (GetForegroundWindow() != hwnd) throw Fail("TARGET_NOT_FOREGROUND");
        }

        private static int LocalPixel(int origin, int size, double local)
        {
            if (double.IsNaN(local) || double.IsInfinity(local) || local < 0.0 || local >= (double)size)
                throw Fail("INVALID_ARGUMENT");
            int pixel = (int)Math.Round(local, MidpointRounding.AwayFromZero);
            if (pixel < 0 || pixel >= size) throw Fail("INVALID_ARGUMENT");
            return origin + pixel;
        }

        private static void ToScreen(RECT rect, double x, double y, out int screenX, out int screenY)
        {
            screenX = LocalPixel(rect.Left, rect.Right - rect.Left, x);
            screenY = LocalPixel(rect.Top, rect.Bottom - rect.Top, y);
        }

        private static void ValidatePoint(RECT rect, double x, double y)
        {
            int ignoredX;
            int ignoredY;
            ToScreen(rect, x, y, out ignoredX, out ignoredY);
        }

        private static INPUT MousePacket(uint flags, int dx, int dy, int data)
        {
            INPUT input = new INPUT();
            input.type = InputMouse;
            input.u.mi.dx = dx;
            input.u.mi.dy = dy;
            input.u.mi.mouseData = unchecked((uint)data);
            input.u.mi.dwFlags = flags;
            input.u.mi.time = 0;
            input.u.mi.dwExtraInfo = IntPtr.Zero;
            return input;
        }

        private static INPUT KeyPacket(ushort vk, ushort scan, uint flags)
        {
            INPUT input = new INPUT();
            input.type = InputKeyboard;
            input.u.ki.wVk = vk;
            input.u.ki.wScan = scan;
            input.u.ki.dwFlags = flags;
            input.u.ki.time = 0;
            input.u.ki.dwExtraInfo = IntPtr.Zero;
            return input;
        }

        private static void SendBatch(INPUT[] inputs, int expected)
        {
            if (inputs == null || expected <= 0 || inputs.Length != expected) throw Fail("INPUT_FAILED");
            uint sent = SendInput((uint)expected, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent != (uint)expected) throw Fail("INPUT_FAILED");
        }

        private static void SendOne(INPUT input)
        {
            SendBatch(new INPUT[] { input }, 1);
        }

        private static void SendMouseFlags(uint flags)
        {
            SendOne(MousePacket(flags, 0, 0, 0));
        }

        private static void SendMouseMoveAbsolute(int screenX, int screenY)
        {
            int left = GetSystemMetrics(76);
            int top = GetSystemMetrics(77);
            int width = GetSystemMetrics(78);
            int height = GetSystemMetrics(79);
            if (width <= 1 || height <= 1) throw Fail("INPUT_FAILED");
            long dx = (long)screenX - left;
            long dy = (long)screenY - top;
            if (dx < 0 || dy < 0 || dx >= width || dy >= height) throw Fail("INVALID_ARGUMENT");
            int nx = (int)((dx * 65535L) / (long)(width - 1));
            int ny = (int)((dy * 65535L) / (long)(height - 1));
            SendOne(MousePacket(FlagMove | Absolute | VirtualDesk, nx, ny, 0));
        }

        private static bool IsExtendedVk(int vk)
        {
            switch (vk)
            {
                case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26: case 0x27: case 0x28:
                case 0x2C: case 0x2D: case 0x2E:
                case 0x5B: case 0x5C: case 0x5D:
                case 0x6F: case 0x90:
                case 0xA3: case 0xA5:
                    return true;
                default:
                    return false;
            }
        }

        private static bool IsSupportedKeyVk(int vk)
        {
            if (vk >= 0x41 && vk <= 0x5A) return true;
            if (vk >= 0x30 && vk <= 0x39) return true;
            if (vk >= 0x60 && vk <= 0x6F) return true;
            if (vk >= 0x70 && vk <= 0x87) return true;
            switch (vk)
            {
                case 0x08: case 0x09: case 0x0D: case 0x13: case 0x14: case 0x1B: case 0x20:
                case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26: case 0x27: case 0x28:
                case 0x2C: case 0x2D: case 0x2E:
                case 0x5B: case 0x5D:
                case 0x90: case 0x91:
                case 0xA0: case 0xA2: case 0xA4:
                case 0xBA: case 0xBB: case 0xBC: case 0xBD: case 0xBE: case 0xBF: case 0xC0:
                case 0xDB: case 0xDC: case 0xDD: case 0xDE:
                    return true;
                default:
                    return false;
            }
        }

        private static INPUT VirtualKeyPacket(int vk, bool up)
        {
            uint scan = MapVirtualKeyW((uint)vk, 0);
            uint flags = 0;
            if (IsExtendedVk(vk)) flags |= KeyExtended;
            if (up) flags |= KeyUp;
            return KeyPacket((ushort)vk, (ushort)scan, flags);
        }

        private static void SendVirtualKey(int vk, bool up)
        {
            SendOne(VirtualKeyPacket(vk, up));
        }

        private static void SendUnicodeUnit(ushort unit, bool up)
        {
            uint flags = KeyUnicode;
            if (up) flags |= KeyUp;
            SendOne(KeyPacket(0, unit, flags));
        }

        private static void ButtonFlags(string button, out uint down, out uint up)
        {
            if (button == "left") { down = LeftDown; up = LeftUp; return; }
            if (button == "right") { down = RightDown; up = RightUp; return; }
            if (button == "middle") { down = MiddleDown; up = MiddleUp; return; }
            throw Fail("UNSUPPORTED_INPUT");
        }

        private static int[] NormalizeModifiers(int[] raw, bool allowWin)
        {
            if (raw == null) throw Fail("INVALID_ARGUMENT");
            List<int> result = new List<int>();
            foreach (int vk in raw)
            {
                if (vk != 0xA0 && vk != 0xA2 && vk != 0xA4 && vk != 0x5B) throw Fail("UNSUPPORTED_INPUT");
                if (vk == 0x5B && !allowWin) throw Fail("UNSUPPORTED_INPUT");
                if (!result.Contains(vk)) result.Add(vk);
            }
            return result.ToArray();
        }

        private static void ReleaseModifiersTolerant(List<int> downModifiers)
        {
            for (int i = downModifiers.Count - 1; i >= 0; i--)
            {
                try { SendVirtualKey(downModifiers[i], true); } catch (Exception) { }
            }
        }

        public static int MouseMove(string hwndHex, string path, double x, double y)
        {
            RECT rect;
            IntPtr hwnd = Prepare(hwndHex, path, out rect);
            ValidatePoint(rect, x, y);
            RequireForeground(hwnd);
            int screenX;
            int screenY;
            ToScreen(rect, x, y, out screenX, out screenY);
            SendMouseMoveAbsolute(screenX, screenY);
            return 1;
        }

        public static int Click(string hwndHex, string path, double x, double y, string button, int count, int[] modifiers, int holdMs)
        {
            RECT rect;
            IntPtr hwnd = Prepare(hwndHex, path, out rect);
            if (count != 1 && count != 2) throw Fail("INVALID_ARGUMENT");
            if (holdMs < 0 || holdMs > MaxHoldMs) throw Fail("INVALID_ARGUMENT");
            ValidatePoint(rect, x, y);
            uint downFlag;
            uint upFlag;
            ButtonFlags(button, out downFlag, out upFlag);
            int[] mods = NormalizeModifiers(modifiers, true);
            RequireForeground(hwnd);
            int screenX;
            int screenY;
            ToScreen(rect, x, y, out screenX, out screenY);
            int events = 0;
            bool buttonHeld = false;
            List<int> downModifiers = new List<int>();
            try
            {
                RequireForeground(hwnd);
                SendMouseMoveAbsolute(screenX, screenY);
                events++;
                foreach (int vk in mods)
                {
                    RequireForeground(hwnd);
                    SendVirtualKey(vk, false);
                    downModifiers.Add(vk);
                    events++;
                }
                for (int i = 0; i < count; i++)
                {
                    RequireForeground(hwnd);
                    SendMouseFlags(downFlag);
                    buttonHeld = true;
                    events++;
                    if (holdMs > 0) Thread.Sleep(holdMs);
                    SendMouseFlags(upFlag);
                    buttonHeld = false;
                    events++;
                }
                for (int i = downModifiers.Count - 1; i >= 0; i--)
                {
                    SendVirtualKey(downModifiers[i], true);
                    downModifiers.RemoveAt(i);
                    events++;
                }
                return events;
            }
            finally
            {
                if (buttonHeld)
                {
                    try { SendMouseFlags(upFlag); } catch (Exception) { }
                }
                ReleaseModifiersTolerant(downModifiers);
            }
        }

        public static int Drag(string hwndHex, string path, double fromX, double fromY, double toX, double toY, string button, int[] modifiers)
        {
            RECT rect;
            IntPtr hwnd = Prepare(hwndHex, path, out rect);
            ValidatePoint(rect, fromX, fromY);
            ValidatePoint(rect, toX, toY);
            uint downFlag;
            uint upFlag;
            ButtonFlags(button, out downFlag, out upFlag);
            int[] mods = NormalizeModifiers(modifiers, true);
            RequireForeground(hwnd);
            int startX;
            int startY;
            ToScreen(rect, fromX, fromY, out startX, out startY);
            int events = 0;
            bool buttonHeld = false;
            List<int> downModifiers = new List<int>();
            try
            {
                SendMouseMoveAbsolute(startX, startY);
                events++;
                foreach (int vk in mods)
                {
                    RequireForeground(hwnd);
                    SendVirtualKey(vk, false);
                    downModifiers.Add(vk);
                    events++;
                }
                RequireForeground(hwnd);
                SendMouseFlags(downFlag);
                buttonHeld = true;
                events++;
                for (int step = 1; step <= DragSteps; step++)
                {
                    RequireForeground(hwnd);
                    double t = (double)step / (double)DragSteps;
                    double localX = fromX + (toX - fromX) * t;
                    double localY = fromY + (toY - fromY) * t;
                    int screenX;
                    int screenY;
                    ToScreen(rect, localX, localY, out screenX, out screenY);
                    SendMouseMoveAbsolute(screenX, screenY);
                    events++;
                    if (step < DragSteps) Thread.Sleep(DragStepDelayMs);
                }
                SendMouseFlags(upFlag);
                buttonHeld = false;
                events++;
                for (int i = downModifiers.Count - 1; i >= 0; i--)
                {
                    SendVirtualKey(downModifiers[i], true);
                    downModifiers.RemoveAt(i);
                    events++;
                }
                return events;
            }
            finally
            {
                if (buttonHeld)
                {
                    try { SendMouseFlags(upFlag); } catch (Exception) { }
                }
                ReleaseModifiersTolerant(downModifiers);
            }
        }

        public static int Scroll(string hwndHex, string path, double x, double y, int verticalSteps, int horizontalSteps)
        {
            RECT rect;
            IntPtr hwnd = Prepare(hwndHex, path, out rect);
            ValidatePoint(rect, x, y);
            if (verticalSteps < -MaxWheelSteps || verticalSteps > MaxWheelSteps) throw Fail("INVALID_ARGUMENT");
            if (horizontalSteps < -MaxWheelSteps || horizontalSteps > MaxWheelSteps) throw Fail("INVALID_ARGUMENT");
            if (verticalSteps == 0 && horizontalSteps == 0) throw Fail("INVALID_ARGUMENT");
            RequireForeground(hwnd);
            int screenX;
            int screenY;
            ToScreen(rect, x, y, out screenX, out screenY);
            int events = 0;
            SendMouseMoveAbsolute(screenX, screenY);
            events++;
            int signY = Math.Sign(verticalSteps);
            int countY = Math.Abs(verticalSteps);
            for (int i = 0; i < countY; i++)
            {
                RequireForeground(hwnd);
                SendOne(MousePacket(FlagWheel, 0, 0, signY * WheelDelta));
                events++;
                if (i + 1 < countY) Thread.Sleep(WheelStepDelayMs);
            }
            int signX = Math.Sign(horizontalSteps);
            int countX = Math.Abs(horizontalSteps);
            for (int i = 0; i < countX; i++)
            {
                RequireForeground(hwnd);
                SendOne(MousePacket(FlagHWheel, 0, 0, signX * WheelDelta));
                events++;
                if (i + 1 < countX) Thread.Sleep(WheelStepDelayMs);
            }
            return events;
        }

        public static int TypeText(string hwndHex, string path, string text)
        {
            RECT rect;
            IntPtr hwnd = Prepare(hwndHex, path, out rect);
            if (string.IsNullOrEmpty(text) || text.Length > MaxTextUnits) throw Fail("INVALID_ARGUMENT");
            RequireForeground(hwnd);
            int events = 0;
            for (int i = 0; i < text.Length; i++)
            {
                RequireForeground(hwnd);
                ushort unit = (ushort)text[i];
                SendUnicodeUnit(unit, false);
                SendUnicodeUnit(unit, true);
                events += 2;
            }
            return events;
        }

        public static int PressKey(string hwndHex, string path, int vk, int[] modifiers)
        {
            RECT rect;
            IntPtr hwnd = Prepare(hwndHex, path, out rect);
            if (!IsSupportedKeyVk(vk)) throw Fail("UNSUPPORTED_INPUT");
            int[] mods = NormalizeModifiers(modifiers, false);
            RequireForeground(hwnd);
            int events = 0;
            bool keyHeld = false;
            List<int> downModifiers = new List<int>();
            try
            {
                foreach (int modifier in mods)
                {
                    RequireForeground(hwnd);
                    SendVirtualKey(modifier, false);
                    downModifiers.Add(modifier);
                    events++;
                }
                RequireForeground(hwnd);
                SendVirtualKey(vk, false);
                keyHeld = true;
                events++;
                SendVirtualKey(vk, true);
                keyHeld = false;
                events++;
                for (int i = downModifiers.Count - 1; i >= 0; i--)
                {
                    SendVirtualKey(downModifiers[i], true);
                    downModifiers.RemoveAt(i);
                    events++;
                }
                return events;
            }
            finally
            {
                if (keyHeld)
                {
                    try { SendVirtualKey(vk, true); } catch (Exception) { }
                }
                ReleaseModifiersTolerant(downModifiers);
            }
        }
    }
}
'@

function Write-Frame($frame) {
  # Depth 64 leaves room for the frame wrapper plus the maximum AX depth of 32.
  $outputWriter.WriteLine(($frame | ConvertTo-Json -Depth 64 -Compress))
}

function Invoke-WorkerMethod([string]$method, $params) {
  if ($script:inputEnabled -and (@('listApps', 'listWindows', 'windowSize', 'readAccessibility', 'screenshot', 'lockState') -notcontains $method)) {
    return Invoke-InputWorkerMethod $method $params
  }
  switch ($method) {
    'lockState' {
      $state = [NeoCuaReadOnly.Native]::LockState()
      $locked = $null
      if ($state -eq 0) { $locked = $false }
      elseif ($state -eq 1) { $locked = $true }
      return @{ locked = $locked }
    }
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

function ConvertTo-IntArray($value) {
  $items = @($value)
  $array = New-Object 'System.Int32[]' $items.Count
  for ($i = 0; $i -lt $items.Count; $i++) { $array[$i] = [int]$items[$i] }
  return ,$array
}

function Invoke-InputWorkerMethod([string]$method, $params) {
  switch ($method) {
    'mouseMove' {
      $events = [NeoCuaInput.Input]::MouseMove([string]$params.hwnd, [string]$params.path, [double]$params.x, [double]$params.y)
      return @{ dispatched = $true; events = [int]$events }
    }
    'click' {
      $mods = ConvertTo-IntArray $params.modifiers
      $events = [NeoCuaInput.Input]::Click([string]$params.hwnd, [string]$params.path, [double]$params.x, [double]$params.y, [string]$params.button, [int]$params.count, $mods, [int]$params.holdMs)
      return @{ dispatched = $true; events = [int]$events }
    }
    'drag' {
      $mods = ConvertTo-IntArray $params.modifiers
      $events = [NeoCuaInput.Input]::Drag([string]$params.hwnd, [string]$params.path, [double]$params.fromX, [double]$params.fromY, [double]$params.toX, [double]$params.toY, [string]$params.button, $mods)
      return @{ dispatched = $true; events = [int]$events }
    }
    'scroll' {
      $events = [NeoCuaInput.Input]::Scroll([string]$params.hwnd, [string]$params.path, [double]$params.x, [double]$params.y, [int]$params.verticalSteps, [int]$params.horizontalSteps)
      return @{ dispatched = $true; events = [int]$events }
    }
    'typeText' {
      $events = [NeoCuaInput.Input]::TypeText([string]$params.hwnd, [string]$params.path, [string]$params.text)
      return @{ dispatched = $true; events = [int]$events }
    }
    'pressKey' {
      $mods = ConvertTo-IntArray $params.modifiers
      $events = [NeoCuaInput.Input]::PressKey([string]$params.hwnd, [string]$params.path, [int]$params.vk, $mods)
      return @{ dispatched = $true; events = [int]$events }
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
  if ($script:inputEnabled) {
    Add-Type -TypeDefinition ($nativeSource + "`n" + $inputSource) -ReferencedAssemblies @('UIAutomationClient', 'UIAutomationTypes', 'System.Drawing')
  } else {
    Add-Type -TypeDefinition $nativeSource -ReferencedAssemblies @('UIAutomationClient', 'UIAutomationTypes', 'System.Drawing')
  }
  $loaded = $true
} catch {
  $loaded = $false
}
if (-not $loaded) { exit 1 }

try {
  Write-Frame @{ event = 'ready'; protocol = 1; input = [bool]$script:inputEnabled }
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
