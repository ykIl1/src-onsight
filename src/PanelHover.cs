// The panel tab strip belongs to the workbench, outside the webview. Read
// only the active editor's accessible tab and toolbar geometry. No input
// hooks: the only output to the extension is enter/leave.
using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows;
using System.Windows.Automation;

internal static class PanelHover
{
    private struct Pixel { public int X, Y; }
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Pixel point);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Pixel point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int button);

    private static AutomationElement tab, strip, firstAction;

    private static Rect TitleBounds(IntPtr window)
    {
        if (tab == null)
        {
            var root = AutomationElement.FromHandle(window);
            var candidate = root.FindFirst(TreeScope.Descendants, new AndCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem),
                new PropertyCondition(AutomationElement.NameProperty, "Source Onsight")));
            if (candidate == null) return Rect.Empty;
            var walker = TreeWalker.ControlViewWalker;
            strip = walker.GetParent(candidate);
            if (strip == null || strip.Current.ControlType != ControlType.Tab) return Rect.Empty;
            var actions = walker.GetNextSibling(strip);
            if (actions == null || actions.Current.ControlType != ControlType.ToolBar ||
                !actions.Current.Name.Contains("Context / Relation")) return Rect.Empty;
            firstAction = walker.GetFirstChild(actions);
            if (firstAction == null) return Rect.Empty;
            tab = candidate;
        }

        if (!true.Equals(tab.GetCurrentPropertyValue(SelectionItemPattern.IsSelectedProperty)))
            return Rect.Empty;
        var tabs = strip.Current.BoundingRectangle;
        var button = firstAction.Current.BoundingRectangle;
        if (tabs.IsEmpty || button.IsEmpty || tabs.Right >= button.Left ||
            button.Top >= tabs.Bottom || button.Bottom <= tabs.Top) return Rect.Empty;
        // Include the padding above and below the row, in the same physical
        // coordinate system as GetCursorPos (including negative monitor origins).
        return new Rect(tabs.Right, tabs.Top - tabs.Height / 8,
            button.Left - tabs.Right, tabs.Height * 1.25);
    }

    private static void Watch(uint editorPid)
    {
        var window = IntPtr.Zero;
        var bounds = Rect.Empty;
        bool inside = false;
        int refresh = 0;
        for (;; Thread.Sleep(50))
        {
            uint pid;
            Pixel point;
            var active = GetForegroundWindow();
            bool hit = false;
            if (active != IntPtr.Zero && GetWindowThreadProcessId(active, out pid) != 0 &&
                pid == editorPid && GetCursorPos(out point) &&
                GetAncestor(WindowFromPoint(point), 2) == active &&
                GetAsyncKeyState(1) >= 0 && GetAsyncKeyState(2) >= 0)
            {
                if (active != window)
                {
                    window = active;
                    tab = null;
                    refresh = 0;
                }
                // Reuse the UIA elements across moves. Recheck geometry before
                // announcing an entry, and periodically for layout/DPI changes.
                if (--refresh <= 0 || (!inside && bounds.Contains(point.X, point.Y)))
                {
                    try { bounds = TitleBounds(active); }
                    // A tab switch or a closing window can invalidate any of
                    // these cross-process references between two UIA calls.
                    catch (ElementNotAvailableException) { bounds = Rect.Empty; }
                    catch (InvalidOperationException) { bounds = Rect.Empty; }
                    catch (ArgumentException) { bounds = Rect.Empty; }
                    catch (COMException) { bounds = Rect.Empty; }
                    if (bounds.IsEmpty) tab = null;
                    refresh = bounds.IsEmpty ? 20 : 6;
                }
                hit = bounds.Contains(point.X, point.Y);
            }
            if (inside == hit) continue;
            inside = hit;
            Console.WriteLine(hit ? "1" : "0");
        }
    }

    public static void Main(string[] args)
    {
        uint editorPid;
        if (args.Length != 1 || !uint.TryParse(args[0], out editorPid)) return;
        SetProcessDpiAwarenessContext(new IntPtr(-4)); // Per-monitor DPI aware v2
        var worker = new Thread(() => Watch(editorPid)) { IsBackground = true };
        worker.Start();
        // The pipe closes even on extension host termination.
        Console.ReadLine();
    }
}
