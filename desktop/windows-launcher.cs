// Compiled by create-shortcut.ps1 in an extracted Windows portable bundle.
using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

internal static class OpenBrowserLauncher
{
    [STAThread]
    private static int Main()
    {
        try
        {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            var start = new ProcessStartInfo
            {
                FileName = Path.Combine(root, "node", "node.exe"),
                Arguments = "app\\service.mjs --chromium",
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using (Process service = Process.Start(start))
                return 0;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "open-browser",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
