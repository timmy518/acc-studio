// Windows PowerShell starts the test process hidden. CloseMainWindow ignores
// invisible windows. Request the usual form close, scoped to our own test PID.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class RunnerWindow
{
    delegate bool Visit(IntPtr window, IntPtr data);

    [DllImport("user32.dll")]
    static extern bool EnumThreadWindows(uint id, Visit callback, IntPtr data);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr window, StringBuilder title, int length);

    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);

    public static bool Close(Process test)
    {
        if (test.HasExited) return false;
        const uint WM_CLOSE = 0x0010;
        bool sent = false;
        foreach (ProcessThread thread in test.Threads)
        {
            EnumThreadWindows((uint)thread.Id, delegate(IntPtr window, IntPtr data) {
                uint owner;
                var title = new StringBuilder(128);
                if (GetWindowThreadProcessId(window, out owner) != 0 && owner == test.Id &&
                    GetWindowText(window, title, title.Capacity) > 0 && title.ToString() == "ACC Studio Desktop" &&
                    !test.HasExited)
                    sent = PostMessage(window, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                return !sent;
            }, IntPtr.Zero);
            if (sent) return true;
        }
        return false;
    }
}
