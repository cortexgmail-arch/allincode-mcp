using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AllInCodeTray
{
    internal static class NativeMethods
    {
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        public const int JobObjectExtendedLimitInformation = 9;

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(
            IntPtr hJob,
            int infoType,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyIcon(IntPtr hIcon);
    }

    internal sealed class KillOnCloseJob : IDisposable
    {
        private IntPtr _handle;

        public KillOnCloseJob()
        {
            _handle = NativeMethods.CreateJobObject(IntPtr.Zero, null);
            if (_handle == IntPtr.Zero)
            {
                throw new InvalidOperationException("CreateJobObject failed: " + Marshal.GetLastWin32Error());
            }

            NativeMethods.JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new NativeMethods.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = NativeMethods.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            int length = Marshal.SizeOf(typeof(NativeMethods.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                if (!NativeMethods.SetInformationJobObject(
                        _handle,
                        NativeMethods.JobObjectExtendedLimitInformation,
                        ptr,
                        (uint)length))
                {
                    throw new InvalidOperationException("SetInformationJobObject failed: " + Marshal.GetLastWin32Error());
                }
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
        }

        public void Attach(Process proc)
        {
            if (_handle == IntPtr.Zero || proc == null)
            {
                return;
            }
            NativeMethods.AssignProcessToJobObject(_handle, proc.Handle);
        }

        public void Dispose()
        {
            if (_handle != IntPtr.Zero)
            {
                NativeMethods.CloseHandle(_handle);
                _handle = IntPtr.Zero;
            }
        }
    }

    internal sealed class TrayConfig
    {
        public string RepoRoot;
        public string WorkspaceRoot;
        public string LogsDir;
        public string GatewayUrl;
        public string AdminUrl;
        public string McpClientToken;
        public string NodeBridgeToken;
        public string LocalProxyAuthToken;
        public int SerenaPort = 8791;
        public bool EnableSerena = true;
        public bool EnableBridge = true;

        public static TrayConfig Load(string repoRoot)
        {
            TrayConfig cfg = new TrayConfig();
            cfg.RepoRoot = repoRoot;
            cfg.WorkspaceRoot = GetEnvOrDefault("WORKSPACE_ROOT", repoRoot);
            cfg.LogsDir = Path.Combine(repoRoot, "logs");
            cfg.GatewayUrl = GetEnvOrDefault("GATEWAY_URL", "");
            cfg.AdminUrl = GetEnvOrDefault("ADMIN_URL", "");
            cfg.McpClientToken = GetEnvOrDefault("MCP_CLIENT_TOKEN", "");
            cfg.NodeBridgeToken = GetEnvOrDefault("NODE_BRIDGE_TOKEN", "");
            cfg.LocalProxyAuthToken = GetEnvOrDefault("LOCAL_PROXY_AUTH_TOKEN", "");

            string cfgPath = Path.Combine(repoRoot, "configs", "tray.local.json");
            if (File.Exists(cfgPath))
            {
                try
                {
                    string json = File.ReadAllText(cfgPath, Encoding.UTF8);
                    JavaScriptSerializer ser = new JavaScriptSerializer();
                    Dictionary<string, object> dict = ser.Deserialize<Dictionary<string, object>>(json);
                    if (dict != null)
                    {
                        cfg.WorkspaceRoot = GetStr(dict, "workspace_root", cfg.WorkspaceRoot);
                        cfg.GatewayUrl = GetStr(dict, "gateway_url", cfg.GatewayUrl);
                        cfg.AdminUrl = GetStr(dict, "admin_url", cfg.AdminUrl);
                        cfg.McpClientToken = GetStr(dict, "mcp_client_token", cfg.McpClientToken);
                        cfg.NodeBridgeToken = GetStr(dict, "node_bridge_token", cfg.NodeBridgeToken);
                        cfg.LocalProxyAuthToken = GetStr(dict, "local_proxy_auth_token", cfg.LocalProxyAuthToken);
                        cfg.SerenaPort = GetInt(dict, "serena_port", cfg.SerenaPort);
                        cfg.EnableSerena = GetBool(dict, "enable_serena", cfg.EnableSerena);
                        cfg.EnableBridge = GetBool(dict, "enable_bridge", cfg.EnableBridge);
                    }
                }
                catch
                {
                    // Fall back gracefully to environment defaults on malformed JSON
                }
            }
            return cfg;
        }

        private static string GetEnvOrDefault(string name, string fallback)
        {
            string val = Environment.GetEnvironmentVariable(name);
            return string.IsNullOrWhiteSpace(val) ? fallback : val.Trim();
        }

        private static string GetStr(Dictionary<string, object> d, string k, string fallback)
        {
            object v;
            if (d.TryGetValue(k, out v) && v != null)
            {
                string s = Convert.ToString(v).Trim();
                if (s.Length > 0) return s;
            }
            return fallback;
        }

        private static int GetInt(Dictionary<string, object> d, string k, int fallback)
        {
            object v;
            if (d.TryGetValue(k, out v) && v != null)
            {
                int n;
                if (int.TryParse(Convert.ToString(v), out n) && n > 0) return n;
            }
            return fallback;
        }

        private static bool GetBool(Dictionary<string, object> d, string k, bool fallback)
        {
            object v;
            if (d.TryGetValue(k, out v) && v != null)
            {
                bool b;
                if (bool.TryParse(Convert.ToString(v), out b)) return b;
            }
            return fallback;
        }
    }

    internal sealed class ManagedService
    {
        public string Name;
        public Process Process;
        public StreamWriter LogWriter;
        public bool Configured;
        public string Note;

        // Launch spec preserved so a single crashed service can restart independently
        public string FileName;
        public string Arguments;
        public Dictionary<string, string> ExtraEnv;
        public string WorkingDirectory;

        // Bounded auto-restart state (managed strictly on the UI timer thread)
        public readonly List<DateTime> CrashTimestampsUtc = new List<DateTime>();
        public DateTime? NextRestartAtUtc;
        public bool RestartHalted;
        public bool ExitHandled;

        public bool IsRunning
        {
            get
            {
                try
                {
                    return Process != null && !Process.HasExited;
                }
                catch
                {
                    return false;
                }
            }
        }
    }

    internal struct RestartDecision
    {
        public bool ShouldRestart;
        public bool HitCrashLimit;
        public int DelaySeconds;
        public int CrashCountInWindow;
    }

    internal static class RestartPolicy
    {
        public const int MaxCrashesInWindow = 5;
        public static readonly TimeSpan CrashWindow = TimeSpan.FromMinutes(10);
        public static readonly int[] BackoffSeconds = new int[] { 2, 5, 15, 30 };

        public static RestartDecision RecordCrash(List<DateTime> crashTimestampsUtc, DateTime nowUtc)
        {
            DateTime cutoff = nowUtc.Subtract(CrashWindow);
            for (int i = crashTimestampsUtc.Count - 1; i >= 0; i--)
            {
                if (crashTimestampsUtc[i] < cutoff)
                {
                    crashTimestampsUtc.RemoveAt(i);
                }
            }

            crashTimestampsUtc.Add(nowUtc);
            int count = crashTimestampsUtc.Count;

            RestartDecision decision = new RestartDecision();
            decision.CrashCountInWindow = count;
            if (count >= MaxCrashesInWindow)
            {
                decision.ShouldRestart = false;
                decision.HitCrashLimit = true;
                decision.DelaySeconds = 0;
                return decision;
            }

            int idx = count - 1;
            if (idx < 0) idx = 0;
            if (idx >= BackoffSeconds.Length) idx = BackoffSeconds.Length - 1;
            decision.ShouldRestart = true;
            decision.HitCrashLimit = false;
            decision.DelaySeconds = BackoffSeconds[idx];
            return decision;
        }
    }

    internal sealed class TrayAppContext : ApplicationContext
    {
        private const string RunRegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunValueName = "AllInCodeMCPTray";

        private TrayConfig _cfg;
        private KillOnCloseJob _job;
        private readonly List<ManagedService> _services = new List<ManagedService>();
        private readonly NotifyIcon _notifyIcon;
        private readonly ToolStripMenuItem _statusItem;
        private readonly ToolStripMenuItem _startupItem;
        private readonly System.Windows.Forms.Timer _statusTimer;
        private Icon _iconGreen;
        private Icon _iconAmber;
        private Icon _iconRed;
        private bool _exiting;
        private bool _stopping;

        public TrayAppContext(TrayConfig cfg)
        {
            _cfg = cfg;
            Directory.CreateDirectory(_cfg.LogsDir);

            _iconGreen = CreateStatusIcon(Color.FromArgb(16, 185, 129));
            _iconAmber = CreateStatusIcon(Color.FromArgb(245, 158, 11));
            _iconRed = CreateStatusIcon(Color.FromArgb(239, 68, 68));

            ContextMenuStrip menu = new ContextMenuStrip();
            _statusItem = new ToolStripMenuItem("Starting AllInCode services...");
            _statusItem.Enabled = false;

            ToolStripMenuItem openAdminItem = new ToolStripMenuItem("Open Admin UI");
            openAdminItem.Click += OnOpenAdmin;

            ToolStripMenuItem restartItem = new ToolStripMenuItem("Restart All Services");
            restartItem.Click += OnRestartAll;

            ToolStripMenuItem openLogsItem = new ToolStripMenuItem("Open Logs Folder");
            openLogsItem.Click += OnOpenLogs;

            _startupItem = new ToolStripMenuItem("Start with Windows");
            _startupItem.CheckOnClick = false;
            _startupItem.Checked = IsStartupEnabled();
            _startupItem.Click += OnToggleStartup;

            ToolStripMenuItem exitItem = new ToolStripMenuItem("Exit");
            exitItem.Click += OnExit;

            menu.Items.Add(_statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(openAdminItem);
            menu.Items.Add(restartItem);
            menu.Items.Add(openLogsItem);
            menu.Items.Add(_startupItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            _notifyIcon = new NotifyIcon();
            _notifyIcon.Icon = _iconAmber;
            _notifyIcon.Text = "AllInCode MCP — Starting...";
            _notifyIcon.ContextMenuStrip = menu;
            _notifyIcon.Visible = true;
            _notifyIcon.DoubleClick += OnOpenAdmin;

            StartAllServices();

            _statusTimer = new System.Windows.Forms.Timer();
            _statusTimer.Interval = 1000;
            _statusTimer.Tick += delegate
            {
                CheckAndRestartServices();
                UpdateStatusUi();
            };
            _statusTimer.Start();
            UpdateStatusUi();
        }

        private static Icon CreateStatusIcon(Color dotColor)
        {
            Bitmap bmp = new Bitmap(32, 32);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);

                using (SolidBrush bg = new SolidBrush(Color.FromArgb(15, 23, 42)))
                {
                    g.FillEllipse(bg, 1, 1, 30, 30);
                }
                using (Pen border = new Pen(Color.FromArgb(59, 130, 246), 2f))
                {
                    g.DrawEllipse(border, 2, 2, 28, 28);
                }
                using (Font font = new Font("Segoe UI", 10f, FontStyle.Bold))
                using (SolidBrush fg = new SolidBrush(Color.White))
                {
                    StringFormat sf = new StringFormat();
                    sf.Alignment = StringAlignment.Center;
                    sf.LineAlignment = StringAlignment.Center;
                    g.DrawString("AI", font, fg, new RectangleF(0, 0, 32, 32), sf);
                }
                using (SolidBrush dot = new SolidBrush(dotColor))
                {
                    g.FillEllipse(dot, 20, 20, 10, 10);
                }
                using (Pen dotBorder = new Pen(Color.FromArgb(15, 23, 42), 1.5f))
                {
                    g.DrawEllipse(dotBorder, 20, 20, 10, 10);
                }
            }
            IntPtr hIcon = bmp.GetHicon();
            try
            {
                return (Icon)Icon.FromHandle(hIcon).Clone();
            }
            finally
            {
                NativeMethods.DestroyIcon(hIcon);
                bmp.Dispose();
            }
        }

        private static string FindOnPath(string exeName)
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] parts = pathEnv.Split(Path.PathSeparator);
            foreach (string raw in parts)
            {
                string dir = raw.Trim();
                if (dir.Length == 0) continue;
                try
                {
                    string candidate = Path.Combine(dir, exeName);
                    if (File.Exists(candidate)) return candidate;
                }
                catch
                {
                }
            }
            return null;
        }

        private static string ResolveSerenaExe()
        {
            string onPath = FindOnPath("serena.exe");
            if (onPath != null) return onPath;
            string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            string localBin = Path.Combine(userProfile, ".local", "bin", "serena.exe");
            if (File.Exists(localBin)) return localBin;
            return null;
        }

        private static string DetectWindowsSystemProxy()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Internet Settings", false))
                {
                    if (key == null) return null;
                    object enableObj = key.GetValue("ProxyEnable");
                    int enabled = enableObj != null ? Convert.ToInt32(enableObj) : 0;
                    if (enabled == 0) return null;
                    string server = Convert.ToString(key.GetValue("ProxyServer") ?? "").Trim();
                    if (string.IsNullOrWhiteSpace(server)) return null;
                    if (server.Contains("="))
                    {
                        string httpsProxy = null;
                        string httpProxy = null;
                        foreach (string part in server.Split(';'))
                        {
                            string p = part.Trim();
                            if (p.StartsWith("https=", StringComparison.OrdinalIgnoreCase))
                                httpsProxy = p.Substring(6).Trim();
                            else if (p.StartsWith("http=", StringComparison.OrdinalIgnoreCase))
                                httpProxy = p.Substring(5).Trim();
                        }
                        server = !string.IsNullOrWhiteSpace(httpsProxy) ? httpsProxy : httpProxy;
                    }
                    if (string.IsNullOrWhiteSpace(server)) return null;
                    if (!server.Contains("://"))
                    {
                        server = "http://" + server;
                    }
                    return server;
                }
            }
            catch
            {
                return null;
            }
        }

        private static bool IsProxyReachable(string proxyUrl)
        {
            if (string.IsNullOrWhiteSpace(proxyUrl)) return false;
            string normalized = proxyUrl.Trim();
            if (!normalized.Contains("://")) normalized = "http://" + normalized;
            try
            {
                Uri uri = new Uri(normalized);
                string host = uri.Host.Trim('[', ']').ToLowerInvariant();
                if (host != "127.0.0.1" && host != "localhost" && host != "::1")
                {
                    return true;
                }
                if (uri.Port <= 0) return false;
                using (TcpClient client = new TcpClient())
                {
                    IAsyncResult ar = client.BeginConnect(host, uri.Port, null, null);
                    if (ar.AsyncWaitHandle.WaitOne(400, false))
                    {
                        client.EndConnect(ar);
                        return true;
                    }
                    return false;
                }
            }
            catch
            {
                return false;
            }
        }

        private static string GetInheritedProxyEnv()
        {
            string[] keys = new string[] { "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy" };
            foreach (string k in keys)
            {
                string val = Environment.GetEnvironmentVariable(k);
                if (!string.IsNullOrWhiteSpace(val)) return val.Trim();
            }
            return null;
        }

        private static string ResolveNodeExe()
        {
            string onPath = FindOnPath("node.exe");
            if (onPath != null) return onPath;
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string std = Path.Combine(pf, "nodejs", "node.exe");
            return File.Exists(std) ? std : "node.exe";
        }

        private void LogEvent(string message)
        {
            try
            {
                string path = Path.Combine(_cfg.LogsDir, "tray.log");
                File.AppendAllText(path, string.Format("[{0:s}] {1}{2}", DateTime.Now, message, Environment.NewLine), Encoding.UTF8);
            }
            catch
            {
            }
        }

        private void SpawnServiceInto(ManagedService svc)
        {
            svc.ExitHandled = false;
            svc.NextRestartAtUtc = null;
            svc.Note = null;

            try
            {
                string logPath = Path.Combine(_cfg.LogsDir, svc.Name.ToLowerInvariant().Replace(' ', '-') + ".log");
                StreamWriter writer = new StreamWriter(logPath, true, new UTF8Encoding(false));
                writer.AutoFlush = true;
                writer.WriteLine(string.Format("=== [{0:s}] Starting {1}: {2} {3} ===", DateTime.Now, svc.Name, svc.FileName, svc.Arguments));
                svc.LogWriter = writer;

                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = svc.FileName;
                psi.Arguments = svc.Arguments;
                string effectiveWorkDir = string.IsNullOrWhiteSpace(svc.WorkingDirectory) ? _cfg.RepoRoot : svc.WorkingDirectory;
                psi.WorkingDirectory = Directory.Exists(effectiveWorkDir) ? effectiveWorkDir : _cfg.RepoRoot;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;

                // Forward slashes prevent mcp-proxy raw JSON env-expansion escape errors on Windows
                psi.EnvironmentVariables["WORKSPACE_ROOT"] = _cfg.WorkspaceRoot.Replace('\\', '/');
                if (!string.IsNullOrEmpty(_cfg.LocalProxyAuthToken))
                {
                    psi.EnvironmentVariables["LOCAL_PROXY_AUTH_TOKEN"] = _cfg.LocalProxyAuthToken;
                }
                if (svc.ExtraEnv != null)
                {
                    foreach (KeyValuePair<string, string> kv in svc.ExtraEnv)
                    {
                        if (kv.Value != null)
                        {
                            psi.EnvironmentVariables[kv.Key] = kv.Value;
                        }
                        else if (psi.EnvironmentVariables.ContainsKey(kv.Key))
                        {
                            psi.EnvironmentVariables.Remove(kv.Key);
                        }
                    }
                }

                Process proc = new Process();
                proc.StartInfo = psi;
                proc.EnableRaisingEvents = true;
                object logLock = new object();
                proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (e.Data != null)
                    {
                        lock (logLock)
                        {
                            try { writer.WriteLine(e.Data); } catch { }
                        }
                    }
                };
                proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (e.Data != null)
                    {
                        lock (logLock)
                        {
                            try { writer.WriteLine("[ERR] " + e.Data); } catch { }
                        }
                    }
                };

                if (!proc.Start())
                {
                    proc.Dispose();
                    svc.Note = "start returned false";
                    return;
                }
                _job.Attach(proc);
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                svc.Process = proc;
                LogEvent(string.Format("Started {0} (PID={1}) inside KillOnClose Job Object.", svc.Name, proc.Id));
            }
            catch (Exception ex)
            {
                svc.Note = ex.Message;
                LogEvent(string.Format("Failed to start {0}: {1}", svc.Name, ex.Message));
            }
        }

        private ManagedService LaunchHiddenService(
            string name,
            string fileName,
            string arguments,
            Dictionary<string, string> extraEnv,
            string workingDirectory = null)
        {
            ManagedService svc = new ManagedService();
            svc.Name = name;
            svc.Configured = true;
            svc.FileName = fileName;
            svc.Arguments = arguments;
            svc.ExtraEnv = extraEnv != null ? new Dictionary<string, string>(extraEnv) : null;
            svc.WorkingDirectory = workingDirectory;
            SpawnServiceInto(svc);
            return svc;
        }

        private void DisposeServiceResources(ManagedService svc)
        {
            try
            {
                if (svc.Process != null)
                {
                    svc.Process.Dispose();
                    svc.Process = null;
                }
            }
            catch { }
            try
            {
                if (svc.LogWriter != null)
                {
                    svc.LogWriter.Dispose();
                    svc.LogWriter = null;
                }
            }
            catch { }
        }

        private void CheckAndRestartServices()
        {
            if (_exiting || _stopping || _job == null) return;
            DateTime nowUtc = DateTime.UtcNow;

            foreach (ManagedService svc in _services)
            {
                if (!svc.Configured || string.IsNullOrWhiteSpace(svc.FileName) || svc.RestartHalted)
                {
                    continue;
                }
                if (svc.IsRunning)
                {
                    continue;
                }

                if (!svc.ExitHandled)
                {
                    svc.ExitHandled = true;
                    string exitDetail = "unknown";
                    try
                    {
                        if (svc.Process != null && svc.Process.HasExited)
                        {
                            exitDetail = Convert.ToString(svc.Process.ExitCode);
                        }
                    }
                    catch { }

                    DisposeServiceResources(svc);
                    RestartDecision decision = RestartPolicy.RecordCrash(svc.CrashTimestampsUtc, nowUtc);
                    if (decision.HitCrashLimit)
                    {
                        svc.RestartHalted = true;
                        svc.NextRestartAtUtc = null;
                        string warnMsg = string.Format(
                            "{0} crashed {1} times within 10 minutes; auto-restart paused. Click 'Restart All Services' to retry.",
                            svc.Name,
                            decision.CrashCountInWindow);
                        LogEvent(string.Format("{0} exited unexpectedly (code={1}). {2}", svc.Name, exitDetail, warnMsg));
                        _notifyIcon.ShowBalloonTip(4000, "AllInCode MCP — Crash Limit Reached", warnMsg, ToolTipIcon.Warning);
                    }
                    else
                    {
                        svc.NextRestartAtUtc = nowUtc.AddSeconds(decision.DelaySeconds);
                        LogEvent(string.Format(
                            "{0} exited unexpectedly (code={1}, crash {2}/{3} in 10m). Scheduling restart in {4}s.",
                            svc.Name,
                            exitDetail,
                            decision.CrashCountInWindow,
                            RestartPolicy.MaxCrashesInWindow,
                            decision.DelaySeconds));
                    }
                    continue;
                }

                if (svc.NextRestartAtUtc.HasValue && nowUtc >= svc.NextRestartAtUtc.Value)
                {
                    LogEvent(string.Format("Auto-restarting {0}...", svc.Name));
                    SpawnServiceInto(svc);
                }
            }
        }

        private void StartAllServices()
        {
            StopAllServices();
            _stopping = false;
            _job = new KillOnCloseJob();

            // 1. mcp-proxy (hosts node-core + cbm)
            string proxyExe = Path.Combine(_cfg.RepoRoot, "tools", "bin", "mcp-proxy.exe");
            string proxyCfg = Path.Combine(_cfg.RepoRoot, "configs", "mcp-proxy.local.json");
            if (File.Exists(proxyExe) && File.Exists(proxyCfg))
            {
                _services.Add(LaunchHiddenService(
                    "Node+CBM",
                    proxyExe,
                    string.Format("-config \"{0}\" -log-level info", proxyCfg),
                    null));
            }
            else
            {
                ManagedService missing = new ManagedService();
                missing.Name = "Node+CBM";
                missing.Configured = false;
                missing.Note = "mcp-proxy.exe or config missing";
                _services.Add(missing);
            }

            // 2. Serena LSP (hidden streamable-http server, zero browser popup)
            if (_cfg.EnableSerena)
            {
                string serenaExe = ResolveSerenaExe();
                if (serenaExe != null)
                {
                    string serenaArgs = string.Format(
                        "start-mcp-server --transport streamable-http --host 127.0.0.1 --port {0} --agent-interface tools --project-from-cwd --enable-web-dashboard False --open-web-dashboard False",
                        _cfg.SerenaPort);
                    _services.Add(LaunchHiddenService("Serena", serenaExe, serenaArgs, null, _cfg.WorkspaceRoot));
                }
                else
                {
                    ManagedService skipped = new ManagedService();
                    skipped.Name = "Serena";
                    skipped.Configured = false;
                    skipped.Note = "not installed";
                    _services.Add(skipped);
                }
            }

            // 3. HTTPS-443 Outbound Poll Bridge (only when GATEWAY_URL + bridge/client token are configured)
            string bridgeScript = Path.Combine(_cfg.RepoRoot, "scripts", "poll-bridge.mjs");
            string effectiveBridgeToken = !string.IsNullOrWhiteSpace(_cfg.NodeBridgeToken)
                ? _cfg.NodeBridgeToken
                : _cfg.McpClientToken;
            if (_cfg.EnableBridge &&
                File.Exists(bridgeScript) &&
                !string.IsNullOrWhiteSpace(_cfg.GatewayUrl) &&
                !string.IsNullOrWhiteSpace(effectiveBridgeToken))
            {
                Dictionary<string, string> env = new Dictionary<string, string>();
                env["GATEWAY_URL"] = _cfg.GatewayUrl;
                if (!string.IsNullOrWhiteSpace(_cfg.NodeBridgeToken))
                {
                    env["NODE_BRIDGE_TOKEN"] = _cfg.NodeBridgeToken;
                }
                if (!string.IsNullOrWhiteSpace(_cfg.McpClientToken))
                {
                    env["MCP_CLIENT_TOKEN"] = _cfg.McpClientToken;
                }
                env["LOCAL_SERENA_URL"] = string.Format("http://127.0.0.1:{0}/mcp", _cfg.SerenaPort);
                env["NO_PROXY"] = "127.0.0.1,localhost,::1";
                string[] proxyKeys = new string[] { "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NODE_USE_ENV_PROXY" };
                string inheritedProxy = GetInheritedProxyEnv();
                if (!string.IsNullOrWhiteSpace(inheritedProxy))
                {
                    if (IsProxyReachable(inheritedProxy))
                    {
                        env["NODE_USE_ENV_PROXY"] = "1";
                        LogEvent("Using active inherited proxy for Bridge: " + inheritedProxy);
                    }
                    else
                    {
                        foreach (string pk in proxyKeys) env[pk] = null;
                        LogEvent("Ignoring dead local proxy (" + inheritedProxy + " is not listening); connecting Bridge directly.");
                    }
                }
                else
                {
                    string sysProxy = DetectWindowsSystemProxy();
                    if (!string.IsNullOrWhiteSpace(sysProxy))
                    {
                        if (IsProxyReachable(sysProxy))
                        {
                            env["NODE_USE_ENV_PROXY"] = "1";
                            env["HTTPS_PROXY"] = sysProxy;
                            env["HTTP_PROXY"] = sysProxy;
                            LogEvent("Detected active Windows System Proxy for Bridge: " + sysProxy);
                        }
                        else
                        {
                            foreach (string pk in proxyKeys) env[pk] = null;
                            LogEvent("Ignoring unreachable Windows System Proxy (" + sysProxy + "); connecting Bridge directly.");
                        }
                    }
                    else
                    {
                        env["NODE_USE_ENV_PROXY"] = null;
                    }
                }
                _services.Add(LaunchHiddenService(
                    "Bridge",
                    ResolveNodeExe(),
                    string.Format("\"{0}\"", bridgeScript),
                    env));
            }
            else
            {
                ManagedService off = new ManagedService();
                off.Name = "Bridge";
                off.Configured = false;
                off.Note = "unconfigured";
                _services.Add(off);
            }
        }

        private void StopAllServices()
        {
            _stopping = true;
            // Disposing the KillOnClose Job Object atomically terminates 100% of child process trees
            if (_job != null)
            {
                _job.Dispose();
                _job = null;
            }
            foreach (ManagedService svc in _services)
            {
                try
                {
                    if (svc.Process != null && !svc.Process.HasExited)
                    {
                        svc.Process.WaitForExit(1500);
                    }
                }
                catch { }
                DisposeServiceResources(svc);
            }
            _services.Clear();
            LogEvent("All managed services stopped cleanly via Job Object.");
        }

        private void UpdateStatusUi()
        {
            if (_exiting) return;
            int configuredCount = 0;
            int runningCount = 0;
            List<string> parts = new List<string>();
            foreach (ManagedService svc in _services)
            {
                if (svc.Configured)
                {
                    configuredCount++;
                    if (svc.IsRunning)
                    {
                        runningCount++;
                        parts.Add(svc.Name + ": ON");
                    }
                    else if (svc.RestartHalted)
                    {
                        parts.Add(svc.Name + ": HALTED");
                    }
                    else if (svc.NextRestartAtUtc.HasValue)
                    {
                        parts.Add(svc.Name + ": RETRY");
                    }
                    else
                    {
                        parts.Add(svc.Name + ": DOWN");
                    }
                }
                else
                {
                    parts.Add(svc.Name + ": OFF");
                }
            }

            string prefix = runningCount == 0
                ? "Stopped"
                : (runningCount == configuredCount ? "Running" : "Degraded");
            string summary = prefix + " — " + string.Join(" | ", parts.ToArray());
            _statusItem.Text = summary;

            string tooltip = "AllInCode MCP: " + summary;
            if (tooltip.Length > 63) tooltip = tooltip.Substring(0, 60) + "...";
            _notifyIcon.Text = tooltip;

            _notifyIcon.Icon = runningCount == 0
                ? _iconRed
                : (runningCount == configuredCount ? _iconGreen : _iconAmber);
        }

        private bool IsStartupEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegistryPath, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(RunValueName);
                    return val != null && Convert.ToString(val).Length > 0;
                }
            }
            catch
            {
                return false;
            }
        }

        private void OnToggleStartup(object sender, EventArgs e)
        {
            bool next = !_startupItem.Checked;
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegistryPath, true))
                {
                    if (key == null)
                    {
                        throw new InvalidOperationException("Could not open HKCU Run registry key.");
                    }
                    if (next)
                    {
                        key.SetValue(RunValueName, "\"" + Application.ExecutablePath + "\"");
                    }
                    else
                    {
                        key.DeleteValue(RunValueName, false);
                    }
                }
                _startupItem.Checked = next;
                _notifyIcon.ShowBalloonTip(2500, "AllInCode MCP",
                    next ? "Start with Windows enabled." : "Start with Windows disabled.",
                    ToolTipIcon.Info);
            }
            catch (Exception ex)
            {
                _notifyIcon.ShowBalloonTip(3000, "AllInCode MCP",
                    "Failed to update startup setting: " + ex.Message,
                    ToolTipIcon.Warning);
            }
        }

        private void OnOpenAdmin(object sender, EventArgs e)
        {
            _cfg = TrayConfig.Load(_cfg.RepoRoot);
            string url = !string.IsNullOrWhiteSpace(_cfg.AdminUrl)
                ? _cfg.AdminUrl
                : _cfg.GatewayUrl;
            if (string.IsNullOrWhiteSpace(url))
            {
                _notifyIcon.ShowBalloonTip(3500, "AllInCode MCP",
                    "Set admin_url in configs\\tray.local.json (or ADMIN_URL env var) to open the Admin UI.",
                    ToolTipIcon.Info);
                return;
            }
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                LogEvent("Failed to open Admin UI URL: " + ex.Message);
            }
        }

        private void OnRestartAll(object sender, EventArgs e)
        {
            _cfg = TrayConfig.Load(_cfg.RepoRoot);
            StartAllServices();
            UpdateStatusUi();
            _notifyIcon.ShowBalloonTip(2500, "AllInCode MCP", "Reloaded config and restarted all local services.", ToolTipIcon.Info);
        }

        private void OnOpenLogs(object sender, EventArgs e)
        {
            try
            {
                Directory.CreateDirectory(_cfg.LogsDir);
                Process.Start(new ProcessStartInfo("explorer.exe", "\"" + _cfg.LogsDir + "\"") { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                LogEvent("Failed to open logs folder: " + ex.Message);
            }
        }

        private void OnExit(object sender, EventArgs e)
        {
            if (_exiting) return;
            _exiting = true;
            _statusTimer.Stop();
            _statusTimer.Dispose();
            StopAllServices();
            _notifyIcon.Visible = false;
            _notifyIcon.Dispose();
            _iconGreen.Dispose();
            _iconAmber.Dispose();
            _iconRed.Dispose();
            ExitThread();
        }
    }

    internal static class Program
    {
        private static string DetectRepoRoot()
        {
            string exeDir = Path.GetDirectoryName(Application.ExecutablePath) ?? Environment.CurrentDirectory;
            DirectoryInfo dir = new DirectoryInfo(exeDir);
            // When run from <repo>\tools\bin\AllInCodeTray.exe
            if (dir.Name.Equals("bin", StringComparison.OrdinalIgnoreCase) &&
                dir.Parent != null &&
                dir.Parent.Name.Equals("tools", StringComparison.OrdinalIgnoreCase) &&
                dir.Parent.Parent != null)
            {
                return dir.Parent.Parent.FullName;
            }
            return exeDir;
        }

        [STAThread]
        private static int Main(string[] args)
        {
            string repoRoot = DetectRepoRoot();
            if (args != null && args.Length > 0 && args[0] == "--self-test")
            {
                using (KillOnCloseJob job = new KillOnCloseJob())
                {
                    TrayConfig cfg = TrayConfig.Load(repoRoot);
                    if (string.IsNullOrWhiteSpace(cfg.RepoRoot)) return 1;
                    // Verify Job Object creation + process attach/terminate behavior on a tiny hidden process
                    Process p = new Process();
                    p.StartInfo.FileName = "cmd.exe";
                    p.StartInfo.Arguments = "/c echo ok";
                    p.StartInfo.UseShellExecute = false;
                    p.StartInfo.CreateNoWindow = true;
                    p.StartInfo.WindowStyle = ProcessWindowStyle.Hidden;
                    if (!p.Start()) return 2;
                    job.Attach(p);
                    p.WaitForExit(3000);
                    p.Dispose();
                }
                // Verify bounded auto-restart backoff (2s, 5s, 15s, 30s) and 5-crash/10m halt + reset
                List<DateTime> history = new List<DateTime>();
                DateTime t0 = new DateTime(2026, 12, 29, 0, 0, 0, DateTimeKind.Utc);
                int[] expectedDelays = new int[] { 2, 5, 15, 30 };
                for (int i = 0; i < expectedDelays.Length; i++)
                {
                    RestartDecision d = RestartPolicy.RecordCrash(history, t0.AddSeconds(i * 10));
                    if (!d.ShouldRestart || d.HitCrashLimit || d.DelaySeconds != expectedDelays[i]) return 3;
                }
                RestartDecision halt = RestartPolicy.RecordCrash(history, t0.AddSeconds(60));
                if (halt.ShouldRestart || !halt.HitCrashLimit || halt.CrashCountInWindow != 5) return 4;
                RestartDecision reset = RestartPolicy.RecordCrash(history, t0.AddMinutes(12));
                if (!reset.ShouldRestart || reset.HitCrashLimit || reset.DelaySeconds != 2 || reset.CrashCountInWindow != 1) return 5;
                return 0;
            }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, @"Local\AllInCodeMcpTraySupervisor", out createdNew))
            {
                if (!createdNew)
                {
                    MessageBox.Show(
                        "AllInCode MCP Tray Supervisor is already running in the system tray.",
                        "AllInCode MCP",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information);
                    return 0;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                TrayConfig cfg = TrayConfig.Load(repoRoot);
                Application.Run(new TrayAppContext(cfg));
            }
            return 0;
        }
    }
}
