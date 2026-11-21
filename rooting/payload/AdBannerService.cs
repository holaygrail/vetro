// AdBannerService: minimal replacement for Samsung's adagent-service (placement 2400, Home top banner).
// Speaks the PISA IPC protocol Home uses (WebSocket on 127.0.0.1:19201, JSON bundles), recorded 2026-11-21:
//   Home -> us: register/v2, bundle fn_RequestAd {ad_placementId, ad_lastSequenceId}, other bundles (events)
//   us -> Home: register reply, {"stat":"success","uniqueKey":N}, bundle fn_LoadAd / fn_ExpireAd
// Clock schedule (TV clock): at :30 send LoadAd(next minute) (Home queues it as [1]); at :00 send ExpireAd(current)
// -> Home removes [0] and promotes [1] at once (no empty queue -> no default banner). Each campaign carries the next
// minute's image as a 2nd ad so Home has it cached before the swap.
// Images come from a picture server the user runs: GET <server>/ensure?minute=<epoch>&clock=1 -> image URL.
// Log: /tmp/vetro-adservice.log. Run as root: dotnet AdBannerService.dll <server URL>  (Vetro: service/home-banner.js)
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
        static readonly HttpClient Http = new HttpClient { Timeout = TimeSpan.FromSeconds(15) };
        static readonly List<Client> Clients = new List<Client>();
        static readonly object State = new object();
        static int NextSeq = 0;
        static int CurrentSeq = -1;      // shown in Home ([0])
        static long CurrentMinute = 0;
        static int QueuedSeq = -1;       // sent as next ([1])
        static long QueuedMinute = 0;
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
            if (args.Length < 1 || !(args[0].StartsWith("http://") || args[0].StartsWith("https://")))
            {
                Console.Error.WriteLine("usage: AdBannerService <server URL>");
                return 2;
            }
            Host = args[0].TrimEnd('/');
            LogW = new StreamWriter(new FileStream("/tmp/vetro-adservice.log", FileMode.Append, FileAccess.Write, FileShare.ReadWrite));
            Log("start, host " + Host);
            var listener = new TcpListener(IPAddress.Loopback, 19201);
            try { listener.Start(); }
            catch (Exception e) { Log("listen failed: " + e.Message); return 1; }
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
                    var p = Campaign(seq, m);
                    if (p == null) return;
                    Sent[seq] = p; CurrentSeq = seq; CurrentMinute = m; QueuedSeq = -1;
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
                    long now = Now(); long m = MinuteOf(now); int sec = (int)(now - m);
                    lock (State)
                    {
                        // :30 -> queue the next minute
                        if (CurrentSeq >= 0 && QueuedSeq == -1 && sec >= 30 && CurrentMinute == m)
                        {
                            int seq = NextSeq++;
                            var p = Campaign(seq, m + 60);
                            if (p != null) { Sent[seq] = p; QueuedSeq = seq; QueuedMinute = m + 60; PushAll("fn_LoadAd", p, seq, "next " + Hm(m + 60)); }
                        }
                        // :00 -> expire current only if its successor is queued (else Home's queue would be empty
                        // -> default banner); keep retrying the successor every loop until it is there.
                        if (CurrentSeq >= 0 && CurrentMinute < m)
                        {
                            if (QueuedSeq >= 0 && QueuedMinute == m)
                            {
                                PushAll("fn_ExpireAd", ExpireParam(CurrentSeq), CurrentSeq, "minute " + Hm(m));
                                Sent.Remove(CurrentSeq);
                                CurrentSeq = QueuedSeq; CurrentMinute = m; QueuedSeq = -1;
                            }
                            else if (QueuedSeq == -1)
                            {
                                int seq = NextSeq++;
                                var p = Campaign(seq, m);
                                if (p != null) { Sent[seq] = p; QueuedSeq = seq; QueuedMinute = m; PushAll("fn_LoadAd", p, seq, "late next " + Hm(m)); }
                                else Log("no campaign for " + Hm(m) + " yet, keeping " + Hm(CurrentMinute));
                            }
                        }
                    }
                }
                catch (Exception e) { Log("scheduler: " + e.Message); }
                Thread.Sleep(250);
            }
        }

        static string ImageUrl(long minute)
        {
            try { return Http.GetStringAsync(Host + "/ensure?minute=" + minute + "&clock=1").Result.Trim(); }
            catch (Exception e) { Log("image for " + Hm(minute) + " failed: " + e.Message); return null; }
        }

        // stored-format campaign (as Samsung's service sends it); 2 ads: this minute + next (pre-cache)
        static string Campaign(int seq, long minute)
        {
            var urls = new List<string>();
            foreach (var mm in new[] { minute, minute + 60 }) { var u = ImageUrl(mm); if (u == null) return null; urls.Add(u); }
            var ads = new List<object>();
            for (int i = 0; i < 2; i++)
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
}
