using System;
using System.Drawing;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace AccStudio
{
    internal sealed partial class DesktopWindow
    {
        bool failedPage;
        string lastPage;

        // Keep only a conversation fragment, in the matching WebView2 profile.
        // Never use a stored URL, path, query, access token or text as a target.
        internal static bool ConversationFragment(string value) =>
            System.Text.RegularExpressions.Regex.IsMatch(value ?? "", @"\A#c=[a-zA-Z0-9_.-]{1,160}\z");

        void DisposeView()
        {
            FinishPermission("later");
            permissions = null;
            permissionRead++;
            var old = workspace;
            workspace = null;
            failedPage = false;
            lastPage = null;
            if (old == null) return;
            Controls.Remove(old);
            old.Dispose();
        }

        void LostView(WebView2 view)
        {
            if (closing || view != workspace) return;
            DisposeView();
            if (!pending) Fail(T("작업 공간 창이 닫혔습니다. 서버에 다시 연결하지 않고 창을 열 수 있습니다."));
        }

        async Task OpenView()
        {
            // The shell is a separate, resource-only document. Never give a
            // chat page, a file preview or an external link its native bridge.
            DisposeView();
            var address = choice.Address;
            string profile = Path.Combine(Runtime.Home, choice.own ? "private" : "connected", choice.port.ToString());
            // Catch an unavailable directory before starting a WebView2
            // process. The settings view has its own unaffected profile.
            Directory.CreateDirectory(profile);
            var env = await CoreWebView2Environment.CreateAsync(null, profile);
            string bookmark = Path.Combine(profile, choice.sessions ? "last-account.json" : "last-chat.json");
            string fragment = Runtime.Read<string>(bookmark);
            var view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Ink, Visible = false };
            workspace = view;
            Controls.Add(view);
            view.BringToFront();
            await view.EnsureCoreWebView2Async(env);
            var core = view.CoreWebView2;
            core.Settings.IsWebMessageEnabled = false;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;
            core.Settings.IsBuiltInErrorPageEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.NavigationStarting += (_, e) => {
                if (view == workspace && question != null) {
                    FinishPermission("later");
                    PaintPanel();
                }
                if (Runtime.SameOrigin(address, e.Uri)) return;
                e.Cancel = true;
                string destination = e.Uri;
                if (e.IsUserInitiated && !e.IsRedirected && Runtime.WebLink(destination))
                    BeginInvoke((Action)(() => Program.Open(destination)));
            };
            core.NewWindowRequested += (_, e) => {
                e.Handled = true;
                if (!e.IsUserInitiated || !Runtime.WebLink(e.Uri)) return;
                string url = e.Uri;
                BeginInvoke((Action)(() => Program.Open(url)));
            };
            core.PermissionRequested += (_, e) => OnPermission(view, address, e);
            core.HistoryChanged += (_, __) => { if (view == workspace) PaintPanel(); };
            core.SourceChanged += (_, __) => {
                if (view != workspace || closing || !Runtime.SameOrigin(address, core.Source)) return;
                var page = new Uri(core.Source);
                if (page.AbsolutePath != "/" || page.Query.Length != 0) return;
                string id = page.Fragment;
                if (id.Length > 0 && !ConversationFragment(id)) return;
                if (id == fragment) return;
                try {
                    if (id.Length == 0) File.Delete(bookmark);
                    else Runtime.Write(bookmark, id);
                    fragment = id;
                    lastPage = page.AbsoluteUri;
                }
                catch (IOException) { /* Browsing still works on a read-only profile. */ }
                catch (UnauthorizedAccessException) { }
            };
            core.NavigationCompleted += (_, e) => {
                if (view != workspace || closing || e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
                failedPage = !e.IsSuccess && e.HttpStatusCode == 0;
                if (e.IsSuccess && Runtime.SameOrigin(address, core.Source)) lastPage = core.Source;
                if (failedPage) { offline = true; PaintPanel(); }
            };
            core.DocumentTitleChanged += (_, __) => {
                if (view == workspace && Runtime.SameOrigin(address, core.Source))
                    Text = core.DocumentTitle + "  ·  " + Program.Name;
            };
            core.ProcessFailed += (_, e) => {
                if (view == workspace && !closing && e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited) {
                    BeginInvoke((Action)(() => LostView(view)));
                    return;
                }
                if (view == workspace && !closing && e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) {
                    FinishPermission("later");
                    failedPage = true;
                    offline = true;
                    PaintPanel();
                }
            };
            try
            {
                core.NotificationReceived += (_, e) => {
                    e.Handled = true;
                    if (view != workspace || closing || !Runtime.SameOrigin(address, e.SenderOrigin)) return;
                    var note = e.Notification;
#if INTEGRATION
                    Report("Notification received in the isolated test window");
#else
                    string title = note.Title ?? Program.Name, body = note.Body ?? "";
                    tray.ShowBalloonTip(5000, title, body.Length == 0 ? (title.Length == 0 ? Program.Name : title) : body, ToolTipIcon.Info);
#endif
                    note.ReportShown();
                };
            }
            catch (NotImplementedException) { /* Older runtimes can use their own notification UI. */ }
            view.KeyDown += (_, e) => {
                if (e.Control && e.Shift && e.KeyCode == Keys.D) {
                    e.Handled = true;
                    BeginInvoke((Action)(() => Expand(true)));
                }
            };
            core.Navigate(ConversationFragment(fragment) ? new Uri(address, fragment).AbsoluteUri : address.AbsoluteUri);
        }

        void Retry()
        {
            if (!Connected || workspace?.CoreWebView2 == null) return;
            failedPage = false;
            workspace.CoreWebView2.Navigate(Runtime.SameOrigin(choice.Address, lastPage) ? lastPage : choice.Address.AbsoluteUri);
        }
    }
}
