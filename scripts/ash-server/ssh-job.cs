using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

// An ordinary owner process, not a service or elevation helper. Its single
// production child is the installed Windows OpenSSH executable with a fixed
// tunnel command. No caller-supplied executable, host, port or command exists.
internal static class AshSshJob {
    private const uint Synchronize = 0x00100000, QueryLimited = 0x1000;
    private const uint WaitTimeout = 258, Infinite = 0xffffffff;
    private const uint KillOnJobClose = 0x2000;
    private const int ExtendedLimitInformation = 9;

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
        public BasicLimits BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    private struct ProcessEntry {
        public uint Size, Usage, Pid;
        public UIntPtr Heap;
        public uint Module, Threads, ParentPid;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string Exe;
    }

    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, uint length);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentProcessId();
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", EntryPoint="Process32FirstW", SetLastError=true, CharSet=CharSet.Unicode)]
    private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", EntryPoint="Process32NextW", SetLastError=true, CharSet=CharSet.Unicode)]
    private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);

    private static uint ParentPid() {
        IntPtr snapshot = CreateToolhelp32Snapshot(2, 0); // TH32CS_SNAPPROCESS
        if (snapshot == new IntPtr(-1)) return 0;
        try {
            var entry = new ProcessEntry(); entry.Size = (uint)Marshal.SizeOf(typeof(ProcessEntry));
            if (Process32First(snapshot, ref entry)) do {
                if (entry.Pid == GetCurrentProcessId()) return entry.ParentPid;
            } while (Process32Next(snapshot, ref entry));
        } finally { CloseHandle(snapshot); }
        return 0;
    }
    private static long Created(IntPtr process) {
        long created, exit, kernel, user;
        return GetProcessTimes(process, out created, out exit, out kernel, out user) ? created : -1;
    }
    private static int Fail(string stage) {
#if ASH_SSH_JOB_TEST
        Console.Error.WriteLine(stage + ":" + Marshal.GetLastWin32Error());
#endif
        return 1;
    }

    public static int Main(string[] args) {
        uint pid;
        if (args.Length != 1 || !UInt32.TryParse(args[0], out pid) || pid == 0 || ParentPid() != pid) return 1;
        IntPtr parent = OpenProcess(Synchronize | QueryLimited, false, pid), job = IntPtr.Zero;
        if (parent == IntPtr.Zero) return 1;
        try {
            // The inherited parent ID and a retained process handle, with a
            // creation-time check, identify the original guardian even if its
            // PID is subsequently reused by another process.
            long parentCreated = Created(parent), selfCreated = Created(GetCurrentProcess());
            if (parentCreated <= 0 || selfCreated <= 0 || parentCreated > selfCreated || WaitForSingleObject(parent, 0) != WaitTimeout) return 1;

            job = CreateJobObject(IntPtr.Zero, null); // unnamed, non-inheritable, solely owned handle
            if (job == IntPtr.Zero) return Fail("job");
            var limits = new ExtendedLimits(); limits.BasicLimitInformation.LimitFlags = KillOnJobClose;
            if (!SetInformationJobObject(job, ExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits)))) return Fail("limits");
            // Bind this helper itself BEFORE creating the child. Normal Windows
            // child creation inherits the parent's job; no spawn-then-assign gap
            // and no breakaway flags. If the host forbids nesting, fail closed.
            if (!AssignProcessToJobObject(job, GetCurrentProcess())) return Fail("assign");
            if (WaitForSingleObject(parent, 0) != WaitTimeout) return 1;

#if ASH_SSH_JOB_TEST
            var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "ping.exe"), "-n 121 127.0.0.1");
#else
            var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "OpenSSH", "ssh.exe"),
                "-N -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ClearAllForwardings=no -o Hostname=192.168.0.244 " +
                "-o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes " +
                "-o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 " +
                "-L 127.0.0.1:3050:127.0.0.1:3047 -R 127.0.0.1:3051:127.0.0.1:3049 macmini-ai");
#endif
            start.UseShellExecute = false; start.CreateNoWindow = true;
            if (!File.Exists(start.FileName)) return 1;
            using (var child = Process.Start(start)) {
                if (child == null) return 1;
                bool contained;
                if (!IsProcessInJob(child.Handle, job, out contained) || !contained) {
                    // This exact process is ours, never a PID search or a broad kill.
                    try { if (!child.HasExited) child.Kill(); } catch { }
                    return Fail("child-job");
                }
#if ASH_SSH_JOB_TEST
                Console.WriteLine("{\"helperPid\":" + GetCurrentProcessId() + ",\"childPid\":" + child.Id + "}");
                Console.Out.Flush();
#endif
                // On guardian death release the job handle (kills the whole
                // contained tree). The same kernel cleanup happens if a forced
                // termination prevents this finally block from executing.
                uint wait = WaitForMultipleObjects(2, new [] { parent, child.Handle }, false, Infinite);
                return wait == 0 ? 0 : wait == 1 ? child.ExitCode : Fail("wait");
            }
        } catch { return 1; }
        finally {
            CloseHandle(parent);
            if (job != IntPtr.Zero) CloseHandle(job); // last handle; terminates the contained tree
        }
    }
}
