using System.ComponentModel;
using System.Diagnostics;

// Inherit the current directory, terminal and environment for interactive use.
var start = new ProcessStartInfo("node") { UseShellExecute = false };
start.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "cli", "bin", "ytsave.js"));
foreach (var arg in args)
    start.ArgumentList.Add(arg);

// The foreground Node process also receives Ctrl+C and flushes its partial download.
Console.CancelKeyPress += (_, e) => e.Cancel = true;
try
{
    using var child = Process.Start(start)!;
    child.WaitForExit();
    return child.ExitCode;
}
catch (Win32Exception ex)
{
    Console.Error.WriteLine($"Cannot start Node.js. Install Node.js 18+ and check PATH. {ex.Message}");
    return 1;
}
