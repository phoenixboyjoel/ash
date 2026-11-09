using System;
using System.Diagnostics;
using System.IO;
using System.Text;

// Fixed bundled Node entrypoint. User arguments never reach a shell or executable selector.
internal static class AshCliLauncher {
    internal static string Quote(string value) {
        var result = new StringBuilder("\""); int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append(c); slashes = 0; continue; }
            result.Append('\\', slashes); slashes = 0; result.Append(c);
        }
        result.Append('\\', slashes * 2); result.Append('"'); return result.ToString();
    }
    public static int Main(string[] args) {
        try {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            string node = Path.Combine(root, "resources", "runtime", "node.exe");
            string script = Path.Combine(root, "resources", "backend", "ash-cli.cjs");
            if (!File.Exists(node) || !File.Exists(script)) throw new IOException();
            var command = new StringBuilder(Quote(script));
            foreach (string arg in args) command.Append(" ").Append(Quote(arg));
            var start = new ProcessStartInfo(node, command.ToString());
            start.UseShellExecute = false; start.CreateNoWindow = true;
            start.RedirectStandardOutput = true; start.RedirectStandardError = true;
            foreach (string key in new [] { "NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE", "NODE_TLS_REJECT_UNAUTHORIZED" }) start.EnvironmentVariables.Remove(key);
            using (var process = new Process()) {
                process.StartInfo = start;
                process.OutputDataReceived += (sender, message) => { if (message.Data != null) Console.Out.WriteLine(message.Data); };
                process.ErrorDataReceived += (sender, message) => { if (message.Data != null) Console.Error.WriteLine(message.Data); };
                process.Start(); process.BeginOutputReadLine(); process.BeginErrorReadLine();
                process.WaitForExit(); return process.ExitCode;
            }
        } catch { Console.Error.WriteLine("{\"ok\":false,\"code\":\"launcher_failed\",\"message\":\"The installed ASH CLI could not start. Check the ASH installation.\"}"); return 1; }
    }
}
