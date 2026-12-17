using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;

[assembly: AssemblyTitle("AIOmne Codex approval bridge")]
[assembly: AssemblyProduct("AIOmne")]

internal static class CodexLauncher
{
    private static string LocalFile(string variable)
    {
        string value = Environment.GetEnvironmentVariable(variable);
        if (String.IsNullOrEmpty(value) || !Regex.IsMatch(value, @"^[A-Za-z]:[\\/]") ||
            value.IndexOf(':', 2) >= 0 || !File.Exists(value)) return null;
        return Path.GetFullPath(value);
    }

    // .NET Framework has no ArgumentList. Quote each token for Windows argv
    // parsing, including empty values, embedded quotes and trailing backslashes.
    private static void AppendArgument(StringBuilder line, string value)
    {
        if (line.Length != 0) line.Append(' ');
        line.Append('"');
        int slashes = 0;
        foreach (char c in value)
        {
            if (c == '\\') { slashes++; continue; }
            line.Append('\\', c == '"' ? 2 * slashes + 1 : slashes);
            line.Append(c);
            slashes = 0;
        }
        line.Append('\\', 2 * slashes);
        line.Append('"');
    }

    private static int Main(string[] args)
    {
        try
        {
            string launcher = Assembly.GetExecutingAssembly().Location;
            string entry = Path.Combine(Path.GetDirectoryName(launcher), "bridge.cjs");
            string runtime = LocalFile("AIOMNE_DESKTOP_NODE");
            string cli = LocalFile("AIOMNE_DESKTOP_CLI");
            bool electron = String.Equals(Path.GetFileName(runtime), "AIOmne.exe", StringComparison.OrdinalIgnoreCase);
            // Codex may strip CODEX_CLI_PATH after resolving its app-server launch.
            string selected = String.IsNullOrEmpty(Environment.GetEnvironmentVariable("CODEX_CLI_PATH"))
                ? LocalFile("AIOMNE_DESKTOP_LAUNCHER") : LocalFile("CODEX_CLI_PATH");
            if (!String.Equals(selected, launcher, StringComparison.OrdinalIgnoreCase) ||
                !File.Exists(entry) || (!electron && !String.Equals(Path.GetFileName(runtime), "node.exe", StringComparison.OrdinalIgnoreCase)) ||
                cli == null || !Regex.IsMatch(cli,
                    @"^[A-Z]:\\(?:Program Files\\)?WindowsApps\\OpenAI\.Codex_[\w.]+\\app\\resources\\codex\.exe$",
                    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
            {
                Console.Error.WriteLine("AIOmne Codex launcher requires a valid desktop bridge configuration.");
                return 2;
            }

            var line = new StringBuilder();
            AppendArgument(line, entry);
            foreach (string arg in args) AppendArgument(line, arg);
            var start = new ProcessStartInfo(runtime, line.ToString()) {
                UseShellExecute = false,
                // CREATE_NO_WINDOW replaces inherited standard handles when
                // launching from .NET Framework. Keep the caller's pipes.
                WindowStyle = ProcessWindowStyle.Hidden
            };
            if (electron) start.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";

            // The bridge owns the inherited handles. This launcher never reads
            // protocol bytes, redirects output, or creates a persistent service.
            using (Process child = Process.Start(start))
            {
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception)
        {
            Console.Error.WriteLine("AIOmne could not start the local Codex approval bridge.");
            return 1;
        }
    }
}
