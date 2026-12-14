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

        void DisposeView()
        {
            var old = workspace;
            workspace = null;
            failedPage = false;
            lastPage = null;
            if (old == null) return;
            Controls.Remove(old);
            old.Dispose();
        }

        async Task OpenView()
        {
            // The shell is a separate, resource-only document. Never give a
            // chat page, a file preview or an external link its native bridge.
            DisposeView();
            var address = choice.Address;
            string profile = Path.Combine(Runtime.Home, choice.own ? "private" : "connected", choice.port.ToString());
            var env = await CoreWebView2Environment.CreateAsync(null, profile);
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
            core.PermissionRequested += (_, e) => {
                // The runtime prompts for microphone, clipboard and notifications
                // on the selected local origin. No blanket permission grants.
                if (!Runtime.SameOrigin(address, e.Uri)) e.State = CoreWebView2PermissionState.Deny;
            };
            core.HistoryChanged += (_, __) => { if (view == workspace) PaintPanel(); };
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
                if (view == workspace && !closing && e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) {
                    failedPage = true;
                    offline = true;
                    PaintPanel();
                }
            };
            try
            {
                core.NotificationReceived += (_, e) => {
                    if (view != workspace || closing || !Runtime.SameOrigin(address, e.SenderOrigin)) return;
                    var note = e.Notification;
                    string title = note.Title ?? Program.Name, body = note.Body ?? "";
                    e.Handled = true;
                    tray.ShowBalloonTip(5000, title, body.Length == 0 ? title : body, ToolTipIcon.Info);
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
            core.Navigate(address.AbsoluteUri);
        }

        void Retry()
        {
            if (!Connected || workspace?.CoreWebView2 == null) return;
            failedPage = false;
            workspace.CoreWebView2.Navigate(Runtime.SameOrigin(choice.Address, lastPage) ? lastPage : choice.Address.AbsoluteUri);
        }
    }
}
