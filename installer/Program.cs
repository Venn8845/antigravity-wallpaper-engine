using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Antigravity 壁纸引擎 · 安装与配置工具")]
[assembly: AssemblyProduct("Antigravity Wallpaper Engine Installer")]
[assembly: AssemblyVersion("0.2.0.0")]
[assembly: AssemblyFileVersion("0.2.0.0")]

namespace AntigravityWallpaperInstaller
{
    internal static class NativeMethods
    {
        [DllImport("user32.dll")]
        internal static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        internal static extern bool SetProcessDpiAwarenessContext(IntPtr dpiFlag);

        internal static void EnableDpiAwareness()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
                if (SetProcessDpiAwarenessContext(new IntPtr(-4)))
                {
                    return;
                }
            }
            catch { }
            try
            {
                SetProcessDPIAware();
            }
            catch { }
        }
    }

    internal sealed class NodeRuntimeInfo
    {
        public string Path;
        public bool RunAsElectron;
        public string Version;
        public int Major;
        public string Source;
    }

    internal sealed class EnvSnapshot
    {
        public string PluginsRoot;
        public string PluginDir;
        public string DataDir;
        public string AntigravityExe;
        public string AntigravityVersion;
        public string AsarPath;
        public int RunningAntigravityCount;
        public bool PluginInstalled;
        public bool HostBridgeSynced;
        public bool AsarPatched;
        public bool ContextViewerPresent;
        public bool BackupExists;
        public string AsarError;
        public NodeRuntimeInfo NodeRuntime;
    }

    internal sealed class CliResult
    {
        public int ExitCode;
        public string StdOut;
        public string StdErr;
    }

    internal sealed class HeadlessOptions
    {
        public string Command;
        public string AsarPath;
        public string PluginsRoot;
        public string DataDir;
        public string NodeExe;
        public bool AllowClose;
    }

    internal static class InstallerCore
    {
        internal const string PluginFolderName = "antigravity-wallpaper-engine";
        internal const string PayloadResourceName = "payload.zip";

        private static readonly HashSet<string> MirroredDirectories = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "assets",
            "engine",
            "host",
            "sidecars",
            "skills"
        };

        internal static string GetDefaultPluginsRoot()
        {
            string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            return Path.Combine(home, ".gemini", "config", "plugins");
        }

        internal static string GetDefaultDataDir()
        {
            string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            return Path.Combine(home, ".antigravity-wallpaper-engine");
        }

        internal static string NormalizeVersion(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw))
            {
                return "";
            }
            string v = raw.Trim();
            if (v.StartsWith("v", StringComparison.OrdinalIgnoreCase))
            {
                v = v.Substring(1);
            }
            string[] parts = v.Split('.');
            if (parts.Length == 4 && parts[3] == "0")
            {
                v = parts[0] + "." + parts[1] + "." + parts[2];
            }
            return "v" + v;
        }

        internal static string ResolveVersionForExe(string exePath)
        {
            if (string.IsNullOrEmpty(exePath) || !File.Exists(exePath))
            {
                return "";
            }
            try
            {
                FileVersionInfo fvi = FileVersionInfo.GetVersionInfo(exePath);
                string raw = !string.IsNullOrWhiteSpace(fvi.ProductVersion) ? fvi.ProductVersion : fvi.FileVersion;
                return NormalizeVersion(raw);
            }
            catch
            {
                return "";
            }
        }

        internal static bool ResolveFromExplicitPath(string inputPath, out string exePath, out string asarPath)
        {
            exePath = null;
            asarPath = null;
            if (string.IsNullOrWhiteSpace(inputPath))
            {
                return false;
            }
            string clean = inputPath.Trim().Trim('"');
            try
            {
                clean = Path.GetFullPath(clean);
            }
            catch
            {
                return false;
            }

            if (File.Exists(clean))
            {
                if (clean.EndsWith(".asar", StringComparison.OrdinalIgnoreCase))
                {
                    asarPath = clean;
                    DirectoryInfo resDir = Directory.GetParent(clean);
                    DirectoryInfo appDir = resDir != null ? resDir.Parent : null;
                    if (appDir != null)
                    {
                        string candExe = Path.Combine(appDir.FullName, "Antigravity.exe");
                        if (File.Exists(candExe))
                        {
                            exePath = candExe;
                        }
                    }
                    return true;
                }
                if (clean.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                {
                    string appDir = Path.GetDirectoryName(clean);
                    string candAsar = Path.Combine(appDir, "resources", "app.asar");
                    if (File.Exists(candAsar))
                    {
                        exePath = clean;
                        asarPath = candAsar;
                        return true;
                    }
                }
            }
            else if (Directory.Exists(clean))
            {
                string cand1 = Path.Combine(clean, "resources", "app.asar");
                if (File.Exists(cand1))
                {
                    asarPath = cand1;
                    string candExe = Path.Combine(clean, "Antigravity.exe");
                    if (File.Exists(candExe))
                    {
                        exePath = candExe;
                    }
                    return true;
                }
                string cand2 = Path.Combine(clean, "app.asar");
                if (File.Exists(cand2))
                {
                    asarPath = cand2;
                    DirectoryInfo parent = Directory.GetParent(clean);
                    if (parent != null)
                    {
                        string candExe = Path.Combine(parent.FullName, "Antigravity.exe");
                        if (File.Exists(candExe))
                        {
                            exePath = candExe;
                        }
                    }
                    return true;
                }
            }
            return false;
        }

        private static string FindAntigravityFromRegistry()
        {
            RegistryKey[] roots = new RegistryKey[]
            {
                Registry.CurrentUser,
                Registry.LocalMachine
            };
            string[] subKeys = new string[]
            {
                @"Software\Microsoft\Windows\CurrentVersion\Uninstall",
                @"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
            };

            foreach (RegistryKey root in roots)
            {
                foreach (string sub in subKeys)
                {
                    try
                    {
                        using (RegistryKey key = root.OpenSubKey(sub))
                        {
                            if (key == null) continue;
                            foreach (string name in key.GetSubKeyNames())
                            {
                                try
                                {
                                    using (RegistryKey item = key.OpenSubKey(name))
                                    {
                                        if (item == null) continue;
                                        string displayName = item.GetValue("DisplayName") as string;
                                        if (string.IsNullOrEmpty(displayName) ||
                                            displayName.IndexOf("Antigravity", StringComparison.OrdinalIgnoreCase) < 0)
                                        {
                                            continue;
                                        }
                                        List<string> dirs = new List<string>();
                                        string installLoc = item.GetValue("InstallLocation") as string;
                                        if (!string.IsNullOrWhiteSpace(installLoc))
                                        {
                                            dirs.Add(installLoc.Trim().Trim('"'));
                                        }
                                        string displayIcon = item.GetValue("DisplayIcon") as string;
                                        if (!string.IsNullOrWhiteSpace(displayIcon))
                                        {
                                            string iconPath = displayIcon.Split(',')[0].Trim().Trim('"');
                                            if (!string.IsNullOrEmpty(iconPath))
                                            {
                                                string parent = Path.GetDirectoryName(iconPath);
                                                if (!string.IsNullOrEmpty(parent))
                                                {
                                                    dirs.Add(parent);
                                                }
                                            }
                                        }
                                        foreach (string d in dirs)
                                        {
                                            string exe = Path.Combine(d, "Antigravity.exe");
                                            if (File.Exists(exe))
                                            {
                                                return exe;
                                            }
                                        }
                                    }
                                }
                                catch { }
                            }
                        }
                    }
                    catch { }
                }
            }
            return null;
        }

        internal static void LocateAntigravity(string explicitAsarOrExe, out string exePath, out string asarPath)
        {
            if (!string.IsNullOrWhiteSpace(explicitAsarOrExe))
            {
                ResolveFromExplicitPath(explicitAsarOrExe, out exePath, out asarPath);
                return;
            }

            exePath = null;
            asarPath = null;
            List<string> candidates = new List<string>();

            // 1. Running Antigravity process
            try
            {
                Process[] procs = Process.GetProcessesByName("Antigravity");
                foreach (Process p in procs)
                {
                    try
                    {
                        string path = p.MainModule != null ? p.MainModule.FileName : null;
                        if (!string.IsNullOrEmpty(path) && File.Exists(path))
                        {
                            candidates.Add(path);
                            break;
                        }
                    }
                    catch { }
                    finally
                    {
                        p.Dispose();
                    }
                }
            }
            catch { }

            // 2. Uninstall registry
            string regExe = FindAntigravityFromRegistry();
            if (!string.IsNullOrEmpty(regExe))
            {
                candidates.Add(regExe);
            }

            // 3. Standard paths
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!string.IsNullOrEmpty(localAppData))
            {
                candidates.Add(Path.Combine(localAppData, "Programs", "antigravity", "Antigravity.exe"));
                candidates.Add(Path.Combine(localAppData, "Programs", "Antigravity", "Antigravity.exe"));
            }
            string progFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            if (!string.IsNullOrEmpty(progFiles))
            {
                candidates.Add(Path.Combine(progFiles, "Antigravity", "Antigravity.exe"));
            }

            foreach (string cand in candidates)
            {
                if (string.IsNullOrEmpty(cand) || !File.Exists(cand)) continue;
                string appDir = Path.GetDirectoryName(cand);
                string candAsar = Path.Combine(appDir, "resources", "app.asar");
                if (File.Exists(candAsar))
                {
                    exePath = cand;
                    asarPath = candAsar;
                    return;
                }
            }
        }

        internal static int CountRunningAntigravity()
        {
            try
            {
                Process[] procs = Process.GetProcessesByName("Antigravity");
                int count = procs.Length;
                foreach (Process p in procs)
                {
                    p.Dispose();
                }
                return count;
            }
            catch
            {
                return 0;
            }
        }

        internal static NodeRuntimeInfo ProbeNodeExe(string exePath, bool runAsElectron, string sourceLabel)
        {
            if (string.IsNullOrEmpty(exePath) || !File.Exists(exePath))
            {
                return null;
            }
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = exePath;
                psi.Arguments = "-v";
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;
                if (runAsElectron)
                {
                    psi.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
                }
                else if (psi.EnvironmentVariables.ContainsKey("ELECTRON_RUN_AS_NODE"))
                {
                    psi.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
                }

                using (Process proc = Process.Start(psi))
                {
                    if (proc == null) return null;
                    Task<string> errTask = proc.StandardError.ReadToEndAsync();
                    string outText = proc.StandardOutput.ReadToEnd();
                    if (!proc.WaitForExit(5000))
                    {
                        try { proc.Kill(); } catch { }
                        return null;
                    }
                    errTask.Wait(1000);
                    if (proc.ExitCode != 0 || string.IsNullOrWhiteSpace(outText))
                    {
                        return null;
                    }
                    string line = outText.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries)[0].Trim();
                    string numPart = line.StartsWith("v", StringComparison.OrdinalIgnoreCase) ? line.Substring(1) : line;
                    string[] segs = numPart.Split('.');
                    int major = 0;
                    if (segs.Length > 0 && int.TryParse(segs[0], out major) && major > 0)
                    {
                        NodeRuntimeInfo info = new NodeRuntimeInfo();
                        info.Path = exePath;
                        info.RunAsElectron = runAsElectron;
                        info.Version = line;
                        info.Major = major;
                        info.Source = sourceLabel;
                        return info;
                    }
                }
            }
            catch { }
            return null;
        }

        private static string FindSystemNodeOnPath()
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] dirs = pathEnv.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string rawDir in dirs)
            {
                string dir = rawDir.Trim().Trim('"');
                if (string.IsNullOrEmpty(dir)) continue;
                try
                {
                    string cand = Path.Combine(dir, "node.exe");
                    if (File.Exists(cand))
                    {
                        return cand;
                    }
                }
                catch { }
            }
            return null;
        }

        internal static NodeRuntimeInfo ResolveNodeRuntime(string explicitNode, string pluginDir, string antigravityExe, bool allowInstalledPortable)
        {
            if (!string.IsNullOrWhiteSpace(explicitNode) && File.Exists(explicitNode))
            {
                bool isElectron = !string.Equals(Path.GetFileName(explicitNode), "node.exe", StringComparison.OrdinalIgnoreCase);
                NodeRuntimeInfo explicitProbe = ProbeNodeExe(explicitNode, isElectron, "指定运行时");
                if (explicitProbe != null)
                {
                    return explicitProbe;
                }
            }

            // 1. System node >= 22
            string sysNode = FindSystemNodeOnPath();
            if (!string.IsNullOrEmpty(sysNode))
            {
                NodeRuntimeInfo sysProbe = ProbeNodeExe(sysNode, false, "系统 Node");
                if (sysProbe != null && sysProbe.Major >= 22)
                {
                    return sysProbe;
                }
            }

            // 2. Existing portable node inside plugin dir (if present from older install, skip on uninstall)
            if (allowInstalledPortable && !string.IsNullOrEmpty(pluginDir))
            {
                string portable = Path.Combine(pluginDir, "runtime", "node.exe");
                if (File.Exists(portable))
                {
                    NodeRuntimeInfo portProbe = ProbeNodeExe(portable, false, "便携 Node");
                    if (portProbe != null && portProbe.Major >= 22)
                    {
                        return portProbe;
                    }
                }
            }

            // 3. Antigravity built-in Electron Node runtime (ELECTRON_RUN_AS_NODE=1)
            if (!string.IsNullOrEmpty(antigravityExe) && File.Exists(antigravityExe))
            {
                NodeRuntimeInfo agyProbe = ProbeNodeExe(antigravityExe, true, "Antigravity 内置 Node");
                if (agyProbe != null)
                {
                    return agyProbe;
                }
            }

            return null;
        }

        private static string QuoteArg(string value)
        {
            if (string.IsNullOrEmpty(value))
            {
                return "\"\"";
            }
            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < value.Length; i++)
            {
                char c = value[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0)
            {
                sb.Append('\\', backslashes * 2);
            }
            sb.Append('"');
            return sb.ToString();
        }

        internal static CliResult RunCli(NodeRuntimeInfo rt, string cliScriptPath, string[] args, string dataDir)
        {
            if (rt == null)
            {
                throw new InvalidOperationException("未找到可用的 Node 运行时（系统 Node >= 22 或 Antigravity.exe 内置运行时均不可用）。");
            }
            List<string> allArgs = new List<string>();
            allArgs.Add(cliScriptPath);
            if (args != null)
            {
                allArgs.AddRange(args);
            }

            StringBuilder argLine = new StringBuilder();
            for (int i = 0; i < allArgs.Count; i++)
            {
                if (i > 0) argLine.Append(' ');
                argLine.Append(QuoteArg(allArgs[i]));
            }

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = rt.Path;
            psi.Arguments = argLine.ToString();
            psi.WorkingDirectory = Path.GetDirectoryName(cliScriptPath);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;

            if (rt.RunAsElectron)
            {
                psi.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
            }
            else if (psi.EnvironmentVariables.ContainsKey("ELECTRON_RUN_AS_NODE"))
            {
                psi.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            }

            if (!string.IsNullOrEmpty(dataDir))
            {
                psi.EnvironmentVariables["AGY_WE_DATA_DIR"] = dataDir;
            }

            using (Process proc = Process.Start(psi))
            {
                if (proc == null)
                {
                    throw new InvalidOperationException("启动 Node 运行时进程失败。");
                }
                Task<string> errTask = proc.StandardError.ReadToEndAsync();
                string outText = proc.StandardOutput.ReadToEnd();
                proc.WaitForExit();
                string errText = errTask.Result;
                CliResult res = new CliResult();
                res.ExitCode = proc.ExitCode;
                res.StdOut = outText ?? "";
                res.StdErr = errText ?? "";
                return res;
            }
        }

        internal static bool IsReparsePoint(string path)
        {
            if (string.IsNullOrEmpty(path) || !Directory.Exists(path))
            {
                return false;
            }
            FileAttributes attr = File.GetAttributes(path);
            return (attr & FileAttributes.ReparsePoint) != 0;
        }

        internal static bool IsFileUnlocked(string filePath)
        {
            if (string.IsNullOrEmpty(filePath) || !File.Exists(filePath))
            {
                return true;
            }
            try
            {
                using (FileStream fs = File.Open(filePath, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                {
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        internal static void StopInstalledPortableNode(string pluginDir, Action<string> log)
        {
            if (string.IsNullOrEmpty(pluginDir)) return;
            string portableNode = Path.Combine(pluginDir, "runtime", "node.exe");
            try
            {
                Process[] procs = Process.GetProcessesByName("node");
                foreach (Process p in procs)
                {
                    try
                    {
                        string procPath = p.MainModule != null ? p.MainModule.FileName : null;
                        if (!string.IsNullOrEmpty(procPath) &&
                            string.Equals(procPath, portableNode, StringComparison.OrdinalIgnoreCase))
                        {
                            if (log != null) log("正在停止旧版便携运行时进程 (PID " + p.Id + ")...");
                            p.Kill();
                            p.WaitForExit(3000);
                        }
                    }
                    catch { }
                    finally
                    {
                        p.Dispose();
                    }
                }
            }
            catch { }
        }

        internal static void CloseAntigravityGracefully(string asarPath, string pluginDir, Action<string> log)
        {
            Process[] procs = Process.GetProcessesByName("Antigravity");
            if (procs.Length > 0)
            {
                if (log != null) log(string.Format("正在优雅关闭 {0} 个 Antigravity 进程...", procs.Length));
                foreach (Process p in procs)
                {
                    try
                    {
                        if (!p.HasExited)
                        {
                            p.CloseMainWindow();
                        }
                    }
                    catch { }
                    finally
                    {
                        p.Dispose();
                    }
                }

                DateTime graceDeadline = DateTime.UtcNow.AddMilliseconds(4000);
                while (DateTime.UtcNow < graceDeadline && CountRunningAntigravity() > 0)
                {
                    Thread.Sleep(250);
                }

                Process[] lingering = Process.GetProcessesByName("Antigravity");
                if (lingering.Length > 0)
                {
                    if (log != null) log(string.Format("正在结束残留的 {0} 个 Antigravity 后台进程...", lingering.Length));
                    foreach (Process p in lingering)
                    {
                        try
                        {
                            if (!p.HasExited)
                            {
                                p.Kill();
                            }
                        }
                        catch { }
                        finally
                        {
                            p.Dispose();
                        }
                    }
                }
            }

            StopInstalledPortableNode(pluginDir, log);

            DateTime lockDeadline = DateTime.UtcNow.AddSeconds(8);
            while (DateTime.UtcNow < lockDeadline)
            {
                if (CountRunningAntigravity() == 0 && IsFileUnlocked(asarPath))
                {
                    if (log != null) log("Antigravity 已完全退出，app.asar 文件锁已释放。");
                    return;
                }
                Thread.Sleep(300);
            }

            if (!IsFileUnlocked(asarPath))
            {
                throw new IOException("app.asar 仍被占用（" + asarPath + "），请确认 Antigravity（含托盘图标）已完全退出后重试。");
            }
        }

        private static string SanitizeRelativeZipEntry(string rawEntryName)
        {
            if (string.IsNullOrWhiteSpace(rawEntryName))
            {
                throw new InvalidDataException("安装包内存在空路径条目。");
            }
            string normalized = rawEntryName.Replace('\\', '/').TrimStart('/');
            if (normalized.EndsWith("/", StringComparison.Ordinal))
            {
                return null; // directory marker
            }
            if (Path.IsPathRooted(normalized) || normalized.Contains(":"))
            {
                throw new InvalidDataException("安装包内检测到非法绝对路径：" + rawEntryName);
            }
            string[] segments = normalized.Split('/');
            foreach (string seg in segments)
            {
                if (seg == ".." || seg == "." || string.IsNullOrEmpty(seg))
                {
                    throw new InvalidDataException("安装包内检测到非法路径穿越：" + rawEntryName);
                }
            }
            return normalized;
        }

        private static string EnsureWithinRoot(string rootFull, string relPosix)
        {
            string rootWithSep = rootFull.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal)
                ? rootFull
                : rootFull + Path.DirectorySeparatorChar;
            string destFull = Path.GetFullPath(Path.Combine(rootFull, relPosix.Replace('/', Path.DirectorySeparatorChar)));
            if (!destFull.StartsWith(rootWithSep, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidDataException("目标路径越界：" + relPosix);
            }
            return destFull;
        }

        internal static void ExtractPayloadToTemp(string tempDir)
        {
            Directory.CreateDirectory(tempDir);
            string tempFull = Path.GetFullPath(tempDir);
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(PayloadResourceName))
            {
                if (stream == null)
                {
                    throw new InvalidOperationException("安装器缺少内置插件资源（payload.zip），请重新构建安装器。");
                }
                using (ZipArchive archive = new ZipArchive(stream, ZipArchiveMode.Read))
                {
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        string rel = SanitizeRelativeZipEntry(entry.FullName);
                        if (rel == null) continue;
                        string dest = EnsureWithinRoot(tempFull, rel);
                        string parent = Path.GetDirectoryName(dest);
                        if (!string.IsNullOrEmpty(parent))
                        {
                            Directory.CreateDirectory(parent);
                        }
                        entry.ExtractToFile(dest, true);
                    }
                }
            }
        }

        internal static int ExtractPayloadToPluginDir(string targetPluginDir, Action<string> log)
        {
            // If existing target is a Windows Junction, unlink safely without touching junction target
            if (Directory.Exists(targetPluginDir) && IsReparsePoint(targetPluginDir))
            {
                if (log != null) log("检测到旧版目录连接（Junction），正在安全移除连接...");
                Directory.Delete(targetPluginDir, false);
            }

            Directory.CreateDirectory(targetPluginDir);
            string targetFull = Path.GetFullPath(targetPluginDir);

            // First validate all entries and collect expected file set for mirrored subdirs
            HashSet<string> expectedFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(PayloadResourceName))
            {
                if (stream == null)
                {
                    throw new InvalidOperationException("安装器缺少内置插件资源（payload.zip），请重新构建安装器。");
                }
                using (ZipArchive archive = new ZipArchive(stream, ZipArchiveMode.Read))
                {
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        string rel = SanitizeRelativeZipEntry(entry.FullName);
                        if (rel == null) continue;
                        string dest = EnsureWithinRoot(targetFull, rel);
                        expectedFiles.Add(dest);
                    }

                    // Extract/overwrite all payload files
                    int count = 0;
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        string rel = SanitizeRelativeZipEntry(entry.FullName);
                        if (rel == null) continue;
                        string dest = EnsureWithinRoot(targetFull, rel);
                        string parent = Path.GetDirectoryName(dest);
                        if (!string.IsNullOrEmpty(parent))
                        {
                            Directory.CreateDirectory(parent);
                        }
                        entry.ExtractToFile(dest, true);
                        count++;
                    }

                    // Mirror cleanup ONLY inside the 5 managed source subdirectories (preserves runtime/ or other user extras)
                    int purged = 0;
                    foreach (string dirName in MirroredDirectories)
                    {
                        string subRoot = Path.Combine(targetFull, dirName);
                        if (!Directory.Exists(subRoot)) continue;
                        foreach (string existingFile in Directory.GetFiles(subRoot, "*", SearchOption.AllDirectories))
                        {
                            string fullExisting = Path.GetFullPath(existingFile);
                            if (!expectedFiles.Contains(fullExisting))
                            {
                                try
                                {
                                    File.Delete(fullExisting);
                                    purged++;
                                }
                                catch { }
                            }
                        }
                        RemoveEmptySubdirectories(subRoot);
                    }

                    if (log != null)
                    {
                        if (purged > 0)
                        {
                            log(string.Format("已部署 {0} 个插件文件，并自动清理 {1} 个历史遗留文件。", count, purged));
                        }
                        else
                        {
                            log(string.Format("已部署 {0} 个插件文件（含 WebWallGL 引擎依赖）。", count));
                        }
                    }
                    return count;
                }
            }
        }

        private static void RemoveEmptySubdirectories(string root)
        {
            foreach (string dir in Directory.GetDirectories(root))
            {
                RemoveEmptySubdirectories(dir);
                try
                {
                    if (Directory.GetFiles(dir).Length == 0 && Directory.GetDirectories(dir).Length == 0)
                    {
                        Directory.Delete(dir, false);
                    }
                }
                catch { }
            }
        }

        internal static string WriteHostConfigAtomic(string dataDir, string pluginDir, string effectiveNodePath)
        {
            Directory.CreateDirectory(dataDir);
            string target = Path.Combine(dataDir, "host-config.json");
            string tmp = target + "." + Process.GetCurrentProcess().Id + ".tmp";

            string fullPlugin = Path.GetFullPath(pluginDir);
            Dictionary<string, object> obj = new Dictionary<string, object>();
            obj["pluginRoot"] = fullPlugin;
            obj["sourceRoot"] = fullPlugin;
            obj["nodePath"] = effectiveNodePath ?? "";
            obj["updatedAt"] = DateTime.UtcNow.ToString("o");

            JavaScriptSerializer ser = new JavaScriptSerializer();
            string pretty = FormatSimpleJsonObject(obj, ser);

            UTF8Encoding utf8NoBom = new UTF8Encoding(false);
            File.WriteAllText(tmp, pretty + "\n", utf8NoBom);
            if (File.Exists(target))
            {
                try
                {
                    File.Replace(tmp, target, null, true);
                }
                catch
                {
                    File.Copy(tmp, target, true);
                    try { File.Delete(tmp); } catch { }
                }
            }
            else
            {
                File.Move(tmp, target);
            }
            return target;
        }

        private static string FormatSimpleJsonObject(Dictionary<string, object> map, JavaScriptSerializer ser)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append("{\n");
            int idx = 0;
            foreach (KeyValuePair<string, object> kv in map)
            {
                if (idx > 0) sb.Append(",\n");
                sb.Append("  ").Append(ser.Serialize(kv.Key)).Append(": ").Append(ser.Serialize(kv.Value));
                idx++;
            }
            sb.Append("\n}");
            return sb.ToString();
        }

        internal static void RemovePluginDirSafely(string pluginDir, Action<string> log)
        {
            if (string.IsNullOrEmpty(pluginDir) || !Directory.Exists(pluginDir))
            {
                if (log != null) log("全局插件目录本就不存在，跳过目录清理。");
                return;
            }
            if (IsReparsePoint(pluginDir))
            {
                Directory.Delete(pluginDir, false);
                if (log != null) log("已移除插件目录连接（Junction）：" + pluginDir);
            }
            else
            {
                Directory.Delete(pluginDir, true);
                if (log != null) log("已移除全局插件目录：" + pluginDir);
            }
        }

        internal static EnvSnapshot CollectPreflight(string explicitAsar, string pluginsRoot, string dataDir, string explicitNode)
        {
            EnvSnapshot snap = new EnvSnapshot();
            snap.PluginsRoot = string.IsNullOrWhiteSpace(pluginsRoot) ? GetDefaultPluginsRoot() : Path.GetFullPath(pluginsRoot);
            snap.PluginDir = Path.Combine(snap.PluginsRoot, PluginFolderName);
            snap.DataDir = string.IsNullOrWhiteSpace(dataDir) ? GetDefaultDataDir() : Path.GetFullPath(dataDir);

            string exePath;
            string asarPath;
            LocateAntigravity(explicitAsar, out exePath, out asarPath);
            snap.AntigravityExe = exePath;
            snap.AsarPath = asarPath;
            snap.AntigravityVersion = ResolveVersionForExe(exePath);
            snap.RunningAntigravityCount = CountRunningAntigravity();
            snap.PluginInstalled = File.Exists(Path.Combine(snap.PluginDir, "plugin.json"));
            snap.HostBridgeSynced = File.Exists(Path.Combine(snap.PluginDir, "host", "renderer-overlay.js"));
            snap.NodeRuntime = ResolveNodeRuntime(explicitNode, snap.PluginDir, snap.AntigravityExe, true);

            // Inspect app.asar read-only via embedded cli.js (never mutates disk)
            if (snap.NodeRuntime != null && !string.IsNullOrEmpty(snap.AsarPath) && File.Exists(snap.AsarPath))
            {
                string installedCli = Path.Combine(snap.PluginDir, "cli.js");
                string tempDir = null;
                try
                {
                    string cliToRun = File.Exists(installedCli) ? installedCli : null;
                    if (cliToRun == null)
                    {
                        tempDir = Path.Combine(Path.GetTempPath(), "agy-we-probe-" + Guid.NewGuid().ToString("N").Substring(0, 8));
                        ExtractPayloadToTemp(tempDir);
                        cliToRun = Path.Combine(tempDir, "cli.js");
                    }
                    CliResult res = RunCli(snap.NodeRuntime, cliToRun, new string[] { "status", "--asar", snap.AsarPath, "--json" }, snap.DataDir);
                    if (res.ExitCode == 0 && !string.IsNullOrWhiteSpace(res.StdOut))
                    {
                        JavaScriptSerializer ser = new JavaScriptSerializer();
                        Dictionary<string, object> parsed = ser.Deserialize<Dictionary<string, object>>(res.StdOut);
                        if (parsed != null && parsed.ContainsKey("asar"))
                        {
                            Dictionary<string, object> asar = parsed["asar"] as Dictionary<string, object>;
                            if (asar != null)
                            {
                                snap.AsarPatched = ReadBool(asar, "weInstalled");
                                snap.ContextViewerPresent = ReadBool(asar, "contextViewerPresent");
                                snap.BackupExists = ReadBool(asar, "backupExists");
                                snap.AsarError = ReadString(asar, "error");
                            }
                        }
                    }
                }
                catch (Exception ex)
                {
                    snap.AsarError = ex.Message;
                }
                finally
                {
                    if (!string.IsNullOrEmpty(tempDir))
                    {
                        try { Directory.Delete(tempDir, true); } catch { }
                    }
                }
            }
            return snap;
        }

        internal static bool ReadBool(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return false;
            if (dict[key] is bool) return (bool)dict[key];
            return false;
        }

        internal static string ReadString(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return null;
            return Convert.ToString(dict[key]);
        }

        internal static void ExecuteInstall(
            EnvSnapshot snap,
            string explicitNode,
            bool closeIfRunning,
            Action<int> setProgress,
            Action<string> log)
        {
            if (string.IsNullOrEmpty(snap.AsarPath) || !File.Exists(snap.AsarPath))
            {
                throw new FileNotFoundException("未定位到 Antigravity 的 resources\\app.asar 文件。");
            }
            NodeRuntimeInfo rt = ResolveNodeRuntime(explicitNode, snap.PluginDir, snap.AntigravityExe, true);
            if (rt == null)
            {
                throw new InvalidOperationException("未找到可用的 Node 运行时（系统 Node >= 22 或 Antigravity.exe 内置 Node 均不可用）。");
            }

            if (setProgress != null) setProgress(15);
            if (closeIfRunning)
            {
                CloseAntigravityGracefully(snap.AsarPath, snap.PluginDir, log);
            }
            else if (!IsFileUnlocked(snap.AsarPath))
            {
                throw new IOException("app.asar 当前正被占用，请先完全退出 Antigravity。");
            }

            if (setProgress != null) setProgress(35);
            if (log != null) log("正在将内置插件与 WebWallGL 引擎部署到：" + snap.PluginDir);
            ExtractPayloadToPluginDir(snap.PluginDir, log);

            if (setProgress != null) setProgress(55);
            // Prefer installed portable node if present, else resolved runtime (system Node >=22 or Antigravity.exe)
            string portableNode = Path.Combine(snap.PluginDir, "runtime", "node.exe");
            string effectiveNodePath = File.Exists(portableNode) ? portableNode : rt.Path;
            string hostCfg = WriteHostConfigAtomic(snap.DataDir, snap.PluginDir, effectiveNodePath);
            if (log != null) log("已写入宿主配置：" + hostCfg + "（运行时：" + rt.Source + " " + rt.Version + "）");

            if (setProgress != null) setProgress(75);
            if (log != null) log("正在无损注入 / 恢复 app.asar（自动保留独立备份与 Context Viewer 共存）...");
            string cliPath = Path.Combine(snap.PluginDir, "cli.js");
            CliResult patchRes = RunCli(rt, cliPath, new string[] { "recover", "--asar", snap.AsarPath, "--skip-host-config", "--json" }, snap.DataDir);
            if (patchRes.ExitCode != 0)
            {
                string detail = !string.IsNullOrWhiteSpace(patchRes.StdErr) ? patchRes.StdErr.Trim() : patchRes.StdOut.Trim();
                throw new InvalidOperationException("注入 app.asar 失败（退出码 " + patchRes.ExitCode + "）：" + detail);
            }

            if (setProgress != null) setProgress(92);
            CliResult statusRes = RunCli(rt, cliPath, new string[] { "status", "--asar", snap.AsarPath, "--json" }, snap.DataDir);
            if (statusRes.ExitCode != 0)
            {
                throw new InvalidOperationException("安装后状态校验失败（退出码 " + statusRes.ExitCode + "）。");
            }

            JavaScriptSerializer ser = new JavaScriptSerializer();
            Dictionary<string, object> parsed = ser.Deserialize<Dictionary<string, object>>(statusRes.StdOut);
            Dictionary<string, object> asar = parsed != null && parsed.ContainsKey("asar") ? parsed["asar"] as Dictionary<string, object> : null;
            if (!ReadBool(asar, "weInstalled"))
            {
                throw new InvalidOperationException("回读校验失败：app.asar 中未检测到有效的壁纸引擎注入标记。");
            }
            if (ReadBool(asar, "contextViewerPresent") && log != null)
            {
                log("共存校验通过：antigravity-context-viewer 保持完好。");
            }

            if (setProgress != null) setProgress(100);
            if (log != null) log("安装与配置全部完成！删除本安装器文件也不影响插件正常运行。");
        }

        internal static void ExecuteUninstall(
            EnvSnapshot snap,
            string explicitNode,
            bool closeIfRunning,
            Action<int> setProgress,
            Action<string> log)
        {
            if (string.IsNullOrEmpty(snap.AsarPath) || !File.Exists(snap.AsarPath))
            {
                throw new FileNotFoundException("未定位到 Antigravity 的 resources\\app.asar 文件。");
            }
            // Do not use installed portable node during uninstall because we will delete the plugin folder
            NodeRuntimeInfo rt = ResolveNodeRuntime(explicitNode, snap.PluginDir, snap.AntigravityExe, false);
            if (rt == null)
            {
                throw new InvalidOperationException("未找到可用的 Node 运行时（系统 Node >= 22 或 Antigravity.exe 内置 Node 均不可用）。");
            }

            if (setProgress != null) setProgress(15);
            if (closeIfRunning)
            {
                CloseAntigravityGracefully(snap.AsarPath, snap.PluginDir, log);
            }
            else if (!IsFileUnlocked(snap.AsarPath))
            {
                throw new IOException("app.asar 当前正被占用，请先完全退出 Antigravity。");
            }

            string tempDir = Path.Combine(Path.GetTempPath(), "agy-we-uninst-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            try
            {
                if (setProgress != null) setProgress(40);
                ExtractPayloadToTemp(tempDir);
                string cliPath = Path.Combine(tempDir, "cli.js");

                if (log != null) log("正在从 app.asar 精准移除壁纸引擎注入（保留 Context Viewer）...");
                CliResult unpatchRes = RunCli(rt, cliPath, new string[] { "uninstall", "--asar", snap.AsarPath, "--json" }, snap.DataDir);
                if (unpatchRes.ExitCode != 0)
                {
                    string detail = !string.IsNullOrWhiteSpace(unpatchRes.StdErr) ? unpatchRes.StdErr.Trim() : unpatchRes.StdOut.Trim();
                    throw new InvalidOperationException("还原 app.asar 失败（退出码 " + unpatchRes.ExitCode + "）：" + detail);
                }

                if (setProgress != null) setProgress(72);
                RemovePluginDirSafely(snap.PluginDir, log);

                if (setProgress != null) setProgress(92);
                CliResult statusRes = RunCli(rt, cliPath, new string[] { "status", "--asar", snap.AsarPath, "--json" }, snap.DataDir);
                if (statusRes.ExitCode == 0 && !string.IsNullOrWhiteSpace(statusRes.StdOut))
                {
                    JavaScriptSerializer ser = new JavaScriptSerializer();
                    Dictionary<string, object> parsed = ser.Deserialize<Dictionary<string, object>>(statusRes.StdOut);
                    Dictionary<string, object> asar = parsed != null && parsed.ContainsKey("asar") ? parsed["asar"] as Dictionary<string, object> : null;
                    if (ReadBool(asar, "weInstalled"))
                    {
                        throw new InvalidOperationException("卸载回读校验失败：app.asar 中仍残留壁纸引擎注入。");
                    }
                    if (ReadBool(asar, "contextViewerPresent") && log != null)
                    {
                        log("共存校验通过：antigravity-context-viewer 完整保留未受影响。");
                    }
                }
            }
            finally
            {
                try
                {
                    if (Directory.Exists(tempDir))
                    {
                        Directory.Delete(tempDir, true);
                    }
                }
                catch { }
            }

            if (setProgress != null) setProgress(100);
            if (log != null) log("恢复并卸载完成！个人设置、预设与本地上传壁纸仍保留在：" + snap.DataDir);
        }
    }

    internal sealed class InstallerForm : Form
    {
        private readonly Panel _headerPanel;
        private readonly Label _lblHeaderTitle;
        private readonly Label _lblHeaderSubtitle;

        private readonly Panel _cardPanel;
        private readonly Label _lblCardTitle;
        private readonly Label _lblCardDesc;
        private readonly Label _lblCardStatus;

        private readonly ProgressBar _progressBar;
        private readonly Panel _logBorderPanel;
        private readonly TextBox _txtLog;

        private readonly Panel _footerPanel;
        private readonly Button _btnUninstall;
        private readonly Button _btnOpenDir;
        private readonly Button _btnInstall;
        private readonly Button _btnCancel;

        private readonly Icon _customIcon;

        private EnvSnapshot _snapshot;
        private string _selectedAsarOverride;
        private bool _busy;
        private bool _mutating;

        internal InstallerForm()
        {
            Text = "Antigravity 壁纸引擎 · 安装与配置工具";
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(656, 516);
            MinimumSize = new Size(620, 486);
            BackColor = Color.FromArgb(247, 248, 250);
            Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular, GraphicsUnit.Point);
            AutoScaleMode = AutoScaleMode.Dpi;
            DoubleBuffered = true;

            _customIcon = LoadAssociatedIcon();
            if (_customIcon != null)
            {
                Icon = _customIcon;
            }

            // 1. Dark Header Banner
            _headerPanel = new Panel();
            _headerPanel.Dock = DockStyle.Top;
            _headerPanel.Height = 76;
            _headerPanel.BackColor = Color.FromArgb(14, 18, 28);
            _headerPanel.Padding = new Padding(22, 14, 22, 12);

            _lblHeaderTitle = new Label();
            _lblHeaderTitle.Text = "Antigravity 壁纸引擎安装器";
            _lblHeaderTitle.ForeColor = Color.White;
            _lblHeaderTitle.Font = new Font("Microsoft YaHei UI", 14.5F, FontStyle.Bold, GraphicsUnit.Point);
            _lblHeaderTitle.AutoSize = true;
            _lblHeaderTitle.Location = new Point(22, 12);

            _lblHeaderSubtitle = new Label();
            _lblHeaderSubtitle.Text = "全界面动态壁纸、iOS 液态玻璃与 Wallpaper Engine 实时联动套件";
            _lblHeaderSubtitle.ForeColor = Color.FromArgb(96, 165, 250);
            _lblHeaderSubtitle.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular, GraphicsUnit.Point);
            _lblHeaderSubtitle.AutoSize = true;
            _lblHeaderSubtitle.Location = new Point(24, 44);

            _headerPanel.Controls.Add(_lblHeaderTitle);
            _headerPanel.Controls.Add(_lblHeaderSubtitle);

            // 2. Bottom Footer Action Bar
            _footerPanel = new Panel();
            _footerPanel.Dock = DockStyle.Bottom;
            _footerPanel.Height = 62;
            _footerPanel.BackColor = Color.FromArgb(247, 248, 250);
            _footerPanel.Padding = new Padding(22, 12, 22, 14);

            _btnUninstall = CreateSecondaryButton("恢复并卸载", 118);
            _btnUninstall.Click += OnUninstallClick;

            _btnOpenDir = CreateSecondaryButton("打开目录", 104);
            _btnOpenDir.Click += OnOpenDirClick;

            _btnInstall = CreatePrimaryButton("立即安装", 128);
            _btnInstall.Click += OnInstallClick;

            _btnCancel = CreateSecondaryButton("取消", 96);
            _btnCancel.Click += OnCancelClick;

            _footerPanel.Controls.Add(_btnUninstall);
            _footerPanel.Controls.Add(_btnOpenDir);
            _footerPanel.Controls.Add(_btnInstall);
            _footerPanel.Controls.Add(_btnCancel);
            _footerPanel.Resize += delegate { LayoutFooterButtons(); };

            // 3. Main Content Container
            Panel body = new Panel();
            body.Dock = DockStyle.Fill;
            body.Padding = new Padding(22, 16, 22, 6);

            // 3a. Top Status Card
            _cardPanel = new Panel();
            _cardPanel.Dock = DockStyle.Top;
            _cardPanel.Size = new Size(612, 122);
            _cardPanel.BackColor = Color.White;
            _cardPanel.Padding = new Padding(16, 13, 16, 12);
            _cardPanel.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen p = new Pen(Color.FromArgb(212, 218, 226)))
                {
                    e.Graphics.DrawRectangle(p, 0, 0, _cardPanel.Width - 1, _cardPanel.Height - 1);
                }
            };

            _lblCardTitle = new Label();
            _lblCardTitle.Text = "正在检测本机 Antigravity 环境...";
            _lblCardTitle.ForeColor = Color.FromArgb(17, 24, 39);
            _lblCardTitle.Font = new Font("Microsoft YaHei UI", 10.5F, FontStyle.Bold, GraphicsUnit.Point);
            _lblCardTitle.AutoSize = true;
            _lblCardTitle.Location = new Point(16, 13);

            _lblCardDesc = new Label();
            _lblCardDesc.Text = "将部署插件与 WebWallGL 引擎至全局插件目录，并无损注入主窗口 app.asar（自动留存独立备份，与 Context Viewer 共存）。请点击「立即安装」开始，或点击「取消」退出。";
            _lblCardDesc.ForeColor = Color.FromArgb(55, 65, 81);
            _lblCardDesc.Font = new Font("Microsoft YaHei UI", 8.75F, FontStyle.Regular, GraphicsUnit.Point);
            _lblCardDesc.AutoSize = false;
            _lblCardDesc.Location = new Point(16, 41);
            _lblCardDesc.Size = new Size(580, 42);

            _lblCardStatus = new Label();
            _lblCardStatus.Text = "环境预检中，请稍候...";
            _lblCardStatus.ForeColor = Color.FromArgb(107, 114, 128);
            _lblCardStatus.Font = new Font("Microsoft YaHei UI", 8.25F, FontStyle.Regular, GraphicsUnit.Point);
            _lblCardStatus.AutoSize = false;
            _lblCardStatus.Location = new Point(16, 90);
            _lblCardStatus.Size = new Size(580, 20);
            _lblCardStatus.AutoEllipsis = true;

            _cardPanel.Controls.Add(_lblCardTitle);
            _cardPanel.Controls.Add(_lblCardDesc);
            _cardPanel.Controls.Add(_lblCardStatus);
            _cardPanel.Resize += delegate
            {
                int innerW = Math.Max(160, _cardPanel.ClientSize.Width - 32);
                _lblCardDesc.Width = innerW;
                _lblCardStatus.Width = innerW;
            };

            // 3b. Progress Bar wrapper
            Panel progressWrap = new Panel();
            progressWrap.Dock = DockStyle.Top;
            progressWrap.Height = 28;
            progressWrap.Padding = new Padding(0, 10, 0, 6);

            _progressBar = new ProgressBar();
            _progressBar.Dock = DockStyle.Fill;
            _progressBar.Minimum = 0;
            _progressBar.Maximum = 100;
            _progressBar.Value = 0;
            _progressBar.Style = ProgressBarStyle.Continuous;
            progressWrap.Controls.Add(_progressBar);

            // 3c. Log Box with crisp border + blue bottom accent bar
            _logBorderPanel = new Panel();
            _logBorderPanel.Dock = DockStyle.Fill;
            _logBorderPanel.BackColor = Color.White;
            _logBorderPanel.Padding = new Padding(8, 6, 8, 6);
            _logBorderPanel.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen borderPen = new Pen(Color.FromArgb(209, 213, 219)))
                {
                    e.Graphics.DrawRectangle(borderPen, 0, 0, _logBorderPanel.Width - 1, _logBorderPanel.Height - 1);
                }
                using (SolidBrush accent = new SolidBrush(Color.FromArgb(0, 102, 255)))
                {
                    e.Graphics.FillRectangle(accent, 0, _logBorderPanel.Height - 2, _logBorderPanel.Width, 2);
                }
            };

            _txtLog = new TextBox();
            _txtLog.Dock = DockStyle.Fill;
            _txtLog.Multiline = true;
            _txtLog.ReadOnly = true;
            _txtLog.ScrollBars = ScrollBars.Vertical;
            _txtLog.BorderStyle = BorderStyle.None;
            _txtLog.BackColor = Color.White;
            _txtLog.ForeColor = Color.FromArgb(31, 41, 55);
            _txtLog.Font = new Font("Consolas", 9F, FontStyle.Regular, GraphicsUnit.Point);
            _txtLog.WordWrap = true;
            _txtLog.TabStop = false;
            _logBorderPanel.Controls.Add(_txtLog);

            // Add in correct Z-order for DockStyle.Fill + DockStyle.Top
            body.Controls.Add(_logBorderPanel);
            body.Controls.Add(progressWrap);
            body.Controls.Add(_cardPanel);

            Controls.Add(body);
            Controls.Add(_footerPanel);
            Controls.Add(_headerPanel);

            LayoutFooterButtons();
            Shown += OnFormShown;
            FormClosing += OnFormClosing;
        }

        private static Button CreatePrimaryButton(string text, int width)
        {
            Button btn = new Button();
            btn.Text = text;
            btn.Size = new Size(width, 34);
            btn.FlatStyle = FlatStyle.Flat;
            btn.FlatAppearance.BorderSize = 0;
            btn.BackColor = Color.FromArgb(0, 102, 255);
            btn.FlatAppearance.MouseOverBackColor = Color.FromArgb(0, 82, 204);
            btn.FlatAppearance.MouseDownBackColor = Color.FromArgb(0, 66, 168);
            btn.ForeColor = Color.White;
            btn.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Bold, GraphicsUnit.Point);
            btn.Cursor = Cursors.Hand;
            btn.UseVisualStyleBackColor = false;
            return btn;
        }

        private static Button CreateSecondaryButton(string text, int width)
        {
            Button btn = new Button();
            btn.Text = text;
            btn.Size = new Size(width, 34);
            btn.FlatStyle = FlatStyle.Flat;
            btn.FlatAppearance.BorderSize = 1;
            btn.FlatAppearance.BorderColor = Color.FromArgb(209, 213, 219);
            btn.BackColor = Color.FromArgb(243, 244, 246);
            btn.FlatAppearance.MouseOverBackColor = Color.FromArgb(229, 231, 235);
            btn.FlatAppearance.MouseDownBackColor = Color.FromArgb(209, 213, 219);
            btn.ForeColor = Color.FromArgb(31, 41, 55);
            btn.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular, GraphicsUnit.Point);
            btn.Cursor = Cursors.Hand;
            btn.UseVisualStyleBackColor = false;
            return btn;
        }

        private void LayoutFooterButtons()
        {
            int leftPad = 22;
            int rightPad = 22;
            int gap = 10;
            int y = (_footerPanel.Height - _btnInstall.Height) / 2;

            _btnUninstall.Location = new Point(leftPad, y);
            _btnOpenDir.Location = new Point(_btnUninstall.Right + gap, y);

            _btnCancel.Location = new Point(_footerPanel.ClientSize.Width - rightPad - _btnCancel.Width, y);
            _btnInstall.Location = new Point(_btnCancel.Left - gap - _btnInstall.Width, y);
        }

        private static Icon LoadAssociatedIcon()
        {
            try
            {
                string exePath = Assembly.GetExecutingAssembly().Location;
                if (!string.IsNullOrEmpty(exePath) && File.Exists(exePath))
                {
                    return Icon.ExtractAssociatedIcon(exePath);
                }
            }
            catch { }
            return null;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && _customIcon != null)
            {
                _customIcon.Dispose();
            }
            base.Dispose(disposing);
        }

        private void AppendLog(string message)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                BeginInvoke(new Action<string>(AppendLog), message);
                return;
            }
            string stamp = DateTime.Now.ToString("HH:mm:ss");
            string line = "[" + stamp + "] " + message + Environment.NewLine;
            _txtLog.AppendText(line);
            _txtLog.SelectionStart = _txtLog.TextLength;
            _txtLog.ScrollToCaret();
        }

        private void SetProgress(int value)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                BeginInvoke(new Action<int>(SetProgress), value);
                return;
            }
            int clamped = Math.Max(0, Math.Min(100, value));
            _progressBar.Value = clamped;
        }

        private void SetBusy(bool busy, bool mutating)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                BeginInvoke(new Action<bool, bool>(SetBusy), busy, mutating);
                return;
            }
            _busy = busy;
            _mutating = mutating;
            _btnInstall.Enabled = !busy;
            _btnUninstall.Enabled = !busy;
            _btnOpenDir.Enabled = !busy;
            _btnCancel.Enabled = !mutating;
            UseWaitCursor = busy;
        }

        private void ApplySnapshotToCard(EnvSnapshot snap)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                BeginInvoke(new Action<EnvSnapshot>(ApplySnapshotToCard), snap);
                return;
            }
            _snapshot = snap;

            if (snap.PluginInstalled && snap.AsarPatched)
            {
                _lblCardTitle.Text = "Antigravity 壁纸引擎已安装（可更新部署或卸载恢复）";
                _btnInstall.Text = "立即安装";
            }
            else
            {
                _lblCardTitle.Text = "是否安装 Antigravity 壁纸引擎？";
                _btnInstall.Text = "立即安装";
            }

            string agyText;
            if (!string.IsNullOrEmpty(snap.AsarPath))
            {
                string ver = !string.IsNullOrEmpty(snap.AntigravityVersion) ? snap.AntigravityVersion : "已检测到";
                string runTag = snap.RunningAntigravityCount > 0 ? "运行中" : "未运行";
                string patchTag = snap.AsarPatched ? "主界面已注入" : "主界面未注入";
                agyText = string.Format("Antigravity: {0} ({1} · {2}) | {3}", ver, runTag, patchTag, snap.PluginDir);
            }
            else
            {
                agyText = "Antigravity: 未自动检测到（点击按钮后可手动选择 Antigravity.exe）";
            }
            _lblCardStatus.Text = agyText;
        }

        private async void OnFormShown(object sender, EventArgs e)
        {
            await RefreshPreflightAsync(true);
        }

        private async Task RefreshPreflightAsync(bool logSummary)
        {
            SetBusy(true, false);
            try
            {
                EnvSnapshot snap = await Task.Run(delegate
                {
                    return InstallerCore.CollectPreflight(_selectedAsarOverride, null, null, null);
                });
                if (IsDisposed) return;
                ApplySnapshotToCard(snap);

                if (logSummary)
                {
                    AppendLog("环境只读预检完成，当前未对本机做任何修改，等待你确认操作。");
                    AppendLog("全局插件目录：" + snap.PluginDir);
                    AppendLog("配置数据目录：" + snap.DataDir);
                    if (!string.IsNullOrEmpty(snap.AntigravityExe))
                    {
                        string ver = !string.IsNullOrEmpty(snap.AntigravityVersion) ? snap.AntigravityVersion + "，" : "";
                        string runState = snap.RunningAntigravityCount > 0 ? "运行中" : "未运行";
                        AppendLog("检测到 Antigravity Desktop: " + snap.AntigravityExe + " (" + ver + runState + ")");
                    }
                    else if (!string.IsNullOrEmpty(snap.AsarPath))
                    {
                        AppendLog("检测到 app.asar：" + snap.AsarPath);
                    }
                    else
                    {
                        AppendLog("未在默认位置检测到 Antigravity，执行操作时可手动选择 Antigravity.exe 或 app.asar。");
                    }

                    if (snap.NodeRuntime != null)
                    {
                        AppendLog("可用运行时：" + snap.NodeRuntime.Source + " (" + snap.NodeRuntime.Version + ")");
                    }
                    else
                    {
                        AppendLog("警告：暂未检测到系统 Node (>=22) 或 Antigravity.exe 内置运行时。");
                    }

                    string pluginState = (snap.PluginInstalled && snap.HostBridgeSynced) ? "已同步" : "未安装";
                    string asarState = snap.AsarPatched ? "已注入" : "未注入";
                    string cvState = snap.ContextViewerPresent ? "Context Viewer 共存完好" : "未检测到 Context Viewer";
                    AppendLog("当前状态：插件" + pluginState + " | 主界面" + asarState + " | " + cvState);
                    if (!string.IsNullOrEmpty(snap.AsarError))
                    {
                        AppendLog("预检提示：" + snap.AsarError);
                    }
                }
            }
            catch (Exception ex)
            {
                AppendLog("环境预检异常：" + ex.Message);
            }
            finally
            {
                SetBusy(false, false);
            }
        }

        private bool EnsureAntigravityTargetReady()
        {
            if (_snapshot == null)
            {
                _snapshot = InstallerCore.CollectPreflight(null, null, null, null);
            }
            if (!string.IsNullOrEmpty(_snapshot.AsarPath) && File.Exists(_snapshot.AsarPath))
            {
                return true;
            }

            using (OpenFileDialog dlg = new OpenFileDialog())
            {
                dlg.Title = "请选择 Antigravity.exe 或 resources\\app.asar";
                dlg.Filter = "Antigravity 程序或 ASAR|Antigravity.exe;app.asar|所有文件 (*.*)|*.*";
                dlg.CheckFileExists = true;
                if (dlg.ShowDialog(this) != DialogResult.OK)
                {
                    AppendLog("已取消选择 Antigravity 路径。");
                    return false;
                }
                string exePath;
                string asarPath;
                if (!InstallerCore.ResolveFromExplicitPath(dlg.FileName, out exePath, out asarPath))
                {
                    MessageBox.Show(this, "所选文件无法定位到 resources\\app.asar，请重新选择 Antigravity.exe 或 app.asar。", "路径无效", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return false;
                }
                _selectedAsarOverride = asarPath;
                _snapshot.AntigravityExe = exePath;
                _snapshot.AsarPath = asarPath;
                _snapshot.AntigravityVersion = InstallerCore.ResolveVersionForExe(exePath);
                if (_snapshot.NodeRuntime == null)
                {
                    _snapshot.NodeRuntime = InstallerCore.ResolveNodeRuntime(null, _snapshot.PluginDir, _snapshot.AntigravityExe, true);
                }
                ApplySnapshotToCard(_snapshot);
                AppendLog("已手动选择目标：" + asarPath);
                return true;
            }
        }

        private bool ConfirmCloseIfRunning(out bool closedByInstaller)
        {
            closedByInstaller = false;
            int running = InstallerCore.CountRunningAntigravity();
            if (running <= 0)
            {
                return true;
            }
            DialogResult choice = MessageBox.Show(
                this,
                string.Format("检测到 Antigravity 桌面端正在运行（{0} 个进程），会锁定 resources\\app.asar。\r\n\r\n是否先由安装器优雅关闭 Antigravity，待操作完成后询问是否重新启动？\r\n（选择「否」将取消本次操作，不做任何修改。）", running),
                "需要关闭 Antigravity",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question,
                MessageBoxDefaultButton.Button1);

            if (choice != DialogResult.Yes)
            {
                AppendLog("用户取消了关闭 Antigravity，本次操作已中止（未做任何修改）。");
                return false;
            }
            closedByInstaller = true;
            return true;
        }

        private void OfferRelaunchIfNeeded(bool closedByInstaller)
        {
            if (_snapshot == null || string.IsNullOrEmpty(_snapshot.AntigravityExe) || !File.Exists(_snapshot.AntigravityExe))
            {
                return;
            }
            if (!closedByInstaller && InstallerCore.CountRunningAntigravity() > 0)
            {
                return;
            }
            DialogResult ans = MessageBox.Show(
                this,
                "操作已完成！是否立即启动 Antigravity 桌面端？",
                "完成",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Information,
                MessageBoxDefaultButton.Button1);
            if (ans == DialogResult.Yes)
            {
                try
                {
                    Process.Start(new ProcessStartInfo(_snapshot.AntigravityExe) { UseShellExecute = true });
                    AppendLog("已启动 Antigravity 桌面端：" + _snapshot.AntigravityExe);
                }
                catch (Exception ex)
                {
                    AppendLog("启动 Antigravity 失败：" + ex.Message);
                }
            }
        }

        private async void OnInstallClick(object sender, EventArgs e)
        {
            if (_busy) return;
            if (!EnsureAntigravityTargetReady()) return;

            bool shouldClose;
            if (!ConfirmCloseIfRunning(out shouldClose)) return;

            SetBusy(true, true);
            SetProgress(5);
            AppendLog("── 开始安装与配置 Antigravity 壁纸引擎 ──");
            bool ok = false;
            try
            {
                await Task.Run(delegate
                {
                    InstallerCore.ExecuteInstall(_snapshot, null, shouldClose, SetProgress, AppendLog);
                });
                ok = true;
            }
            catch (Exception ex)
            {
                SetProgress(0);
                AppendLog("[错误] 安装失败：" + ex.Message);
                MessageBox.Show(this, "安装失败：\r\n" + ex.Message, "安装失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                SetBusy(false, false);
            }

            if (ok)
            {
                await RefreshPreflightAsync(false);
                OfferRelaunchIfNeeded(shouldClose);
            }
        }

        private async void OnUninstallClick(object sender, EventArgs e)
        {
            if (_busy) return;
            if (!EnsureAntigravityTargetReady()) return;

            DialogResult confirm = MessageBox.Show(
                this,
                "将从 app.asar 移除壁纸引擎注入并删除全局插件目录（完整保留 antigravity-context-viewer 以及你在 ~/.antigravity-wallpaper-engine 中的个人设置与壁纸）。\r\n\r\n确定执行「恢复并卸载」吗？",
                "确认恢复并卸载",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Warning,
                MessageBoxDefaultButton.Button2);
            if (confirm != DialogResult.Yes)
            {
                return;
            }

            bool shouldClose;
            if (!ConfirmCloseIfRunning(out shouldClose)) return;

            SetBusy(true, true);
            SetProgress(5);
            AppendLog("── 开始恢复原版并卸载壁纸引擎 ──");
            bool ok = false;
            try
            {
                await Task.Run(delegate
                {
                    InstallerCore.ExecuteUninstall(_snapshot, null, shouldClose, SetProgress, AppendLog);
                });
                ok = true;
            }
            catch (Exception ex)
            {
                SetProgress(0);
                AppendLog("[错误] 卸载失败：" + ex.Message);
                MessageBox.Show(this, "恢复并卸载失败：\r\n" + ex.Message, "卸载失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                SetBusy(false, false);
            }

            if (ok)
            {
                await RefreshPreflightAsync(false);
                OfferRelaunchIfNeeded(shouldClose);
            }
        }

        private void OnOpenDirClick(object sender, EventArgs e)
        {
            if (_busy) return;
            string dataDir = (_snapshot != null && !string.IsNullOrEmpty(_snapshot.DataDir))
                ? _snapshot.DataDir
                : InstallerCore.GetDefaultDataDir();
            try
            {
                if (!Directory.Exists(dataDir))
                {
                    Directory.CreateDirectory(dataDir);
                }
                Process.Start(new ProcessStartInfo("explorer.exe", "\"" + dataDir + "\"") { UseShellExecute = true });
                AppendLog("已打开配置数据目录：" + dataDir);
            }
            catch (Exception ex)
            {
                AppendLog("打开目录失败：" + ex.Message);
                MessageBox.Show(this, "无法打开目录：\r\n" + ex.Message, "打开目录失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OnCancelClick(object sender, EventArgs e)
        {
            if (_mutating) return;
            Close();
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            if (_mutating)
            {
                e.Cancel = true;
                MessageBox.Show(this, "正在写入插件或修改 app.asar，请等待当前步骤完成再关闭窗口。", "请稍候", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
        }
    }

    internal static class Program
    {
        private static HeadlessOptions ParseHeadlessArgs(string[] args)
        {
            if (args == null || args.Length == 0)
            {
                return null;
            }
            HeadlessOptions opts = null;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (string.Equals(a, "--headless", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    if (opts == null) opts = new HeadlessOptions();
                    opts.Command = args[++i].Trim().ToLowerInvariant();
                }
                else if (string.Equals(a, "--asar", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    if (opts == null) opts = new HeadlessOptions();
                    opts.AsarPath = args[++i];
                }
                else if (string.Equals(a, "--plugins-root", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    if (opts == null) opts = new HeadlessOptions();
                    opts.PluginsRoot = args[++i];
                }
                else if (string.Equals(a, "--data-dir", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    if (opts == null) opts = new HeadlessOptions();
                    opts.DataDir = args[++i];
                }
                else if (string.Equals(a, "--node", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    if (opts == null) opts = new HeadlessOptions();
                    opts.NodeExe = args[++i];
                }
                else if (string.Equals(a, "--allow-close", StringComparison.OrdinalIgnoreCase))
                {
                    if (opts == null) opts = new HeadlessOptions();
                    opts.AllowClose = true;
                }
                else if (string.Equals(a, "--no-close", StringComparison.OrdinalIgnoreCase))
                {
                    if (opts == null) opts = new HeadlessOptions();
                    opts.AllowClose = false;
                }
            }
            return (opts != null && !string.IsNullOrEmpty(opts.Command)) ? opts : null;
        }

        private static int RunHeadless(HeadlessOptions opts)
        {
            try
            {
                UTF8Encoding utf8 = new UTF8Encoding(false);
                StreamWriter outWriter = new StreamWriter(Console.OpenStandardOutput(), utf8);
                outWriter.AutoFlush = true;
                Console.SetOut(outWriter);
                StreamWriter errWriter = new StreamWriter(Console.OpenStandardError(), utf8);
                errWriter.AutoFlush = true;
                Console.SetError(errWriter);
            }
            catch { }

            try
            {
                EnvSnapshot snap = InstallerCore.CollectPreflight(opts.AsarPath, opts.PluginsRoot, opts.DataDir, opts.NodeExe);
                Action<string> log = delegate(string line)
                {
                    Console.WriteLine(line);
                };

                if (opts.Command == "status")
                {
                    JavaScriptSerializer ser = new JavaScriptSerializer();
                    Console.WriteLine(ser.Serialize(snap));
                    return 0;
                }
                if (opts.Command == "install")
                {
                    InstallerCore.ExecuteInstall(snap, opts.NodeExe, opts.AllowClose, null, log);
                    return 0;
                }
                if (opts.Command == "uninstall")
                {
                    InstallerCore.ExecuteUninstall(snap, opts.NodeExe, opts.AllowClose, null, log);
                    return 0;
                }

                Console.Error.WriteLine("Unknown --headless command: " + opts.Command);
                return 2;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("[ERROR] " + ex.Message);
                return 1;
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            HeadlessOptions headless = ParseHeadlessArgs(args);
            if (headless != null)
            {
                return RunHeadless(headless);
            }

            NativeMethods.EnableDpiAwareness();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new InstallerForm());
            return 0;
        }
    }
}
