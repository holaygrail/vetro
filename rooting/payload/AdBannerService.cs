// AdBannerService: minimal replacement for Samsung's adagent-service (placement 2400, Home top banner).
// Speaks the PISA IPC protocol Home uses (WebSocket on 127.0.0.1:19201, JSON bundles), recorded 2026-11-21:
//   Home -> us: register/v2, bundle fn_RequestAd {ad_placementId, ad_lastSequenceId}, other bundles (events)
//   us -> Home: register reply, {"stat":"success","uniqueKey":N}, bundle fn_LoadAd / fn_ExpireAd
// Clock schedule (TV clock): every campaign shows ONE picture. Home's banner layer rotates the ads of the campaign on
// screen every 5 s (TopImmersiveBannerLayerView moveSlotTimer: it ignores the rotation interval and the "moving images"
// setting) while the focus is on the Home tab, so a 2nd ad would be shown in turn with the first. Home downloads a
// campaign's pictures only when it shows it, so the next minute is fetched through a short-lived bridge campaign:
//   :30    LoadAd(bridge) = this minute + next minute (Home queues it as [1])
//   :59.4  ExpireAd(current) -> Home shows the bridge (its 1st picture is the minute already on screen) and downloads the
//          next minute's picture (~10 ms locally); LoadAd(next minute, one picture) is queued at once
//   :00    ExpireAd(bridge) -> Home shows the next minute from its cache (no empty queue, no default banner)
// A rotation tick can only fall into the bridge's ~0.6 s, and then shows the next minute that much early.
// Pictures, two modes (Vetro: service/home-banner.js starts it; run as root):
//   dotnet AdBannerService.dll local <lat> <lon>  draw them on the TV: white text on black (time, date, weather from
//       Open-Meteo for lat/lon) with the letters in AdBannerService.glyphs (rooting/banner/make-glyphs.py), served as
//       PNG on http://127.0.0.1:19202/b/<minute>.png (Home only loads http(s) URLs; 127.0.0.1 works, tested 2026-11-22)
//   dotnet AdBannerService.dll <server URL>       a picture server the user runs: GET <server>/ensure?minute=<epoch>&clock=1
//       returns the image URL
//   dotnet AdBannerService.dll render <epoch> <out.png> [open-meteo.json]   draw one picture and exit (preview/test)
// Log: /tmp/vetro-adservice.log.
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace AdBannerService
{
    class Client
    {
        public TcpClient Tcp; public NetworkStream Stream; public string Caller = "?";
        public readonly object SendLock = new object();
        public bool Alive = true;
    }

    class Program
    {
        const string Placement = "2400";
        static string Host = "";
        static LocalPictures Local;      // set in local mode
        static readonly HttpClient Http = new HttpClient { Timeout = TimeSpan.FromSeconds(15) };
        static readonly List<Client> Clients = new List<Client>();
        static readonly object State = new object();
        static int NextSeq = 0;
        static int CurrentSeq = -1;      // shown in Home ([0])
        static long CurrentMinute = 0;
        static int QueuedSeq = -1;       // sent as next ([1])
        static long QueuedMinute = 0;
        static bool CurrentBridge, QueuedBridge;   // a bridge campaign: its minute + the next one (see the header)
        static long BridgeShownMs;                 // when the bridge went on screen
        const long BridgeAtMs = 59400;             // ms into the minute when the bridge is shown
        const long BridgeMinMs = 400;              // the bridge stays at least this long (the next picture downloads)
        static readonly Dictionary<int, string> Sent = new Dictionary<int, string>(); // seq -> LoadAd param json
        static StreamWriter LogW;

        static void Log(string s)
        {
            string line = DateTime.Now.ToString("HH:mm:ss.fff") + " " + s;
            lock (LogW) { LogW.WriteLine(line); LogW.Flush(); }
        }

        static long Now() => DateTimeOffset.Now.ToUnixTimeSeconds();
        static long MinuteOf(long t) => t - t % 60;
        static long TsMs() => (long)(DateTime.Now.TimeOfDay.TotalMilliseconds) % 1000000000;

        static int Main(string[] args)
        {
            if (args.Length >= 3 && args[0] == "render")
            {
                var lp = new LocalPictures(0, 0, Console.WriteLine);
                if (args.Length > 3) lp.SetWeather(Weather.Parse(File.ReadAllText(args[3])), DateTime.Now);
                var t = DateTimeOffset.FromUnixTimeSeconds(long.Parse(args[1])).ToLocalTime().DateTime;
                File.WriteAllBytes(args[2], Png.Gray(lp.Draw(t), LocalPictures.W, LocalPictures.H));
                return 0;
            }
            double lat = 0, lon = 0;
            var inv = System.Globalization.CultureInfo.InvariantCulture;
            bool local = args.Length == 3 && args[0] == "local"
                && double.TryParse(args[1], System.Globalization.NumberStyles.Float, inv, out lat)
                && double.TryParse(args[2], System.Globalization.NumberStyles.Float, inv, out lon)
                && Math.Abs(lat) <= 90 && Math.Abs(lon) <= 180;
            if (!local && (args.Length != 1 || !(args[0].StartsWith("http://") || args[0].StartsWith("https://"))))
            {
                Console.Error.WriteLine("usage: AdBannerService local <lat> <lon> | AdBannerService <server URL>");
                return 2;
            }
            LogW = new StreamWriter(new FileStream("/tmp/vetro-adservice.log", FileMode.Append, FileAccess.Write, FileShare.ReadWrite));
            if (local)
            {
                try { Local = new LocalPictures(lat, lon, Log); }
                catch (Exception e) { Log("local pictures failed: " + e.Message); return 1; }
                Log("start, pictures drawn on the TV");
            }
            else
            {
                Host = args[0].TrimEnd('/');
                Log("start, host " + Host);
            }
            var listener = new TcpListener(IPAddress.Loopback, 19201);
            try { listener.Start(); }
            catch (Exception e) { Log("listen failed: " + e.Message); return 1; }
            if (Local != null && !Local.Start()) return 1;
            SetMoniker();
            new Thread(Scheduler) { IsBackground = true }.Start();
            while (true)
            {
                var tcp = listener.AcceptTcpClient();
                var c = new Client { Tcp = tcp, Stream = tcp.GetStream() };
                new Thread(() => Serve(c)) { IsBackground = true }.Start();
            }
        }

        static void SetMoniker()
        {
            try
            {
                var p = System.Diagnostics.Process.Start("/usr/bin/vconftool", "set -t string db/adagent/ad-moniker \"\" -f");
                p.WaitForExit(5000);
            }
            catch (Exception e) { Log("moniker: " + e.Message); }
        }

        // ---------------- WebSocket ----------------
        static void Serve(Client c)
        {
            try
            {
                if (!Handshake(c)) { c.Tcp.Close(); return; }
                lock (Clients) Clients.Add(c);
                Log("client connected");
                while (c.Alive)
                {
                    string msg = ReadFrame(c);
                    if (msg == null) break;
                    Handle(c, msg);
                }
            }
            catch (Exception e) { Log("client error: " + e.Message); }
            c.Alive = false;
            lock (Clients) Clients.Remove(c);
            try { c.Tcp.Close(); } catch { }
            Log("client " + c.Caller + " closed");
        }

        static bool Handshake(Client c)
        {
            var sb = new StringBuilder();
            var buf = new byte[1];
            while (!sb.ToString().EndsWith("\r\n\r\n"))
            {
                if (c.Stream.Read(buf, 0, 1) <= 0) return false;
                sb.Append((char)buf[0]);
                if (sb.Length > 8192) return false;
            }
            string key = null;
            foreach (var line in sb.ToString().Split("\r\n"))
                if (line.StartsWith("Sec-WebSocket-Key:", StringComparison.OrdinalIgnoreCase)) key = line.Substring(18).Trim();
            if (key == null) return false;
            string accept;
            using (var sha = SHA1.Create())
                accept = Convert.ToBase64String(sha.ComputeHash(Encoding.ASCII.GetBytes(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")));
            var resp = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept +
                       "\r\nServer: WebSocket++/0.8.2\r\nUpgrade: websocket\r\n\r\n";
            var b = Encoding.ASCII.GetBytes(resp);
            c.Stream.Write(b, 0, b.Length);
            return true;
        }

        static byte[] ReadN(Stream s, int n)
        {
            var b = new byte[n]; int o = 0;
            while (o < n) { int r = s.Read(b, o, n - o); if (r <= 0) return null; o += r; }
            return b;
        }

        static string ReadFrame(Client c)
        {
            var text = new MemoryStream();
            while (true)
            {
                var h = ReadN(c.Stream, 2); if (h == null) return null;
                bool fin = (h[0] & 0x80) != 0; int op = h[0] & 0x0F; bool masked = (h[1] & 0x80) != 0;
                long len = h[1] & 0x7F;
                if (len == 126) { var e = ReadN(c.Stream, 2); if (e == null) return null; len = (e[0] << 8) | e[1]; }
                else if (len == 127) { var e = ReadN(c.Stream, 8); if (e == null) return null; len = 0; for (int i = 0; i < 8; i++) len = (len << 8) | e[i]; }
                byte[] mask = masked ? ReadN(c.Stream, 4) : null;
                var payload = len > 0 ? ReadN(c.Stream, (int)len) : new byte[0];
                if (payload == null) return null;
                if (masked) for (int i = 0; i < payload.Length; i++) payload[i] ^= mask[i % 4];
                if (op == 0x8) { SendFrame(c, 0x8, payload); return null; }          // close
                if (op == 0x9) { SendFrame(c, 0xA, payload); continue; }            // ping -> pong
                if (op == 0xA) continue;                                             // pong
                text.Write(payload, 0, payload.Length);
                if (fin) return Encoding.UTF8.GetString(text.ToArray());
            }
        }

        static void SendFrame(Client c, int op, byte[] data)
        {
            var h = new List<byte> { (byte)(0x80 | op) };
            if (data.Length < 126) h.Add((byte)data.Length);
            else if (data.Length < 65536) { h.Add(126); h.Add((byte)(data.Length >> 8)); h.Add((byte)data.Length); }
            else { h.Add(127); for (int i = 7; i >= 0; i--) h.Add((byte)((long)data.Length >> (8 * i))); }
            lock (c.SendLock)
            {
                c.Stream.Write(h.ToArray(), 0, h.Count);
                c.Stream.Write(data, 0, data.Length);
                c.Stream.Flush();
            }
        }

        static void SendText(Client c, string s) => SendFrame(c, 0x1, Encoding.UTF8.GetBytes(s));

        // ---------------- protocol ----------------
        static void Handle(Client c, string msg)
        {
            JsonDocument doc;
            try { doc = JsonDocument.Parse(msg); } catch { Log("bad json: " + Trunc(msg)); return; }
            var root = doc.RootElement;
            string rtype = Str(root, "request_type");
            long uk = root.TryGetProperty("uniqueKey", out var u) && u.ValueKind == JsonValueKind.Number ? u.GetInt64() : 0;
            if (root.TryGetProperty("caller", out var cl)) c.Caller = cl.GetString();
            if (rtype == "register/v2")
            {
                SendText(c, JsonSerializer.Serialize(new Dictionary<string, object> {
                    {"request_type","register/v2"}, {"result","success to register " + c.Caller}, {"stat","success"},
                    {"timestamp",TsMs()}, {"uniqueKey",uk} }));
                Log("register " + c.Caller);
                return;
            }
            SendText(c, "{\"stat\":\"success\",\"uniqueKey\":" + uk + "}");
            if (rtype != "bundle") { Log("other request " + rtype); return; }
            var b = root.GetProperty("request").GetProperty("bundle");
            string fn = Val(b, "function_id"), place = Val(b, "placement_id");
            string param = Val(b, "function_param_json");
            if (fn != "fn_RequestAd") { Log("bundle " + fn + " " + place + " " + Trunc(param)); return; }
            if (place != Placement) { Log("RequestAd for other placement " + place + " (ignored)"); return; }
            int last = -1;
            try { last = int.Parse(JsonDocument.Parse(param).RootElement.GetProperty("ad_lastSequenceId").GetString()); } catch { }
            Log("RequestAd lastSeq=" + last + " (current " + CurrentSeq + ", queued " + QueuedSeq + ")");
            lock (State)
            {
                if (last == -1 || CurrentSeq == -1)
                {
                    // fresh start (or we have nothing current): give the current minute (Home treats it as first)
                    long m = MinuteOf(Now());
                    int seq = NextSeq++;
                    var p = Campaign(seq, m, false);
                    if (p == null) return;
                    Sent[seq] = p; CurrentSeq = seq; CurrentMinute = m; QueuedSeq = -1; CurrentBridge = false; QueuedBridge = false;
                    Push(c, "fn_LoadAd", p, seq, "current " + Hm(m));
                }
                else if (last < CurrentSeq && Sent.ContainsKey(CurrentSeq))
                {
                    // Home missed the current one: resend it under the same seq (Home ignores known seqs)
                    Push(c, "fn_LoadAd", Sent[CurrentSeq], CurrentSeq, "current again " + Hm(CurrentMinute));
                }
                else if (QueuedSeq > last && Sent.ContainsKey(QueuedSeq))
                {
                    Push(c, "fn_LoadAd", Sent[QueuedSeq], QueuedSeq, "queued again " + Hm(QueuedMinute));
                }
                // else: the next one comes from the scheduler at :30
            }
        }

        static void Push(Client c, string fn, string paramJson, int seq, string why)
        {
            var bundle = new Dictionary<string, object> {
                {"api_id", new Dictionary<string,string>{{"type","string"},{"value","api_campaign"}}},
                {"function_id", new Dictionary<string,string>{{"type","string"},{"value",fn}}},
                {"function_param_json", new Dictionary<string,string>{{"type","string"},{"value",paramJson}}},
                {"placement_id", new Dictionary<string,string>{{"type","string"},{"value",Placement}}} };
            var msg = new Dictionary<string, object> {
                {"request", new Dictionary<string,object>{{"bundle",bundle}}}, {"request_type","bundle"}, {"timestamp",TsMs()} };
            try { SendText(c, JsonSerializer.Serialize(msg)); Log("-> " + fn + " seq=" + seq + " " + why); }
            catch (Exception e) { Log("send failed: " + e.Message); }
        }

        static void PushAll(string fn, string paramJson, int seq, string why)
        {
            List<Client> cs; lock (Clients) cs = new List<Client>(Clients);
            foreach (var c in cs) if (c.Caller == "com.samsung.tv.home.media") Push(c, fn, paramJson, seq, why);
        }

        static string ExpireParam(int seq) => "{\"ad_placementId\":\"" + Placement + "\",\"ad_sequenceId\":\"" + seq + "\"}";

        // ---------------- schedule ----------------
        static void Scheduler()
        {
            while (true)
            {
                try
                {
                    long nowMs = DateTimeOffset.Now.ToUnixTimeMilliseconds();
                    long m = MinuteOf(nowMs / 1000), msIn = nowMs - m * 1000;
                    lock (State)
                    {
                        // :30 -> queue the bridge (this minute + next)
                        if (CurrentSeq >= 0 && !CurrentBridge && QueuedSeq == -1 && CurrentMinute == m && msIn >= 30000 && msIn < BridgeAtMs)
                            Queue(m, true, "bridge " + Hm(m) + "+" + Hm(m + 60));
                        // :59.4 (or late) -> show the bridge, so Home downloads the next minute; queue the next minute at once
                        if (CurrentSeq >= 0 && !CurrentBridge && QueuedSeq >= 0 && QueuedBridge && (msIn >= BridgeAtMs || CurrentMinute < m))
                        {
                            long bridgeMinute = QueuedMinute;
                            Swap("bridge " + Hm(bridgeMinute));
                            CurrentBridge = true; BridgeShownMs = nowMs;
                            Queue(Math.Max(bridgeMinute + 60, m), false, "next " + Hm(Math.Max(bridgeMinute + 60, m)));
                        }
                        // :00 -> show the queued minute once it is due (after the bridge, its picture is cached by now)
                        if (CurrentSeq >= 0 && QueuedSeq >= 0 && !QueuedBridge && QueuedMinute <= m && CurrentMinute < QueuedMinute
                            && (!CurrentBridge || nowMs - BridgeShownMs >= BridgeMinMs))
                        {
                            long qm = QueuedMinute;
                            Swap("minute " + Hm(qm));
                            CurrentBridge = false;
                        }
                        // late: the minute changed and nothing is queued -> queue it now (no picture cached: Home may show its
                        // default banner until the download is done); the rule above shows it in the next round
                        if (CurrentSeq >= 0 && CurrentMinute < m && QueuedSeq == -1 && !Queue(m, false, "late next " + Hm(m)))
                            Log("no campaign for " + Hm(m) + " yet, keeping " + Hm(CurrentMinute));
                    }
                }
                catch (Exception e) { Log("scheduler: " + e.Message); }
                Thread.Sleep(100);
            }
        }

        // Callers hold State. LoadAd a campaign as Home's [1].
        static bool Queue(long minute, bool bridge, string note)
        {
            int seq = NextSeq++;
            var p = Campaign(seq, minute, bridge);
            if (p == null) return false;
            Sent[seq] = p; QueuedSeq = seq; QueuedMinute = minute; QueuedBridge = bridge;
            PushAll("fn_LoadAd", p, seq, note);
            return true;
        }

        // Callers hold State. ExpireAd the current campaign: Home promotes the queued one at once.
        static void Swap(string note)
        {
            PushAll("fn_ExpireAd", ExpireParam(CurrentSeq), CurrentSeq, note);
            Sent.Remove(CurrentSeq);
            CurrentSeq = QueuedSeq; CurrentMinute = QueuedMinute; QueuedSeq = -1; QueuedBridge = false;
        }

        static string ImageUrl(long minute)
        {
            if (Local != null) return Local.Url(minute);
            try { return Http.GetStringAsync(Host + "/ensure?minute=" + minute + "&clock=1").Result.Trim(); }
            catch (Exception e) { Log("image for " + Hm(minute) + " failed: " + e.Message); return null; }
        }

        // stored-format campaign (as Samsung's service sends it): one ad for the minute; a bridge adds the next minute
        static string Campaign(int seq, long minute, bool bridge)
        {
            var urls = new List<string>();
            foreach (var mm in bridge ? new[] { minute, minute + 60 } : new[] { minute }) { var u = ImageUrl(mm); if (u == null) return null; urls.Add(u); }
            var ads = new List<object>();
            for (int i = 0; i < urls.Count; i++)
            {
                long mm = minute + 60 * i;
                string id = "vetro-" + mm + "-" + seq;
                ads.Add(new Dictionary<string, object> {
                    {"ad_creatives", new List<object> { new Dictionary<string, object> {
                        {"cre_additionalParams", new Dictionary<string,string>{{"buttonAlign","Left"}}},
                        {"cre_colorPreset", new Dictionary<string,string>{{"buttonBackground","CP_Plane110"},{"buttonLabel","CP_Info1100"}}},
                        {"cre_id", id},
                        {"cre_interactionEvents", new List<string>{"clickaction"}},
                        {"cre_resources", new List<object> {
                            new Dictionary<string,string>{{"res_height","1080"},{"res_position","0"},{"res_type","backgroundimage"},{"res_url",urls[i]},{"res_width","1920"}},
                            new Dictionary<string,string>{{"res_height",""},{"res_type","titleimage"},{"res_url",""},{"res_width",""}} }},
                        {"cre_text", ""},
                        {"cre_trackingEpgEvents", new List<string>()},
                        {"cre_trackingEvents", new List<string>{"blankreportingurl","clickreporturl","exitdelayreporturl","expansiontrackingurl",
                            "hoverreporturl","impressionreportingurl","replayreporturl","thirdpartyclickreporturl","thirdpartyhoverreporturl","thirdpartyimpressionreportingurl"}},
                        {"cre_type", ""} } }},
                    {"ad_detectedHdmiDevName", ""},
                    {"ad_expireTime", (minute + 60 + 600).ToString()},   // far enough: only our ExpireAd ends it
                    {"ad_guid", id},
                    {"ad_id", "vetro-" + minute + "-" + seq},
                    {"ad_numericType", "6"},
                    {"ad_refreshInterval", "30000"},
                    {"ad_rotationInterval", "86400000"},
                    {"ad_type", "ImmersiveType"} });
            }
            return JsonSerializer.Serialize(new Dictionary<string, object> {
                {"ad_ads", ads}, {"ad_placementId", Placement}, {"ad_sequenceId", seq.ToString()} });
        }

        static string Hm(long t) => DateTimeOffset.FromUnixTimeSeconds(t).ToLocalTime().ToString("HH:mm");
        static string Str(JsonElement e, string k) => e.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        static string Val(JsonElement b, string k) => b.TryGetProperty(k, out var v) && v.TryGetProperty("value", out var x) ? x.GetString() : null;
        static string Trunc(string s) => s == null ? "" : (s.Length > 200 ? s.Substring(0, 200) + "…" : s);
    }

    // ---------------- local mode: draw the pictures on the TV ----------------
    // White text on black, same layout as the Odroid picture server had (rooting/banner). Letters come pre-rendered
    // from AdBannerService.glyphs; the TV only copies them, so no font engine or native library is needed.
    class LocalPictures
    {
        public const int Port = 19202, W = 1920, H = 1080;
        const string WeatherFile = "/opt/usr/home/owner/share/vetro-home-banner-weather.json";
        static readonly string[] Days = { "Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag" };
        static readonly string[] Months = { "Jänner", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September",
            "Oktober", "November", "Dezember" };
        static readonly Dictionary<int, string> Wmo = new Dictionary<int, string> {
            {0,"klar"},{1,"überwiegend klar"},{2,"teils bewölkt"},{3,"bewölkt"},{45,"Nebel"},{48,"Raureifnebel"},
            {51,"leichter Niesel"},{53,"Niesel"},{55,"starker Niesel"},{56,"gefrierender Niesel"},{57,"gefrierender Niesel"},
            {61,"leichter Regen"},{63,"Regen"},{65,"starker Regen"},{66,"gefrierender Regen"},{67,"gefrierender Regen"},
            {71,"leichter Schneefall"},{73,"Schneefall"},{75,"starker Schneefall"},{77,"Schneegriesel"},
            {80,"Regenschauer"},{81,"Regenschauer"},{82,"heftige Schauer"},{85,"Schneeschauer"},{86,"Schneeschauer"},
            {95,"Gewitter"},{96,"Gewitter mit Hagel"},{99,"Gewitter mit Hagel"} };
        static readonly Dictionary<int, string> Short = new Dictionary<int, string> {
            {61,"Regen"},{63,"Regen"},{65,"Regen"},{80,"Schauer"},{81,"Schauer"},{82,"Schauer"},{51,"Niesel"},{53,"Niesel"},
            {55,"Niesel"},{71,"Schnee"},{73,"Schnee"},{75,"Schnee"},{85,"Schnee"},{86,"Schnee"},{1,"heiter"},{2,"wolkig"} };

        readonly double lat, lon;
        readonly Action<string> log;
        readonly Glyphs glyphs;
        readonly HttpClient http = new HttpClient { Timeout = TimeSpan.FromSeconds(20) };
        readonly object sync = new object();
        readonly Dictionary<long, byte[]> pngs = new Dictionary<long, byte[]>();   // minute -> PNG
        Weather weather;          // null until the first answer (or a saved one)
        DateTime weatherAt = DateTime.MinValue;

        public LocalPictures(double lat, double lon, Action<string> log)
        {
            this.lat = lat; this.lon = lon; this.log = log;
            glyphs = Glyphs.Load(Path.Combine(AppContext.BaseDirectory, "AdBannerService.glyphs"));
            try
            {
                var fi = new FileInfo(WeatherFile);
                if (fi.Exists && DateTime.Now - fi.LastWriteTime < TimeSpan.FromHours(3))
                { weather = Weather.Parse(File.ReadAllText(WeatherFile)); weatherAt = fi.LastWriteTime; }
            }
            catch (Exception e) { log("saved weather unreadable: " + e.Message); }
        }

        public bool Start()
        {
            var l = new TcpListener(IPAddress.Loopback, Port);
            try { l.Start(); } catch (Exception e) { log("picture port failed: " + e.Message); return false; }
            new Thread(() => { while (true) { try { var c = l.AcceptTcpClient(); new Thread(() => ServePicture(c)) { IsBackground = true }.Start(); } catch { Thread.Sleep(1000); } } }) { IsBackground = true }.Start();
            new Thread(WeatherLoop) { IsBackground = true }.Start();
            return true;
        }

        public string Url(long minute)
        {
            try { Picture(minute); return "http://127.0.0.1:" + Port + "/b/" + minute + ".png"; }
            catch (Exception e) { log("drawing " + minute + " failed: " + e.Message); return null; }
        }

        byte[] Picture(long minute)
        {
            lock (sync)
            {
                if (pngs.TryGetValue(minute, out var p)) return p;
                var sw = System.Diagnostics.Stopwatch.StartNew();
                p = Png.Gray(Draw(DateTimeOffset.FromUnixTimeSeconds(minute).ToLocalTime().DateTime), W, H);
                pngs[minute] = p;
                foreach (var k in new List<long>(pngs.Keys)) if (k < minute - 300) pngs.Remove(k);
                if (pngs.Count <= 2) log("drew " + minute + " in " + sw.ElapsedMilliseconds + " ms, " + p.Length + " bytes");
                return p;
            }
        }

        public byte[] Draw(DateTime t)
        {
            var c = new byte[W * H];
            const int x = 330, right = 1330;
            glyphs.Text(c, W, H, 'T', x, 105, t.ToString("HH:mm"), 255);
            glyphs.Text(c, W, H, 'D', x + 10, 330, Days[(int)t.DayOfWeek] + ", " + t.Day + ". " + Months[t.Month - 1], 225);
            var w = weather;
            if (w != null && DateTime.Now - weatherAt < TimeSpan.FromHours(3))   // old weather: show none rather than wrong
            {
                glyphs.Text(c, W, H, 'B', right, 135, R(w.Temp) + "°", 255);
                glyphs.Text(c, W, H, 'C', right + 10, 320, Name(Wmo, w.Code), 225);
                glyphs.Text(c, W, H, 'S', right + 10, 380, "Heute " + R(w.Max0) + "° / " + R(w.Min0) + "°  ·  gefühlt " + R(w.Feels) + "°", 175);
                string tomorrow = "Morgen " + R(w.Max1) + "° / " + R(w.Min1) + "°  ·  " + (Short.ContainsKey(w.Code1) ? Short[w.Code1] : Name(Wmo, w.Code1));
                if (w.Rain1 > 0) tomorrow += " " + w.Rain1 + "%";
                glyphs.Text(c, W, H, 'S', right + 10, 425, tomorrow, 175);
            }
            return c;
        }

        static string Name(Dictionary<int, string> d, int code) => d.TryGetValue(code, out var s) ? s : "";
        static string R(double v) => ((int)Math.Round(v)).ToString(System.Globalization.CultureInfo.InvariantCulture);

        public void SetWeather(Weather w, DateTime at) { weather = w; weatherAt = at; }

        void WeatherLoop()
        {
            var inv = System.Globalization.CultureInfo.InvariantCulture;
            string url = "https://api.open-meteo.com/v1/forecast?latitude=" + lat.ToString("0.##", inv) + "&longitude=" + lon.ToString("0.##", inv) +
                "&timezone=auto&current=temperature_2m,apparent_temperature,weather_code" +
                "&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code&forecast_days=2";
            while (true)
            {
                int wait = 60;   // retry soon after a failure (network not up yet after a boot)
                if (DateTime.Now - weatherAt >= TimeSpan.FromMinutes(15))
                {
                    try
                    {
                        string json = http.GetStringAsync(url).Result;
                        var w = Weather.Parse(json);
                        SetWeather(w, DateTime.Now);
                        try { File.WriteAllText(WeatherFile + ".tmp", json); File.Move(WeatherFile + ".tmp", WeatherFile, true); } catch { }
                        log("weather " + R(w.Temp) + "° " + Name(Wmo, w.Code));
                        wait = 900;
                    }
                    catch (Exception e) { log("weather failed: " + (e.InnerException ?? e).Message); }
                }
                else wait = (int)Math.Max(60, 900 - (DateTime.Now - weatherAt).TotalSeconds);
                Thread.Sleep(wait * 1000);
            }
        }

        void ServePicture(TcpClient c)
        {
            try
            {
                c.ReceiveTimeout = 5000; c.SendTimeout = 10000;
                var s = c.GetStream();
                var sb = new StringBuilder(); var b = new byte[1];
                while (!sb.ToString().EndsWith("\r\n\r\n") && sb.Length < 4096) { if (s.Read(b, 0, 1) <= 0) return; sb.Append((char)b[0]); }
                string[] first = sb.ToString().Split("\r\n")[0].Split(' ');
                long minute = 0; byte[] body = null;
                if (first.Length >= 2 && first[0] == "GET" && first[1].StartsWith("/b/") && first[1].EndsWith(".png")
                    && long.TryParse(first[1].Substring(3, first[1].Length - 7), out minute) && minute % 60 == 0
                    && Math.Abs(minute - DateTimeOffset.Now.ToUnixTimeSeconds()) < 86400)
                    body = Picture(minute);
                string head = body != null
                    ? "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: " + body.Length + "\r\nCache-Control: max-age=86400\r\nConnection: close\r\n\r\n"
                    : "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                var h = Encoding.ASCII.GetBytes(head);
                s.Write(h, 0, h.Length);
                if (body != null) s.Write(body, 0, body.Length);
            }
            catch (Exception e) { log("picture request: " + e.Message); }
            finally { try { c.Close(); } catch { } }
        }
    }

    class Weather
    {
        public double Temp, Feels, Max0, Min0, Max1, Min1; public int Code, Code1, Rain1;
        public static Weather Parse(string json)
        {
            var r = JsonDocument.Parse(json).RootElement;
            var cur = r.GetProperty("current"); var d = r.GetProperty("daily");
            double At(string k, int i) => d.GetProperty(k)[i].GetDouble();
            var w = new Weather {
                Temp = cur.GetProperty("temperature_2m").GetDouble(), Feels = cur.GetProperty("apparent_temperature").GetDouble(),
                Code = cur.GetProperty("weather_code").GetInt32(),
                Max0 = At("temperature_2m_max", 0), Min0 = At("temperature_2m_min", 0),
                Max1 = At("temperature_2m_max", 1), Min1 = At("temperature_2m_min", 1),
                Code1 = d.GetProperty("weather_code")[1].GetInt32() };
            if (d.TryGetProperty("precipitation_probability_max", out var p) && p.GetArrayLength() > 1 && p[1].ValueKind == JsonValueKind.Number)
                w.Rain1 = p[1].GetInt32();
            return w;
        }
    }

    // Pre-rendered letters (format: rooting/banner/make-glyphs.py).
    class Glyphs
    {
        class G { public float Adv; public short L, T; public int W, H; public byte[] A; }
        readonly Dictionary<char, Dictionary<char, G>> styles = new Dictionary<char, Dictionary<char, G>>();
        readonly Dictionary<long, float> kern = new Dictionary<long, float>();

        public static Glyphs Load(string path)
        {
            var g = new Glyphs();
            using (var f = File.OpenRead(path))
            using (var z = new System.IO.Compression.GZipStream(f, System.IO.Compression.CompressionMode.Decompress))
            using (var r = new BinaryReader(z))
            {
                if (new string(r.ReadChars(4)) != "BGL1") throw new InvalidDataException("not a glyph file");
                int n = r.ReadByte();
                for (int s = 0; s < n; s++)
                {
                    char id = (char)r.ReadByte(); r.ReadInt16(); int count = r.ReadUInt16();
                    var map = new Dictionary<char, G>();
                    for (int i = 0; i < count; i++)
                    {
                        char ch = (char)r.ReadUInt16();
                        var gl = new G { Adv = r.ReadSingle(), L = r.ReadInt16(), T = r.ReadInt16(), W = r.ReadUInt16(), H = r.ReadUInt16() };
                        gl.A = r.ReadBytes(gl.W * gl.H);
                        map[ch] = gl;
                    }
                    g.styles[id] = map;
                }
                uint pairs = r.ReadUInt32();
                for (uint i = 0; i < pairs; i++)
                {
                    char s = (char)r.ReadByte(); char a = (char)r.ReadUInt16(), b = (char)r.ReadUInt16();
                    g.kern[Key(s, a, b)] = r.ReadSingle();
                }
            }
            return g;
        }

        static long Key(char s, char a, char b) => ((long)s << 32) | ((long)a << 16) | b;

        // Draws text with its top-left at (x, y) (Pillow anchor "la"), brightness gray (0-255), onto a W*H gray canvas.
        public void Text(byte[] c, int cw, int chh, char style, int x, int y, string text, int gray)
        {
            var map = styles[style];
            float pen = x; char prev = '\0';
            foreach (char ch0 in text)
            {
                char ch = map.ContainsKey(ch0) ? ch0 : '?';
                if (!map.TryGetValue(ch, out var g)) continue;
                if (prev != '\0' && kern.TryGetValue(Key(style, prev, ch), out var k)) pen += k;
                int ox = (int)Math.Round(pen) + g.L, oy = y + g.T;
                for (int j = 0; j < g.H; j++)
                {
                    int py = oy + j; if (py < 0 || py >= chh) continue;
                    for (int i = 0; i < g.W; i++)
                    {
                        int px = ox + i; if (px < 0 || px >= cw) continue;
                        int v = g.A[j * g.W + i] * gray / 255;
                        int o = py * cw + px;
                        if (v > c[o]) c[o] = (byte)v;
                    }
                }
                pen += g.Adv; prev = ch;
            }
        }
    }

    // Minimal PNG writer: 8-bit grayscale, filter "Up" (rows of a text picture are mostly equal -> small file).
    static class Png
    {
        static readonly uint[] Crc = MakeCrc();
        static uint[] MakeCrc()
        {
            var t = new uint[256];
            for (uint n = 0; n < 256; n++) { uint c = n; for (int k = 0; k < 8; k++) c = (c & 1) != 0 ? 0xEDB88320u ^ (c >> 1) : c >> 1; t[n] = c; }
            return t;
        }

        public static byte[] Gray(byte[] px, int w, int h)
        {
            var raw = new byte[(w + 1) * h];
            for (int y = 0; y < h; y++)
            {
                int o = y * (w + 1); raw[o] = 2;   // Up
                for (int x = 0; x < w; x++) raw[o + 1 + x] = (byte)(px[y * w + x] - (y > 0 ? px[(y - 1) * w + x] : 0));
            }
            var z = new MemoryStream();
            z.WriteByte(0x78); z.WriteByte(0x9C);
            using (var d = new System.IO.Compression.DeflateStream(z, System.IO.Compression.CompressionLevel.Optimal, true)) d.Write(raw, 0, raw.Length);
            uint a = 1, b = 0;
            foreach (byte v in raw) { a = (a + v) % 65521; b = (b + a) % 65521; }
            uint adler = (b << 16) | a;
            z.WriteByte((byte)(adler >> 24)); z.WriteByte((byte)(adler >> 16)); z.WriteByte((byte)(adler >> 8)); z.WriteByte((byte)adler);
            var o2 = new MemoryStream();
            o2.Write(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }, 0, 8);
            var ihdr = new byte[13];
            Be(ihdr, 0, (uint)w); Be(ihdr, 4, (uint)h); ihdr[8] = 8; ihdr[9] = 0;   // 8 bit, grayscale
            Chunk(o2, "IHDR", ihdr); Chunk(o2, "IDAT", z.ToArray()); Chunk(o2, "IEND", new byte[0]);
            return o2.ToArray();
        }

        static void Be(byte[] b, int o, uint v) { b[o] = (byte)(v >> 24); b[o + 1] = (byte)(v >> 16); b[o + 2] = (byte)(v >> 8); b[o + 3] = (byte)v; }

        static void Chunk(Stream s, string type, byte[] data)
        {
            var len = new byte[4]; Be(len, 0, (uint)data.Length); s.Write(len, 0, 4);
            var td = new byte[4 + data.Length]; Encoding.ASCII.GetBytes(type, 0, 4, td, 0); Buffer.BlockCopy(data, 0, td, 4, data.Length);
            s.Write(td, 0, td.Length);
            uint c = 0xFFFFFFFF; foreach (byte v in td) c = Crc[(c ^ v) & 0xFF] ^ (c >> 8);
            var cb = new byte[4]; Be(cb, 0, c ^ 0xFFFFFFFF); s.Write(cb, 0, 4);
        }
    }
}
