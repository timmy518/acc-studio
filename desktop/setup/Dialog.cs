using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace AccStudio.Setup
{
    // Also built by scripts/docs-shots. The preview has no installation code.
    internal sealed class Dialog : Form
    {
        readonly Dictionary<string, string> strings;
        internal readonly Panel Surface;
        readonly Label heading, detail, version, location, note, state, dotnet, edge, tools, bundled, found, runtime;
        readonly Button install, cancel, language;
        readonly ProgressBar progress;
        readonly bool hasRuntime;
        bool busy, done;
        internal bool English { get; private set; }
        internal bool Ready { get { return done; } }
        internal Action BeginSetup, OpenApp;
        static readonly Color Ink = Color.FromArgb(11,13,16), Card = Color.FromArgb(19,23,29),
            Line = Color.FromArgb(41,48,57), Dim = Color.FromArgb(177,188,201),
            White = Color.FromArgb(243,245,248), Green = Color.FromArgb(155,211,90);

        internal string T(string key)
        {
            string text;
            return English && strings.TryGetValue(key, out text) ? text : key;
        }

        internal Dialog(bool english, bool hasWebView)
        {
            English = english;
            hasRuntime = hasWebView;
            using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("strings.json"))
            using (var reader = new StreamReader(stream, Encoding.UTF8))
                strings = new JavaScriptSerializer().Deserialize<Dictionary<string,string>>(reader.ReadToEnd());
            SuspendLayout();
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            StartPosition = FormStartPosition.CenterScreen;
            AutoScaleDimensions = new SizeF(96,96);
            AutoScaleMode = AutoScaleMode.Dpi;
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            BackColor = Ink;
            AutoScroll = true;
            ClientSize = new Size(594, 430);
            Surface = new Panel { Size = ClientSize, BackColor = Ink };
            Controls.Add(Surface);
            Surface.Controls.Add(new PictureBox { Image = Icon.ToBitmap(), SizeMode = PictureBoxSizeMode.Zoom,
                Bounds = new Rectangle(30, 26, 36, 36) });
            heading = LabelAt(80, 19, 384, 30, 21, White, true);
            version = LabelAt(80, 48, 398, 20, 13, Dim);
            language = ButtonAt(472, 28, 92, 32, false);
            detail = LabelAt(30, 80, 534, 46, 15, White);
            var box = new Panel { Bounds = new Rectangle(30,137,534,120), BackColor = Card };
            Surface.Controls.Add(box);
            dotnet = LabelAt(16, 0, 370, 40, 14, White, false, box);
            edge = LabelAt(16, 40, 370, 40, 14, White, false, box);
            tools = LabelAt(16, 80, 370, 40, 14, White, false, box);
            found = LabelAt(386, 0, 132, 40, 13, Green, true, box);
            runtime = LabelAt(386, 40, 132, 40, 13, Green, true, box);
            bundled = LabelAt(386, 80, 132, 40, 13, Green, true, box);
            found.TextAlign = runtime.TextAlign = bundled.TextAlign = ContentAlignment.MiddleRight;
            foreach (int pos in new int[] { 39, 79 })
                box.Controls.Add(new Panel { Bounds = new Rectangle(16, pos, 502, 1), BackColor = Line });
            location = LabelAt(30, 266, 534, 24, 13, Dim);
            note = LabelAt(30, 296, 534, 42, 14, Dim);
            progress = new ProgressBar { Bounds = new Rectangle(30, 344, 534, 5), Visible = false,
                Style = ProgressBarStyle.Marquee, MarqueeAnimationSpeed = 28 };
            Surface.Controls.Add(progress);
            state = LabelAt(30, 357, 260, 54, 14, Green, true);
            cancel = ButtonAt(304, 366, 116, 40, false);
            install = ButtonAt(432, 366, 132, 40, true);
            language.TabIndex = 2;
            cancel.TabIndex = 1;
            install.TabIndex = 0;
            AcceptButton = install;
            CancelButton = cancel;
            language.Click += delegate { English = !English; RefreshText(); };
            cancel.Click += delegate { if (!busy) Close(); };
            install.Click += delegate {
                if (busy) return;
                if (done) { if (OpenApp != null) OpenApp(); }
                else if (BeginSetup != null) BeginSetup();
            };
            FormClosing += delegate(object sender, FormClosingEventArgs e) {
                if (busy && e.CloseReason == CloseReason.UserClosing) e.Cancel = true;
            };
            Shown += delegate {
                var area = Screen.FromControl(this).WorkingArea;
                if (Height > area.Height || Width > area.Width) {
                    Size = new Size(Math.Min(area.Width, Width), Math.Min(area.Height, Height));
                    CenterToScreen();
                }
            };
            RefreshText();
            ResumeLayout(true);
        }

        Label LabelAt(int x, int y, int w, int h, int size, Color color, bool bold = false, Control parent = null)
        {
            var label = new Label { Bounds = new Rectangle(x,y,w,h),
                Font = new Font("Segoe UI", size, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel),
                ForeColor = color, TextAlign = ContentAlignment.MiddleLeft, UseMnemonic = false };
            (parent ?? Surface).Controls.Add(label);
            return label;
        }

        Button ButtonAt(int x, int y, int w, int h, bool primary)
        {
            var b = new Button { Bounds = new Rectangle(x,y,w,h),
                Font = new Font("Segoe UI", 14, FontStyle.Bold, GraphicsUnit.Pixel),
                BackColor = primary ? Green : Card, ForeColor = primary ? Ink : White,
                FlatStyle = FlatStyle.Flat, UseVisualStyleBackColor = false, Cursor = Cursors.Hand };
            b.FlatAppearance.BorderSize = primary ? 0 : 1;
            b.FlatAppearance.BorderColor = Line;
            b.FlatAppearance.MouseOverBackColor = primary ? Color.FromArgb(181,231,124) : Line;
            Surface.Controls.Add(b);
            return b;
        }

        void RefreshText()
        {
            Text = heading.Text = T("ACC Studio Desktop 설치");
            language.Text = English ? "KO" : "English";
            var v = Assembly.GetExecutingAssembly().GetName().Version;
            version.Text = "Windows x64    ·    " + v.ToString(3);
            detail.Text = done ? T("설치를 마쳤습니다. 기존 서버에 연결하거나 전용 서버를 시작하세요.") :
                T("현재 Windows 계정에 설치하고 시작 메뉴와 바탕 화면에 바로 가기를 만듭니다.");
            dotnet.Text = ".NET Framework 4.8+";
            edge.Text = "Microsoft Edge WebView2";
            tools.Text = T("Node.js 24, jj, Dolt, Windows 터미널 모듈");
            found.Text = T("설치됨");
            runtime.Text = (hasRuntime || done) ? found.Text : T("설치 파일에 포함");
            bundled.Text = done ? found.Text : T("설치 파일에 포함");
            location.Text = T("설치 위치") + @"    %LOCALAPPDATA%\Programs\ACC Studio Desktop";
            note.Text = T("Claude Code, Codex, Antigravity는 CLI 설치와 구독 로그인이 필요합니다.");
            install.Text = done ? T("실행하기") : T("설치하기");
            cancel.Text = done ? T("닫기") : T("취소");
            state.Text = done ? T("설치 완료") : "";
        }

        internal void SetBusy(bool value)
        {
            busy = progress.Visible = value;
            language.Enabled = cancel.Enabled = install.Enabled = !value;
            state.Text = value ? T("설치 파일 확인 중…") : "";
        }
        internal void DisplayStep(string text) { if (busy) state.Text = T(text); }
        internal void Success()
        {
            SetBusy(false);
            done = true;
            RefreshText();
            install.Focus();
        }
    }
}
