using Microsoft.Win32;
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace AccStudio.Setup
{
    internal static class Setup
    {
        const string Title = "ACC Studio Desktop";
        internal static readonly string Destination = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", Title);
        static readonly string App = Path.Combine(Destination, "ACC Studio.exe");
        static readonly string Node = Path.Combine(Destination, "server", "node.exe");
        static readonly string SystemRoot = Environment.SystemDirectory;
        static readonly Assembly This = Assembly.GetExecutingAssembly();

        static bool HasFramework()
        {
            object release = Registry.GetValue(
                @"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full", "Release", 0);
            return release is int value && value >= 528040;
        }

        static bool HasWebView()
        {
            const string client = @"\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
            foreach (string path in new[] { @"HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node", @"HKEY_CURRENT_USER\Software" })
            {
                string pv = Registry.GetValue(path + client, "pv", null) as string;
                if (Version.TryParse(pv, out Version version) && version.Major > 0) return true;
            }
            return false;
        }

        static bool Running()
        {
            if (Mutex.TryOpenExisting(@"Local\AccStudioDesktop.Instance", out var active))
            {
                active.Dispose();
                return true;
            }
            // An orphaned desktop supervisor can still be using the install
            // directory. Leave it and every other server alone.
            bool found = false;
            foreach (var process in Process.GetProcessesByName("node"))
            {
                using (process)
                {
                    try { if (string.Equals(Node, process.MainModule.FileName, StringComparison.OrdinalIgnoreCase)) found = true; }
                    catch (System.ComponentModel.Win32Exception) { }
                    catch (InvalidOperationException) { }
                }
            }
            return found;
        }

        static void Verify(Stream data, string hash)
        {
            using (var sha = SHA256.Create())
            {
                var actual = BitConverter.ToString(sha.ComputeHash(data)).Replace("-", "");
                if (!string.Equals(actual, hash, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
            }
        }

        // Use a unique directory and exclusive creation. Do not execute a
        // pre-existing file left in a shared directory.
        static FileStream Extract(string folder, string name, string hash)
        {
            string path = Path.Combine(folder, name);
            using (var target = new FileStream(path, FileMode.CreateNew, FileAccess.Write,
                FileShare.None, 128 * 1024, FileOptions.SequentialScan))
            using (var input = This.GetManifestResourceStream(name)) input.CopyTo(target);
            var file = File.OpenRead(path);
            try
            {
                Verify(file, hash);
                return file;
            }
            catch { file.Dispose(); throw; }
        }

        static int Run(string file, string args)
        {
            using (var child = Process.Start(new ProcessStartInfo(file, args)
                { WorkingDirectory = SystemRoot, UseShellExecute = false }))
            {
                child.WaitForExit();
                return child.ExitCode;
            }
        }

        static int Install(IProgress<string> progress, bool verifyOnly)
        {
            string folder = Path.Combine(Path.GetTempPath(), "ACC-Studio-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(folder);
            try
            {
                bool needWebView = verifyOnly || !HasWebView();
                using (var msi = Extract(folder, Payload.MsiName, Payload.Msi))
                using (var runtime = needWebView ? Extract(folder, "WebView2.exe", Payload.Runtime) : null)
                {
                    if (verifyOnly) return 0;
                    if (runtime != null)
                    {
                        progress.Report("WebView2 설치 중…");
                        int result = Run(runtime.Name, "/silent /install");
                        if (result != 0) return result;
                        if (!HasWebView()) return 1603;
                    }
                    progress.Report("ACC Studio 설치 중…");
                    return Run(Path.Combine(SystemRoot, "msiexec.exe"),
                        "/i \"" + msi.Name + "\" /qb! /norestart");
                }
            }
            finally
            {
                // Never recursively remove a temporary directory.
                try { File.Delete(Path.Combine(folder, Payload.MsiName)); } catch (IOException) { }
                try { File.Delete(Path.Combine(folder, "WebView2.exe")); } catch (IOException) { }
                try { Directory.Delete(folder); } catch (IOException) { }
            }
        }

        static void Alert(Dialog form, string message)
        {
            MessageBox.Show(form, message, Title, MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        static async Task Start(Dialog form)
        {
            try
            {
                if (Running())
                {
                    Alert(form, form.T("진행 중인 작업을 마친 뒤 트레이에서 프로그램 종료를 선택하고 다시 시도하세요."));
                    return;
                }
                form.SetBusy(true);
                var progress = new Progress<string>(form.DisplayStep);
                int result = await Task.Run(() => Install(progress, false));
                if (result == 3010 || result == 1641)
                {
                    Alert(form, form.T("Windows를 다시 시작한 뒤 설치 파일을 다시 열어 설치 상태를 확인하세요."));
                    form.SetBusy(false);
                    form.Close();
                    return;
                }
                if (result != 0 || !File.Exists(App))
                {
                    Alert(form, form.T("설치를 완료하지 못했습니다. 디스크 여유 공간과 폴더 권한을 확인하고 다시 시도하세요.") +
                        " (" + result + ")");
                    return;
                }
                using (var exe = File.OpenRead(App)) Verify(exe, Payload.App);
                form.Success();
            }
            catch (InvalidDataException)
            {
                Alert(form, form.T("파일이 원본과 다릅니다. 설치 파일을 다시 받아 주세요."));
            }
            catch (Exception ex)
            {
                Alert(form, form.T("설치를 완료하지 못했습니다. 디스크 여유 공간과 폴더 권한을 확인하고 다시 시도하세요.") +
                    " (" + ex.HResult.ToString("X8") + ")");
            }
            finally { if (!form.IsDisposed && !form.Ready) form.SetBusy(false); }
        }

        static void Launch(Dialog form)
        {
            try
            {
                using (var exe = File.OpenRead(App))
                {
                    Verify(exe, Payload.App);
                    Process.Start(new ProcessStartInfo(App) { WorkingDirectory = Destination, UseShellExecute = false }).Dispose();
                }
                form.Close();
            }
            catch (Exception) { Alert(form, form.T("시작 메뉴에서 ACC Studio Desktop을 실행하세요.")); }
        }

        [STAThread]
        static int Main(string[] args)
        {
            if (args.Length == 1 && args[0] == "--verify")
            {
                try { return Install(null, true); }
                catch (Exception) { return 1; }
            }
            if (args.Length != 0) return 2;
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            bool english = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName != "ko";
            using (var single = new Mutex(true, @"Local\AccStudioDesktop.Setup", out bool first))
            using (var form = new Dialog(english, HasWebView()))
            {
                if (!first) { Alert(form, form.T("설치 프로그램이 이미 열려 있습니다.")); return 2; }
                if (!HasFramework())
                {
                    Alert(form, form.T("Microsoft .NET Framework 4.8 이상을 설치한 뒤 다시 시도하세요.") +
                        "\nhttps://dotnet.microsoft.com/download/dotnet-framework/net48");
                    return 3;
                }
                form.BeginSetup = async () => await Start(form);
                form.OpenApp = () => Launch(form);
                Application.Run(form);
            }
            return 0;
        }
    }
}
