'use strict';

// Compiled locally by the x64 .NET Framework compiler. Keep this source C# 5 compatible.
const CS_SOURCE = String.raw`using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

internal static class Sandbox {
    const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 8, JOB_OBJECT_LIMIT_JOB_MEMORY = 0x200,
        JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x400, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const uint CREATE_SUSPENDED = 4, CREATE_UNICODE_ENVIRONMENT = 0x400, EXTENDED_STARTUPINFO_PRESENT = 0x80000,
        CREATE_NO_WINDOW = 0x08000000, STARTF_USESTDHANDLES = 0x100, HANDLE_FLAG_INHERIT = 1;
    const int PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x20009;
    static readonly IntPtr Nil = IntPtr.Zero;

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS {
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFOEXW {
        public int cb;
        public IntPtr reserved, desktop, title;
        public uint x, y, width, height, xChars, yChars, fill, flags;
        public ushort show, reservedBytes;
        public IntPtr reservedPtr, input, output, error, attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
        public IntPtr process, thread;
        public uint pid, tid;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct SID_AND_ATTRIBUTES {
        public IntPtr Sid;
        public uint Attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_CAPABILITIES {
        public IntPtr AppContainerSid, Capabilities;
        public uint CapabilityCount, Reserved;
    }

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int type, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags,
        IntPtr env, string cwd, ref STARTUPINFOEXW si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll")]
    static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr mem);
    [DllImport("advapi32.dll")]
    static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern bool ConvertStringSidToSidW(string value, out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr caps, int count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int DeleteAppContainerProfile(string name);

    static void Check(bool ok, string operation) {
        if (!ok) {
            int error = Marshal.GetLastWin32Error();
            throw new Win32Exception(error, operation + " (" + error + "): " + new Win32Exception(error).Message);
        }
    }

    static IntPtr Profile(string name, bool create) {
        IntPtr sid = Nil;
        int hr = create ? CreateAppContainerProfile(name, name, "ACC Studio Sandbox", Nil, 0, out sid) : 0;
        if (!create || hr == unchecked((int)0x800700B7))
            hr = DeriveAppContainerSidFromAppContainerName(name, out sid);
        Marshal.ThrowExceptionForHR(hr);
        return sid;
    }

    const FileSystemRights Denied = FileSystemRights.Write | FileSystemRights.Delete |
        FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;
    const InheritanceFlags Children = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;

    static string GuardFile(FileSystemInfo dir) {
        // Keep the inheritance journal beside the launcher, outside the writable home.
        using (var hash = System.Security.Cryptography.SHA256.Create()) {
            var key = hash.ComputeHash(Encoding.Unicode.GetBytes(dir.FullName.TrimEnd('\\').ToUpperInvariant()));
            return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "guard-" + BitConverter.ToString(key) + ".acl");
        }
    }

    // Windows considers package SIDs for allow ACEs but can ignore a deny
    // for the same SID. Stop the parent Modify grant at the protected folder.
    // Preserve host ACEs and remember which ones Windows converts to explicit.
    static void Protect(FileSystemInfo dir, FileSystemSecurity acl, SecurityIdentifier sid, InheritanceFlags inheritance) {
        if (!acl.AreAccessRulesProtected) {
            string file = GuardFile(dir), tmp = file + "." + Guid.NewGuid().ToString("N");
            try {
                File.WriteAllBytes(tmp, acl.GetSecurityDescriptorBinaryForm());
                if (File.Exists(file)) File.Replace(tmp, file, null);
                else File.Move(tmp, file);
            } finally { File.Delete(tmp); }
            acl.SetAccessRuleProtection(true, true);
        }
        acl.SetAccessRule(new FileSystemAccessRule(sid, FileSystemRights.ReadAndExecute, inheritance,
            PropagationFlags.None, AccessControlType.Allow));
    }

    static bool Restore(FileSystemInfo dir, FileSystemSecurity acl) {
        string file = GuardFile(dir);
        if (!File.Exists(file)) return false;
        foreach (FileSystemAccessRule ace in acl.GetAccessRules(true, false, typeof(SecurityIdentifier))) {
            if (ace.AccessControlType == AccessControlType.Deny && ace.FileSystemRights == Denied &&
                ace.IdentityReference.Value.StartsWith("S-1-15-2-", StringComparison.Ordinal)) return false;
        }
        // Remove only copies of formerly inherited ACEs. Keep explicit rules,
        // including unrelated entries added while this profile was active.
        FileSystemSecurity before = dir is DirectoryInfo ? (FileSystemSecurity)new DirectorySecurity() : new FileSecurity();
        before.SetSecurityDescriptorBinaryForm(File.ReadAllBytes(file), AccessControlSections.Access);
        foreach (FileSystemAccessRule old in before.GetAccessRules(false, true, typeof(SecurityIdentifier)))
            acl.RemoveAccessRuleSpecific(old);
        acl.SetAccessRuleProtection(false, false);
        return true;
    }

    // Only explicit ACEs belonging to this profile are ours. Replace an old
    // allow on a mode change, but never let a live grant erase a hooks deny.
    static void Acl(string path, SecurityIdentifier sid, string mode) {
        // Read/modify/write of a DACL must be serialized across launchers.
        var dir = (File.GetAttributes(path) & FileAttributes.Directory) != 0
            ? (FileSystemInfo)new DirectoryInfo(path) : new FileInfo(path);
        if (dir is FileInfo && mode != "deny" && mode != "revoke") throw new IOException("Expected folder");
        using (var mutex = new Mutex(false, @"Local\AccStudio." + Path.GetFileName(GuardFile(dir)))) {
            try { if (!mutex.WaitOne(30000)) throw new TimeoutException(); }
            catch (AbandonedMutexException) { /* The previous launcher exited. We now own the mutex. */ }
            try { UpdateAcl(dir, sid, mode); }
            finally { mutex.ReleaseMutex(); }
        }
    }

    static void UpdateAcl(FileSystemInfo dir, SecurityIdentifier sid, string mode) {
        var folder = dir as DirectoryInfo;
        var file = dir as FileInfo;
        if ((File.GetAttributes(dir.FullName) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Refusing a reparse point");
        for (var part = folder != null ? folder.Parent : file.Directory; part != null; part = part.Parent) {
            if ((File.GetAttributes(part.FullName) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("Refusing a directory reparse point: " + part.FullName);
        }
        var inheritance = folder == null ? InheritanceFlags.None : Children;
        FileSystemSecurity acl = folder != null ? (FileSystemSecurity)folder.GetAccessControl(AccessControlSections.Access)
            : file.GetAccessControl(AccessControlSections.Access);
        var deny = mode == "deny";
        var rights = deny ? Denied : mode == "rw" ? FileSystemRights.Modify : FileSystemRights.ReadAndExecute;
        var rule = new FileSystemAccessRule(sid, rights, inheritance, PropagationFlags.None,
            deny ? AccessControlType.Deny : AccessControlType.Allow);
        bool changed = false, guarded = false;
        foreach (FileSystemAccessRule old in acl.GetAccessRules(true, false, typeof(SecurityIdentifier))) {
            if (!old.IdentityReference.Equals(sid)) continue;
            if (old.AccessControlType == AccessControlType.Deny) guarded = true;
            if (mode == "revoke") {
                acl.RemoveAccessRuleSpecific(old);
                changed = true;
            } else if (old.AccessControlType == rule.AccessControlType && old.FileSystemRights == rule.FileSystemRights &&
                       old.InheritanceFlags == inheritance && old.PropagationFlags == PropagationFlags.None &&
                       (!deny || acl.AreAccessRulesProtected)) return;
        }
        bool restore = false;
        if (mode != "revoke") {
            if (guarded && mode == "rw") throw new UnauthorizedAccessException("Protected path: " + dir.FullName);
            if (deny) Protect(dir, acl, sid, inheritance);
            acl.SetAccessRule(rule);
            changed = true;
        } else if (guarded) restore = Restore(dir, acl);
        if (changed) {
            if (folder != null) folder.SetAccessControl((DirectorySecurity)acl);
            else file.SetAccessControl((FileSecurity)acl);
        }
        if (restore) File.Delete(GuardFile(dir));
    }

    static void Apply(List<string> paths, SecurityIdentifier sid, string mode) {
        foreach (string path in paths) {
            try { Acl(path, sid, mode); }
            catch (UnauthorizedAccessException) {
                // Program Files and Windows may already be readable by ALL APPLICATION PACKAGES.
                if (mode != "rx") throw;
                Console.Error.WriteLine("acc-sandbox: read ACL unchanged: " + path);
            }
            catch (DirectoryNotFoundException) { if (mode != "deny") throw; }
            catch (FileNotFoundException) { if (mode != "deny") throw; }
        }
    }

    static void SetLimits(IntPtr job, int maxProcs, int memMb) {
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        if (IntPtr.Size != 8 || Marshal.SizeOf(info.BasicLimitInformation) != 64 || Marshal.SizeOf(info.IoInfo) != 48 ||
            Marshal.SizeOf(info) != 144 || Marshal.OffsetOf(info.GetType(), "JobMemoryLimit").ToInt32() != 120 ||
            Marshal.SizeOf(typeof(STARTUPINFOEXW)) != 112 || Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)) != 24)
            throw new PlatformNotSupportedException("Unexpected x64 Win32 structure layout");
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
        if (maxProcs > 0) {
            info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
            info.BasicLimitInformation.ActiveProcessLimit = (uint)maxProcs;
        }
        if (memMb > 0) {
            info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            info.JobMemoryLimit = new UIntPtr((ulong)memMb * 1024 * 1024);
        }
        Check(SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(info)), "SetInformationJobObject");
    }

    // CRT argv parsing doubles backslashes immediately before a quote or the final delimiter.
    static string Quote(string arg) {
        var value = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in arg) {
            if (c == '\\') { slashes++; continue; }
            value.Append('\\', c == '"' ? 2 * slashes + 1 : slashes).Append(c);
            slashes = 0;
        }
        return value.Append('\\', slashes * 2).Append('"').ToString();
    }

    static void Attribute(IntPtr list, int key, IntPtr value, int size) {
        Check(UpdateProcThreadAttribute(list, 0, (IntPtr)key, value, (IntPtr)size, Nil, Nil), "UpdateProcThreadAttribute");
    }

    static PROCESS_INFORMATION StartSuspended(string[] argv, string cwd, IntPtr sid) {
        int count = sid == Nil ? 1 : 2;
        IntPtr size = Nil, handles = Nil, internet = Nil, cap = Nil, security = Nil;
        InitializeProcThreadAttributeList(Nil, count, 0, ref size);
        Check(size != Nil, "Attribute list size");
        var list = Marshal.AllocHGlobal(size);
        bool initialized = false;
        try {
            Check(InitializeProcThreadAttributeList(list, count, 0, ref size), "InitializeProcThreadAttributeList");
            initialized = true;
            var si = new STARTUPINFOEXW {
                cb = Marshal.SizeOf(typeof(STARTUPINFOEXW)), attributes = list, flags = STARTF_USESTDHANDLES,
                input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12)
            };
            var std = new List<IntPtr>();
            foreach (var h in new[] { si.input, si.output, si.error }) {
                if (h == Nil || h == new IntPtr(-1) || std.Contains(h)) continue;
                Check(SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT), "SetHandleInformation");
                std.Add(h);
            }
            if (std.Count > 0) {
                handles = Marshal.AllocHGlobal(IntPtr.Size * std.Count);
                Marshal.Copy(std.ToArray(), 0, handles, std.Count);
                Attribute(list, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, IntPtr.Size * std.Count);
            }
            if (sid != Nil) {
                Check(ConvertStringSidToSidW("S-1-15-3-1", out internet), "InternetClient SID");
                var entry = new SID_AND_ATTRIBUTES { Sid = internet, Attributes = 4 };
                cap = Marshal.AllocHGlobal(Marshal.SizeOf(entry));
                Marshal.StructureToPtr(entry, cap, false);
                var caps = new SECURITY_CAPABILITIES { AppContainerSid = sid, Capabilities = cap, CapabilityCount = 1 };
                security = Marshal.AllocHGlobal(Marshal.SizeOf(caps));
                Marshal.StructureToPtr(caps, security, false);
                Attribute(list, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, security, Marshal.SizeOf(caps));
            }
            var cmd = new StringBuilder(string.Join(" ", Array.ConvertAll(argv, Quote)));
            uint flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED | CREATE_NO_WINDOW;
            PROCESS_INFORMATION pi;
            Check(CreateProcessW(Path.IsPathRooted(argv[0]) ? argv[0] : null, cmd, Nil, Nil, std.Count > 0,
                flags, Nil, cwd, ref si, out pi), "CreateProcessW");
            return pi;
        } finally {
            if (initialized) DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(list);
            Marshal.FreeHGlobal(handles);
            Marshal.FreeHGlobal(security);
            Marshal.FreeHGlobal(cap);
            if (internet != Nil) LocalFree(internet);
        }
    }

    static int Launch(string[] command, string cwd, IntPtr sid, int maxProcs, int memMb) {
        IntPtr job = CreateJobObjectW(Nil, Nil);
        Check(job != Nil, "CreateJobObjectW");
        try {
            SetLimits(job, maxProcs, memMb);
            var pi = StartSuspended(command, cwd, sid);
            try {
                try {
                    Check(AssignProcessToJobObject(job, pi.process), "AssignProcessToJobObject");
                    Check(ResumeThread(pi.thread) != uint.MaxValue, "ResumeThread");
                } catch {
                    TerminateProcess(pi.process, 125);
                    throw;
                } finally { CloseHandle(pi.thread); }
                Check(WaitForSingleObject(pi.process, uint.MaxValue) == 0, "WaitForSingleObject");
                int code;
                Check(GetExitCodeProcess(pi.process, out code), "GetExitCodeProcess");
                return code;
            } finally { CloseHandle(pi.process); }
        } finally {
            // No child inherits this handle. Abrupt exit and Ctrl-Break also
            // close the last reference in the kernel, including detached trees.
            CloseHandle(job);
        }
    }

    // One request per pipe. Decode the body here and build a fresh request
    // with one length, one destination and no client-controlled hop headers.
    sealed class HttpReader {
        const int MaxBody = 16 * 1024 * 1024;
        readonly Stream pipe;
        readonly byte[] buffer = new byte[8192];
        readonly System.Diagnostics.Stopwatch clock = System.Diagnostics.Stopwatch.StartNew();
        int pos, end, budget = 65536;
        readonly bool response;
        internal HttpReader(Stream stream, bool response = false) { pipe = stream; this.response = response; }

        void Fill() {
            if (pos < end) return;
            if (response) {
                // The TCP stream already carries the longer approval timeout.
                pos = 0;
                end = pipe.Read(buffer, 0, buffer.Length);
                if (end == 0) throw new EndOfStreamException();
                return;
            }
            int left = 30000 - (int)clock.ElapsedMilliseconds;
            if (left <= 0) throw new TimeoutException();
            var read = pipe.ReadAsync(buffer, 0, buffer.Length);
            if (!read.Wait(left)) throw new TimeoutException();
            pos = 0;
            end = read.Result;
            if (end == 0) throw new EndOfStreamException();
        }
        string Line() {
            var line = new StringBuilder();
            while (--budget >= 0) {
                Fill();
                byte b = buffer[pos++];
                if (b == 13) {
                    Fill();
                    if (--budget < 0 || buffer[pos++] != 10) throw new InvalidDataException();
                    return line.ToString();
                }
                if ((b < 32 && b != 9) || b > 126) throw new InvalidDataException();
                line.Append((char)b);
            }
            throw new InvalidDataException();
        }
        void Copy(MemoryStream body, int count) {
            if (count < 0 || count > MaxBody - body.Length) throw new InvalidDataException();
            while (count > 0) {
                Fill();
                int n = Math.Min(end - pos, count);
                body.Write(buffer, pos, n);
                pos += n;
                count -= n;
            }
        }
        void Chunked(MemoryStream body) {
            budget = 65536;
            for (;;) {
                string hex = Line().Split(';')[0];
                int n;
                if (hex.Length > 8 || !int.TryParse(hex, NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out n))
                    throw new InvalidDataException();
                if (n == 0) {
                    while (Line() != "") {} // discard trailers
                    return;
                }
                Copy(body, n);
                if (Line() != "") throw new InvalidDataException();
            }
        }

        void ForwardBytes(Stream output, long count) {
            while (count > 0) {
                Fill();
                int n = (int)Math.Min(end - pos, count);
                if (!output.WriteAsync(buffer, pos, n).Wait(30000)) throw new TimeoutException();
                pos += n;
                count -= n;
            }
        }

        internal void ForwardResponse(Stream output) {
            string status = Line();
            if (!Regex.IsMatch(status, @"\AHTTP/1\.[01] [2-5][0-9]{2}(?: |$)")) throw new InvalidDataException();
            var header = new StringBuilder(status).Append("\r\n");
            bool chunked = false;
            long length = -1;
            for (;;) {
                string line = Line();
                if (line == "") break;
                int colon = line.IndexOf(':');
                if (colon < 1) throw new InvalidDataException();
                string value = line.Substring(colon + 1).Trim();
                switch (line.Substring(0, colon).ToLowerInvariant()) {
                    case "content-type": case "cache-control":
                        header.Append(line).Append("\r\n");
                        break;
                    case "content-length":
                        if (!long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out length))
                            throw new InvalidDataException();
                        break;
                    case "transfer-encoding":
                        if (!value.Equals("chunked", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
                        chunked = true;
                        break;
                    case "connection": break; // always regenerated as close
                }
            }
            if (chunked) header.Append("Transfer-Encoding: chunked\r\n");
            else if (length >= 0) header.Append("Content-Length: ").Append(length).Append("\r\n");
            var bytes = Encoding.ASCII.GetBytes(header.Append("Connection: close\r\n\r\n").ToString());
            Send(output, bytes, bytes.Length);
            if (chunked) {
                for (;;) {
                    budget = 65536;
                    string hex = Line().Split(';')[0];
                    int n;
                    if (hex.Length > 8 || !int.TryParse(hex, NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out n) || n < 0)
                        throw new InvalidDataException();
                    var size = Encoding.ASCII.GetBytes(hex + "\r\n");
                    Send(output, size, size.Length);
                    if (n > 0) {
                        ForwardBytes(output, n);
                        if (Line() != "") throw new InvalidDataException();
                    }
                    Send(output, new byte[] { 13, 10 }, 2);
                    if (n == 0) return; // Do not forward trailers.
                }
            }
            if (length >= 0) { ForwardBytes(output, length); return; }
            ForwardBytes(output, end - pos);
            int read;
            while ((read = pipe.Read(buffer, 0, buffer.Length)) > 0) Send(output, buffer, read);
        }

        internal bool Parse(int port, MemoryStream body, out byte[] headers) {
            headers = null;
            string first = Line();
            if (!Regex.IsMatch(first, @"\APOST /api/(approval/ask|agent/(?!delegate(?:/| ))[a-z0-9_/-]*|work-branch|studio-agent) HTTP/1\.[01]\z"))
                return false;
            var request = new StringBuilder(first).Append("\r\nHost: 127.0.0.1:").Append(port).Append("\r\nConnection: close\r\n");
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            int length = 0;
            bool chunked = false;
            for (;;) {
                var line = Line();
                if (line == "") break;
                int colon = line.IndexOf(':');
                if (colon < 1) throw new InvalidDataException();
                string key = line.Substring(0, colon), value = line.Substring(colon + 1).Trim();
                if (!Regex.IsMatch(key, @"\A[a-zA-Z0-9_-]+\z") || !seen.Add(key)) throw new InvalidDataException();
                switch (key.ToLowerInvariant()) {
                    case "content-length":
                        if (!int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out length))
                            throw new InvalidDataException();
                        break;
                    case "transfer-encoding":
                        if (!value.Equals("chunked", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
                        chunked = true;
                        break;
                    case "content-type": case "x-agent-chat": case "x-agent-key": case "x-work-key": case "x-work-cap":
                        request.Append(key).Append(": ").Append(value).Append("\r\n");
                        break;
                }
            }
            if (chunked && seen.Contains("content-length")) throw new InvalidDataException();
            if (chunked) Chunked(body); else Copy(body, length);
            headers = Encoding.ASCII.GetBytes(request.Append("Content-Length: ").Append(body.Length).Append("\r\n\r\n").ToString());
            return true;
        }
    }

    static void Send(Stream pipe, byte[] bytes, int length) {
        if (!pipe.WriteAsync(bytes, 0, length).Wait(30000)) throw new TimeoutException();
    }
    static void Reject(Stream pipe, string status) {
        var bytes = Encoding.ASCII.GetBytes("HTTP/1.1 " + status + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        Send(pipe, bytes, bytes.Length);
    }
    static void Relay(Stream pipe, int port) {
        using (var body = new MemoryStream()) {
            byte[] headers;
            try {
                if (!new HttpReader(pipe).Parse(port, body, out headers)) { Reject(pipe, "403 Forbidden"); return; }
            } catch (InvalidDataException) { Reject(pipe, "400 Bad Request"); return; }
            using (var client = new TcpClient(AddressFamily.InterNetwork)) {
                if (!client.ConnectAsync(IPAddress.Loopback, port).Wait(5000)) throw new TimeoutException();
                using (var net = client.GetStream()) {
                    net.WriteTimeout = 30000;
                    net.ReadTimeout = 26 * 60 * 1000; // approval and conversation long polls
                    net.Write(headers, 0, headers.Length);
                    body.WriteTo(net);
                    new HttpReader(net, true).ForwardResponse(pipe);
                }
            }
        }
    }

    static void StartPipes(string name, int port, SecurityIdentifier sid) {
        const int instances = 12;
        var security = new PipeSecurity();
        using (var identity = WindowsIdentity.GetCurrent())
            security.AddAccessRule(new PipeAccessRule(identity.User, PipeAccessRights.FullControl, AccessControlType.Allow));
        if (sid != null)
            security.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.ReadWrite, AccessControlType.Allow));
        // A fresh handle per request gives the client EOF after the response.
        // DisconnectNamedPipe would discard buffered data and report EPIPE.
        Func<NamedPipeServerStream> open = () => new NamedPipeServerStream(name, PipeDirection.InOut, instances,
            PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 8192, 8192, security);
        for (int i = 0; i < instances; i++) {
            var pipe = open();
            var thread = new Thread(delegate() {
                for (;;) {
                    using (pipe) {
                        try {
                            pipe.WaitForConnection();
                            Relay(pipe, port);
                        } catch (Exception ex) {
                            Console.Error.WriteLine("acc-sandbox: relay: " + ex.GetBaseException().Message);
                        }
                    }
                    try { pipe = open(); }
                    catch (Exception ex) { Console.Error.WriteLine("acc-sandbox: pipe: " + ex.Message); return; }
                }
            });
            thread.IsBackground = true;
            thread.Start();
        }
    }

    static int Number(string value) {
        int n;
        if (!int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out n))
            throw new ArgumentException("Expected a nonnegative integer");
        return n;
    }

    static int Execute(string[] args) {
        if (args.Length == 0) throw new ArgumentException("Expected run, grant, revoke, or delete-profile");
        string op = args[0], tier = "", name = "", path = "", mode = "", cwd = null, pipe = "";
        var rw = new List<string>();
        var rx = new List<string>();
        var deny = new List<string>();
        int port = 0, maxProcs = 256, memMb = 0, i = 1;
        for (; i < args.Length && args[i] != "--"; i += 2) {
            if (i + 1 == args.Length) throw new ArgumentException("Missing option value");
            var value = args[i+1];
            switch (args[i]) {
                case "--tier": tier = value; break;
                case "--sid-name": name = value; break;
                case "--allow-rw": rw.Add(value); break;
                case "--allow-rx": rx.Add(value); break;
                case "--deny-w": deny.Add(value); break;
                case "--cwd": cwd = value; break;
                case "--pipe-name": pipe = value; break;
                case "--mcp-port": port = Number(value); break;
                case "--mem-mb": memMb = Number(value); break;
                case "--max-procs": maxProcs = Number(value); break;
                case "--path": path = value; break;
                case "--mode": mode = value; break;
                default: throw new ArgumentException("Unknown option " + args[i]);
            }
        }
        if (op != "run" || tier != "host") {
            if (!Regex.IsMatch(name, @"\A[-_. a-zA-Z0-9]{1,64}\z")) throw new ArgumentException("Invalid profile name");
        }
        if (op == "delete-profile") {
            int hr = DeleteAppContainerProfile(name);
            if (hr != unchecked((int)0x80070002) && hr != unchecked((int)0x80070490)) Marshal.ThrowExceptionForHR(hr);
            return 0;
        }
        IntPtr sid = Nil;
        try {
            if (op == "grant" || op == "revoke") {
                if (path == "" || (op == "grant" && mode != "rx" && mode != "rw")) throw new ArgumentException("Invalid ACL options");
                sid = Profile(name, false);
                Acl(path, new SecurityIdentifier(sid), op == "grant" ? mode : "revoke");
                return 0;
            }
            if (op != "run" || (tier != "host" && tier != "win") || ++i >= args.Length || args[i] == "")
                throw new ArgumentException("Expected run --tier host|win [options] -- executable [args]");
            if (port > 65535 || (pipe != "" && !Regex.IsMatch(pipe, @"\A[a-zA-Z0-9_.-]{1,200}\z")))
                throw new ArgumentException("Invalid relay options");
            var command = new string[args.Length - i];
            Array.Copy(args, i, command, 0, command.Length);
            SecurityIdentifier identity = null;
            if (tier == "win") {
                sid = Profile(name, true);
                identity = new SecurityIdentifier(sid);
                Apply(deny, identity, "deny");
                Apply(rx, identity, "rx");
                Apply(rw, identity, "rw");
            }
            if (pipe != "" && port > 0) StartPipes(pipe, port, identity);
            return Launch(command, cwd, sid, maxProcs, memMb);
        } finally { if (sid != Nil) FreeSid(sid); }
    }

    static int Main(string[] args) {
        try { return Execute(args); }
        catch (Exception ex) {
            Console.Error.WriteLine("acc-sandbox: " + ex.Message + " (0x" + ex.HResult.ToString("X8") + ")");
            return 125;
        }
    }
}
`;
const CS_HASH = require('node:crypto').createHash('sha256').update(CS_SOURCE).digest('hex');

module.exports = { CS_SOURCE, CS_HASH };
