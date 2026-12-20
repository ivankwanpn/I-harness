# Neo-owned Windows worker for @ih-neo/computer-use-windows.
# Protocol: UTF-8 JSON Lines on stdin/stdout. The first frame is {"event":"ready","protocol":1,"input":<bool>}.
# Requests: {"id":<number>,"method":<name>,"params":{...}}.
# Responses: {"id":<number>,"ok":true,"result":{...}} or {"id":<number>,"ok":false,"code":"..."}.
# Mode "read-only" (default): enumeration, bounds, UI Automation reads, PrintWindow capture and a
# lock-state probe only. Mode "input" (explicit -Mode input): also guarded system input via SendInput,
# retained-snapshot UI Automation element actions and guarded show/activate window lifecycle calls.
# No clipboard, launch or background message input exists in this file.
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
        public bool minimized;
    }

    public sealed class AxNode
    {
        public string role;
        public string name;
        public int index;
        public List<string> states;
        public List<AxNode> children;
    }

    public sealed class AxSnapshot
    {
        public List<AxNode> nodes;
        public bool truncated;
        public bool hasUnreadableElements;
        public string snapshotId;
    }

    // Holds AutomationElement references only for the latest input-mode snapshot. The read-only
    // worker never populates this store; its snapshot IDs are opaque and never exposed by Node.
    public static class SnapshotStore
    {
        private static string currentId = null;
        private static List<AutomationElement> currentElements = new List<AutomationElement>();
        private static string currentHwnd = null;
        private static string currentPath = null;

        public static void Clear()
        {
            currentId = null;
            currentElements = new List<AutomationElement>();
            currentHwnd = null;
            currentPath = null;
        }

        public static void Retain(string snapshotId, List<AutomationElement> elements, string hwndHex, string path)
        {
            Clear();
            if (string.IsNullOrEmpty(snapshotId) || elements == null || string.IsNullOrEmpty(hwndHex) || string.IsNullOrWhiteSpace(path)) return;
            currentId = snapshotId;
            currentElements = new List<AutomationElement>(elements);
            currentHwnd = hwndHex;
            currentPath = path;
        }

        public static AutomationElement Resolve(string snapshotId, int index, string hwndHex, string path)
        {
            if (currentId == null || snapshotId == null || !string.Equals(currentId, snapshotId, StringComparison.Ordinal))
                throw new WorkerFailure("STALE_SNAPSHOT");
            if (currentHwnd == null || !string.Equals(currentHwnd, hwndHex, StringComparison.OrdinalIgnoreCase)
                || currentPath == null || !string.Equals(currentPath, path, StringComparison.OrdinalIgnoreCase))
                throw new WorkerFailure("STALE_SNAPSHOT");
            if (currentElements == null || index < 0 || index >= currentElements.Count) throw new WorkerFailure("STALE_SNAPSHOT");
            AutomationElement element = currentElements[index];
            if (element == null) throw new WorkerFailure("STALE_SNAPSHOT");
            return element;
        }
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
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
        [DllImport("kernel32.dll")]
        private static extern ulong GetTickCount64();

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
        [StructLayout(LayoutKind.Sequential)]
        private struct USEROBJECTFLAGS { public int fInherit; public int fReserved; public uint dwFlags; }
        [StructLayout(LayoutKind.Sequential)]
        private struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }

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

        public static void RequireOwnedWindow(string hwndHex, string path)
        {
            if (string.IsNullOrWhiteSpace(path)) throw new WorkerFailure("INVALID_ARGUMENT");
            IntPtr hwnd = ParseHwnd(hwndHex);
            RequireOwned(hwnd, path);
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

        // Milliseconds since the last system mouse/keyboard input, or -1 when Windows reports no
        // input yet (dwTime == 0). GetLastInputInfo stores the tick count at the last input in a
        // 32-bit DWORD, so unsigned subtraction of the low 32 bits of GetTickCount64 is wrap-safe
        // across the ~49.7-day rollover for any age below 2^32 ms. No input is synthesized here.
        public static long InputActivityAge()
        {
            LASTINPUTINFO info = new LASTINPUTINFO();
            info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
            if (!GetLastInputInfo(ref info)) throw new WorkerFailure("INPUT_ACTIVITY_UNAVAILABLE");
            if (info.dwTime == 0) return -1;
            ulong now = GetTickCount64();
            uint nowLow = unchecked((uint)now);
            uint age = unchecked(nowLow - info.dwTime);
            return (long)age;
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
                entry.minimized = IsIconic(hwnd);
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

        private static string RoleOf(ControlType type)
        {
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
            public bool Retain;
            public List<AutomationElement> Elements;
            private readonly CacheRequest observed = new CacheRequest();

            public Walker()
            {
                // Fetch the fields in the same UIA request that visits each
                // control. Retain full elements only for normal handle use.
                observed.TreeScope = TreeScope.Element;
                observed.AutomationElementMode = AutomationElementMode.Full;
                observed.Add(AutomationElement.ControlTypeProperty);
                observed.Add(AutomationElement.NameProperty);
                observed.Add(TogglePattern.ToggleStateProperty);
                observed.Add(SelectionItemPattern.IsSelectedProperty);
                observed.Add(ExpandCollapsePattern.ExpandCollapseStateProperty);
            }

            // Use only explicit UIA state properties for roles that can expose them.
            // Unsupported properties must not turn into a default false or zero.
            private static object Reported(AutomationElement element, AutomationProperty property, bool root)
            {
                return root ? element.GetCurrentPropertyValue(property, true)
                            : element.GetCachedPropertyValue(property, true);
            }

            private void ReadStates(AutomationElement element, AxNode node, bool root)
            {
                string role = node.role;
                bool toggle = role == "checkbox" || role == "button" || role == "menuitem" ||
                              role == "treeitem" || role == "listitem";
                bool selection = role == "radiobutton" || role == "tabitem" || role == "treeitem" ||
                                 role == "listitem" || role == "dataitem";
                bool expansion = role == "treeitem" || role == "combobox" || role == "menuitem" ||
                                 role == "splitbutton" || role == "button";
                if (!toggle && !selection && !expansion) return;
                try
                {
                    List<string> states = new List<string>();
                    if (toggle)
                    {
                        object state = Reported(element, TogglePattern.ToggleStateProperty, root);
                        if (state is ToggleState)
                        {
                            switch ((ToggleState)state)
                            {
                                case ToggleState.On: states.Add("checked"); break;
                                case ToggleState.Off: states.Add("unchecked"); break;
                                case ToggleState.Indeterminate: states.Add("mixed"); break;
                            }
                        }
                    }
                    if (selection)
                    {
                        object state = Reported(element, SelectionItemPattern.IsSelectedProperty, root);
                        if (state is bool) states.Add((bool)state ? "selected" : "unselected");
                    }
                    if (expansion)
                    {
                        object state = Reported(element, ExpandCollapsePattern.ExpandCollapseStateProperty, root);
                        if (state is ExpandCollapseState)
                        {
                            switch ((ExpandCollapseState)state)
                            {
                                case ExpandCollapseState.Expanded: states.Add("expanded"); break;
                                case ExpandCollapseState.Collapsed: states.Add("collapsed"); break;
                                case ExpandCollapseState.PartiallyExpanded: states.Add("partially-expanded"); break;
                            }
                        }
                    }
                    if (states.Count > 0) node.states = states;
                }
                catch (Exception) { Unreadable = true; }
            }

            public AxNode Visit(AutomationElement element, int depth, bool isRoot)
            {
                string role;
                string name;
                try
                {
                    var info = isRoot ? element.Current : element.Cached;
                    role = RoleOf(info.ControlType);
                    name = info.Name;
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
                node.index = Count - 1;
                ReadStates(element, node, isRoot);
                if (Retain && Elements != null) Elements.Add(element);
                AutomationElement child = null;
                try { child = TreeWalker.ControlViewWalker.GetFirstChild(element, observed); }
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
                    try { next = TreeWalker.ControlViewWalker.GetNextSibling(child, observed); }
                    catch (Exception) { Unreadable = true; break; }
                    child = next;
                }
                if (children != null) node.children = children;
                return node;
            }
        }

        public static AxSnapshot ReadAccessibility(string hwndHex, string path, int maxElements, int maxDepth, bool retain)
        {
            // Every read attempt invalidates the previously retained snapshot, even if it fails.
            SnapshotStore.Clear();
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
            walker.Retain = retain;
            walker.Elements = retain ? new List<AutomationElement>() : null;
            AxNode top = walker.Visit(root, 0, true);
            if (top == null) throw new WorkerFailure("ACCESSIBILITY_UNAVAILABLE");
            AxSnapshot snapshot = new AxSnapshot();
            snapshot.nodes = new List<AxNode>();
            snapshot.nodes.Add(top);
            snapshot.truncated = walker.Truncated;
            snapshot.hasUnreadableElements = walker.Unreadable;
            snapshot.snapshotId = Guid.NewGuid().ToString("N", CultureInfo.InvariantCulture);
            if (retain) SnapshotStore.Retain(snapshot.snapshotId, walker.Elements, hwndHex, path);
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
        private sealed class HeldEntry
        {
            public readonly bool IsMouse;
            public readonly string Button;
            public readonly int Vk;
            private HeldEntry(bool isMouse, string button, int vk)
            {
                IsMouse = isMouse;
                Button = button;
                Vk = vk;
            }
            public static HeldEntry Mouse(string button) { return new HeldEntry(true, button, 0); }
            public static HeldEntry Key(int vk) { return new HeldEntry(false, null, vk); }
        }
        // Ordered down events accepted by SendInput that have no confirmed matching up yet.
        private static readonly List<HeldEntry> Held = new List<HeldEntry>();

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

        private static bool IsHeldButton(string button)
        {
            for (int i = 0; i < Held.Count; i++)
            {
                if (Held[i].IsMouse && string.Equals(Held[i].Button, button, StringComparison.Ordinal)) return true;
            }
            return false;
        }

        private static bool IsHeldKey(int vk)
        {
            for (int i = 0; i < Held.Count; i++)
            {
                if (!Held[i].IsMouse && Held[i].Vk == vk) return true;
            }
            return false;
        }

        private static void RemoveHeldButton(string button)
        {
            for (int i = Held.Count - 1; i >= 0; i--)
            {
                if (Held[i].IsMouse && string.Equals(Held[i].Button, button, StringComparison.Ordinal))
                {
                    Held.RemoveAt(i);
                    return;
                }
            }
        }

        private static void RemoveHeldKey(int vk)
        {
            for (int i = Held.Count - 1; i >= 0; i--)
            {
                if (!Held[i].IsMouse && Held[i].Vk == vk)
                {
                    Held.RemoveAt(i);
                    return;
                }
            }
        }

        private static void RequireNotHeldModifiers(int[] mods)
        {
            for (int i = 0; i < mods.Length; i++)
            {
                if (IsHeldKey(mods[i])) throw Fail("INVALID_ARGUMENT");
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
            // A transient gesture must not press or release a button/modifier tracked as held.
            if (IsHeldButton(button)) throw Fail("INVALID_ARGUMENT");
            RequireNotHeldModifiers(mods);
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
            if (IsHeldButton(button)) throw Fail("INVALID_ARGUMENT");
            RequireNotHeldModifiers(mods);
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
            if (IsHeldKey(vk)) throw Fail("INVALID_ARGUMENT");
            RequireNotHeldModifiers(mods);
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

        public static int ToggleMouse(string hwndHex, string path, string button, string direction)
        {
            RECT rect;
            IntPtr hwnd = Prepare(hwndHex, path, out rect);
            uint downFlag;
            uint upFlag;
            ButtonFlags(button, out downFlag, out upFlag);
            if (direction != "down" && direction != "up") throw Fail("INVALID_ARGUMENT");
            if (direction == "down")
            {
                if (IsHeldButton(button)) throw Fail("INVALID_ARGUMENT");
                RequireForeground(hwnd);
                SendMouseFlags(downFlag);
                Held.Add(HeldEntry.Mouse(button));
                return 1;
            }
            if (!IsHeldButton(button)) throw Fail("INVALID_ARGUMENT");
            RequireForeground(hwnd);
            SendMouseFlags(upFlag);
            RemoveHeldButton(button);
            return 1;
        }

        public static int SendKeyEvent(string hwndHex, string path, int vk, string direction)
        {
            RECT rect;
            IntPtr hwnd = Prepare(hwndHex, path, out rect);
            if (!IsSupportedKeyVk(vk)) throw Fail("UNSUPPORTED_INPUT");
            if (direction != "down" && direction != "up") throw Fail("INVALID_ARGUMENT");
            if (direction == "down")
            {
                if (IsHeldKey(vk)) throw Fail("INVALID_ARGUMENT");
                RequireForeground(hwnd);
                SendVirtualKey(vk, false);
                Held.Add(HeldEntry.Key(vk));
                return 1;
            }
            if (!IsHeldKey(vk)) throw Fail("INVALID_ARGUMENT");
            RequireForeground(hwnd);
            SendVirtualKey(vk, true);
            RemoveHeldKey(vk);
            return 1;
        }

        public static int ReleaseHeld()
        {
            int count = Held.Count;
            if (count == 0) return 0;
            INPUT[] packets = new INPUT[count];
            for (int i = 0; i < count; i++)
            {
                HeldEntry entry = Held[count - 1 - i];
                if (entry.IsMouse)
                {
                    uint downFlag;
                    uint upFlag;
                    ButtonFlags(entry.Button, out downFlag, out upFlag);
                    packets[i] = MousePacket(upFlag, 0, 0, 0);
                }
                else
                {
                    packets[i] = VirtualKeyPacket(entry.Vk, true);
                }
            }
            SendBatch(packets, count);
            Held.Clear();
            return count;
        }
    }
}
'@

# Compiled only when the worker was explicitly launched with -Mode input.
# Guarded UI Automation element actions and window lifecycle methods. No SendInput here.
$actionsSource = @'
namespace NeoCuaInput
{
    using System;
    using System.Runtime.InteropServices;
    using System.Windows.Automation;
    using System.Windows.Automation.Text;

    public static class Actions
    {
        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        private const int MaxValueUnits = 4096;
        private const int MaxSelectTextUnits = 4096;
        private const int MaxTextScanUnits = 65536;
        private const int MaxFindAttempts = 4096;
        private const int SwShowNoActivate = 4;
        private const int SwRestore = 9;

        private static NeoCuaReadOnly.WorkerFailure Fail(string code)
        {
            return new NeoCuaReadOnly.WorkerFailure(code);
        }

        private static void RequireUnlocked()
        {
            if (NeoCuaReadOnly.Native.LockState() != 0) throw Fail("SESSION_LOCKED");
        }

        private static IntPtr ParseHwnd(string hex)
        {
            if (string.IsNullOrEmpty(hex) || hex.Length > 16) throw Fail("INVALID_ARGUMENT");
            long value;
            if (!long.TryParse(hex, System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture, out value) || value <= 0)
                throw Fail("INVALID_ARGUMENT");
            return new IntPtr(value);
        }

        private static AutomationElement Element(string hwndHex, string path, string snapshotId, int index)
        {
            if (string.IsNullOrWhiteSpace(path) || string.IsNullOrEmpty(hwndHex) || string.IsNullOrEmpty(snapshotId) || index < 0)
                throw Fail("INVALID_ARGUMENT");
            NeoCuaReadOnly.Native.RequireOwnedWindow(hwndHex, path);
            return NeoCuaReadOnly.SnapshotStore.Resolve(snapshotId, index, hwndHex, path);
        }

        private static T Pattern<T>(AutomationElement element, AutomationPattern pattern) where T : BasePattern
        {
            object value = null;
            bool supported;
            try { supported = element.TryGetCurrentPattern(pattern, out value); }
            catch (Exception) { throw Fail("ACTION_FAILED"); }
            if (!supported || value == null) throw Fail("UNSUPPORTED_PATTERN");
            T typed = value as T;
            if (typed == null) throw Fail("UNSUPPORTED_PATTERN");
            return typed;
        }

        private static void Run(Action operation)
        {
            try { operation(); }
            catch (NeoCuaReadOnly.WorkerFailure) { throw; }
            catch (Exception) { throw Fail("ACTION_FAILED"); }
        }

        private static int ForegroundState(IntPtr before, IntPtr after)
        {
            if (before == IntPtr.Zero || after == IntPtr.Zero) return -1;
            return before == after ? 0 : 1;
        }

        // Primary action: Invoke, else SelectionItem.Select, else Toggle.Toggle.
        public static int Invoke(string hwndHex, string path, string snapshotId, int index)
        {
            AutomationElement element = Element(hwndHex, path, snapshotId, index);
            RequireUnlocked();
            object value = null;
            bool supported;
            try { supported = element.TryGetCurrentPattern(InvokePattern.Pattern, out value); }
            catch (Exception) { throw Fail("ACTION_FAILED"); }
            if (supported && value is InvokePattern)
            {
                InvokePattern pattern = (InvokePattern)value;
                Run(delegate { pattern.Invoke(); });
                return 1;
            }
            value = null;
            try { supported = element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out value); }
            catch (Exception) { throw Fail("ACTION_FAILED"); }
            if (supported && value is SelectionItemPattern)
            {
                SelectionItemPattern pattern = (SelectionItemPattern)value;
                Run(delegate { pattern.Select(); });
                return 1;
            }
            value = null;
            try { supported = element.TryGetCurrentPattern(TogglePattern.Pattern, out value); }
            catch (Exception) { throw Fail("ACTION_FAILED"); }
            if (supported && value is TogglePattern)
            {
                TogglePattern pattern = (TogglePattern)value;
                Run(delegate { pattern.Toggle(); });
                return 1;
            }
            throw Fail("UNSUPPORTED_PATTERN");
        }

        public static int PerformAction(string hwndHex, string path, string snapshotId, int index, string action)
        {
            if (string.IsNullOrEmpty(action)) throw Fail("INVALID_ARGUMENT");
            AutomationElement element = Element(hwndHex, path, snapshotId, index);
            RequireUnlocked();
            switch (action)
            {
                case "invoke":
                {
                    InvokePattern pattern = Pattern<InvokePattern>(element, InvokePattern.Pattern);
                    Run(delegate { pattern.Invoke(); });
                    return 1;
                }
                case "toggle":
                {
                    TogglePattern pattern = Pattern<TogglePattern>(element, TogglePattern.Pattern);
                    Run(delegate { pattern.Toggle(); });
                    return 1;
                }
                case "expand":
                {
                    ExpandCollapsePattern pattern = Pattern<ExpandCollapsePattern>(element, ExpandCollapsePattern.Pattern);
                    Run(delegate { pattern.Expand(); });
                    return 1;
                }
                case "collapse":
                {
                    ExpandCollapsePattern pattern = Pattern<ExpandCollapsePattern>(element, ExpandCollapsePattern.Pattern);
                    Run(delegate { pattern.Collapse(); });
                    return 1;
                }
                case "select":
                {
                    SelectionItemPattern pattern = Pattern<SelectionItemPattern>(element, SelectionItemPattern.Pattern);
                    Run(delegate { pattern.Select(); });
                    return 1;
                }
                case "addToSelection":
                {
                    SelectionItemPattern pattern = Pattern<SelectionItemPattern>(element, SelectionItemPattern.Pattern);
                    Run(delegate { pattern.AddToSelection(); });
                    return 1;
                }
                case "removeFromSelection":
                {
                    SelectionItemPattern pattern = Pattern<SelectionItemPattern>(element, SelectionItemPattern.Pattern);
                    Run(delegate { pattern.RemoveFromSelection(); });
                    return 1;
                }
                case "scrollIntoView":
                {
                    ScrollItemPattern pattern = Pattern<ScrollItemPattern>(element, ScrollItemPattern.Pattern);
                    Run(delegate { pattern.ScrollIntoView(); });
                    return 1;
                }
                default:
                    throw Fail("UNSUPPORTED_ACTION");
            }
        }

        public static int SetValue(string hwndHex, string path, string snapshotId, int index, string value)
        {
            if (value == null || value.Length > MaxValueUnits) throw Fail("INVALID_ARGUMENT");
            AutomationElement element = Element(hwndHex, path, snapshotId, index);
            RequireUnlocked();
            ValuePattern pattern = Pattern<ValuePattern>(element, ValuePattern.Pattern);
            bool readOnly;
            try { readOnly = pattern.Current.IsReadOnly; }
            catch (Exception) { throw Fail("ACTION_FAILED"); }
            if (readOnly) throw Fail("READ_ONLY");
            Run(delegate { pattern.SetValue(value); });
            return 1;
        }

        private static TextPatternRange FindRange(TextPatternRange document, string text, int expectedStart)
        {
            TextPatternRange search = document.Clone();
            for (int attempt = 0; attempt < MaxFindAttempts; attempt++)
            {
                TextPatternRange found = search.FindText(text, false, false);
                if (found == null) return null;
                TextPatternRange before = document.Clone();
                before.MoveEndpointByRange(TextPatternRangeEndpoint.End, found, TextPatternRangeEndpoint.Start);
                string prefix = before.GetText(MaxTextScanUnits + 1);
                string candidate = found.GetText(text.Length + 1);
                if (prefix != null && prefix.Length == expectedStart
                    && candidate != null && string.Equals(candidate, text, StringComparison.Ordinal))
                    return found;
                TextPatternRange oldStart = search.Clone();
                search.MoveEndpointByRange(TextPatternRangeEndpoint.Start, found, TextPatternRangeEndpoint.Start);
                search.MoveEndpointByUnit(TextPatternRangeEndpoint.Start, TextUnit.Character, 1);
                if (search.CompareEndpoints(TextPatternRangeEndpoint.Start, oldStart, TextPatternRangeEndpoint.Start) <= 0) return null;
            }
            return null;
        }

        public static int SelectText(string hwndHex, string path, string snapshotId, int index, string text, string mode)
        {
            if (string.IsNullOrEmpty(text) || text.Length > MaxSelectTextUnits) throw Fail("INVALID_ARGUMENT");
            if (mode != "select" && mode != "before" && mode != "after") throw Fail("INVALID_ARGUMENT");
            AutomationElement element = Element(hwndHex, path, snapshotId, index);
            RequireUnlocked();
            TextPattern pattern = Pattern<TextPattern>(element, TextPattern.Pattern);
            TextPatternRange selected = null;
            try
            {
                SupportedTextSelection supported = pattern.SupportedTextSelection;
                if (supported == SupportedTextSelection.None) throw Fail("UNSUPPORTED_PATTERN");
                TextPatternRange document = pattern.DocumentRange;
                if (document == null) throw Fail("ACTION_FAILED");
                string content = document.GetText(MaxTextScanUnits + 1);
                if (content == null) content = "";
                if (content.Length > MaxTextScanUnits) throw Fail("TEXT_TOO_LONG");
                int expectedStart = content.IndexOf(text, StringComparison.Ordinal);
                if (expectedStart < 0) throw Fail("TEXT_NOT_FOUND");
                selected = FindRange(document, text, expectedStart);
                if (selected == null) throw Fail("TEXT_NOT_FOUND");
                if (mode == "before")
                    selected.MoveEndpointByRange(TextPatternRangeEndpoint.End, selected, TextPatternRangeEndpoint.Start);
                else if (mode == "after")
                    selected.MoveEndpointByRange(TextPatternRangeEndpoint.Start, selected, TextPatternRangeEndpoint.End);
            }
            catch (NeoCuaReadOnly.WorkerFailure) { throw; }
            catch (Exception) { throw Fail("ACTION_FAILED"); }
            Run(delegate { selected.Select(); });
            return 1;
        }

        // Foreground activation: restore a minimized window, then require the target to become
        // foreground. Never uses SendInput. Returns -1 unknown, 0 unchanged, 1 changed.
        public static int Activate(string hwndHex, string path)
        {
            if (string.IsNullOrWhiteSpace(path) || string.IsNullOrEmpty(hwndHex)) throw Fail("INVALID_ARGUMENT");
            RequireUnlocked();
            IntPtr hwnd = ParseHwnd(hwndHex);
            NeoCuaReadOnly.Native.RequireOwnedWindow(hwndHex, path);
            IntPtr before = GetForegroundWindow();
            bool iconic;
            try { iconic = IsIconic(hwnd); }
            catch (Exception) { throw Fail("ACTION_FAILED"); }
            if (iconic)
            {
                try { ShowWindowAsync(hwnd, SwRestore); }
                catch (Exception) { throw Fail("ACTION_FAILED"); }
            }
            if (GetForegroundWindow() != hwnd)
            {
                bool raised;
                try { raised = SetForegroundWindow(hwnd); }
                catch (Exception) { throw Fail("FOREGROUND_DENIED"); }
                if (!raised) throw Fail("FOREGROUND_DENIED");
            }
            IntPtr after = GetForegroundWindow();
            if (after != hwnd) throw Fail("FOREGROUND_DENIED");
            return ForegroundState(before, after);
        }

        // Background show/restore without requesting foreground: SW_SHOWNOACTIVATE via the
        // asynchronous window call. Returns -1 unknown, 0 unchanged, 1 changed.
        public static int Show(string hwndHex, string path)
        {
            if (string.IsNullOrWhiteSpace(path) || string.IsNullOrEmpty(hwndHex)) throw Fail("INVALID_ARGUMENT");
            RequireUnlocked();
            IntPtr hwnd = ParseHwnd(hwndHex);
            NeoCuaReadOnly.Native.RequireOwnedWindow(hwndHex, path);
            IntPtr before = GetForegroundWindow();
            bool shown;
            try { shown = ShowWindowAsync(hwnd, SwShowNoActivate); }
            catch (Exception) { throw Fail("SHOW_FAILED"); }
            if (!shown) throw Fail("SHOW_FAILED");
            IntPtr after = GetForegroundWindow();
            return ForegroundState(before, after);
        }
    }
}
'@

function Write-Frame($frame) {
  # Depth 64 leaves room for the frame wrapper plus the maximum AX depth of 32.
  $outputWriter.WriteLine(($frame | ConvertTo-Json -Depth 64 -Compress))
}

function Invoke-WorkerMethod([string]$method, $params) {
  if ($script:inputEnabled -and (@('listApps', 'listWindows', 'windowSize', 'readAccessibility', 'screenshot', 'lockState', 'activity') -notcontains $method)) {
    return Invoke-InputWorkerMethod $method $params
  }
  switch ($method) {
    'activity' {
      $age = [NeoCuaReadOnly.Native]::InputActivityAge()
      $ageMs = $null
      if ($age -ge 0) { $ageMs = [long]$age }
      return @{ ageMs = $ageMs }
    }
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
      $snap = [NeoCuaReadOnly.Native]::ReadAccessibility([string]$params.hwnd, [string]$params.path, $maxElements, $maxDepth, [bool]$script:inputEnabled)
      return @{ nodes = $snap.nodes; truncated = [bool]$snap.truncated; hasUnreadableElements = [bool]$snap.hasUnreadableElements; snapshotId = [string]$snap.snapshotId }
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
    'toggleMouse' {
      $events = [NeoCuaInput.Input]::ToggleMouse([string]$params.hwnd, [string]$params.path, [string]$params.button, [string]$params.direction)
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
    'sendKeyEvent' {
      $events = [NeoCuaInput.Input]::SendKeyEvent([string]$params.hwnd, [string]$params.path, [int]$params.vk, [string]$params.direction)
      return @{ dispatched = $true; events = [int]$events }
    }
    'releaseHeld' {
      $released = [NeoCuaInput.Input]::ReleaseHeld()
      return @{ dispatched = $true; released = [int]$released; remaining = 0 }
    }
    'invoke' {
      [void][NeoCuaInput.Actions]::Invoke([string]$params.hwnd, [string]$params.path, [string]$params.snapshotId, [int]$params.index)
      return @{ dispatched = $true; events = 1 }
    }
    'performAction' {
      [void][NeoCuaInput.Actions]::PerformAction([string]$params.hwnd, [string]$params.path, [string]$params.snapshotId, [int]$params.index, [string]$params.action)
      return @{ dispatched = $true; events = 1 }
    }
    'setValue' {
      [void][NeoCuaInput.Actions]::SetValue([string]$params.hwnd, [string]$params.path, [string]$params.snapshotId, [int]$params.index, [string]$params.value)
      return @{ dispatched = $true; events = 1 }
    }
    'selectText' {
      [void][NeoCuaInput.Actions]::SelectText([string]$params.hwnd, [string]$params.path, [string]$params.snapshotId, [int]$params.index, [string]$params.text, [string]$params.mode)
      return @{ dispatched = $true; events = 1 }
    }
    'activate' {
      $state = [NeoCuaInput.Actions]::Activate([string]$params.hwnd, [string]$params.path)
      $changed = $null
      if ($state -eq 0) { $changed = $false } elseif ($state -eq 1) { $changed = $true }
      return @{ dispatched = $true; foregroundChanged = $changed }
    }
    'show' {
      $state = [NeoCuaInput.Actions]::Show([string]$params.hwnd, [string]$params.path)
      $changed = $null
      if ($state -eq 0) { $changed = $false } elseif ($state -eq 1) { $changed = $true }
      return @{ dispatched = $true; foregroundChanged = $changed }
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
    Add-Type -TypeDefinition ($nativeSource + "`n" + $inputSource + "`n" + $actionsSource) -ReferencedAssemblies @('UIAutomationClient', 'UIAutomationTypes', 'System.Drawing')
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
