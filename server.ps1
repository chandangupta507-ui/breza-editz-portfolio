param(
  [int]$Port = 8080,
  [string]$Root = $PSScriptRoot
)

$code = @'
using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Collections.Generic;

public class FastStaticServer {
    private static readonly Dictionary<string, string> MimeTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) {
        { ".html", "text/html; charset=utf-8" },
        { ".htm",  "text/html; charset=utf-8" },
        { ".js",   "application/javascript; charset=utf-8" },
        { ".css",  "text/css; charset=utf-8" },
        { ".jpg",  "image/jpeg" },
        { ".jpeg", "image/jpeg" },
        { ".png",  "image/png" },
        { ".webp", "image/webp" },
        { ".svg",  "image/svg+xml" },
        { ".json", "application/json" }
    };

    public static void Start(int port, string root) {
        string fullRoot = Path.GetFullPath(root);
        TcpListener listener = TcpListener.Create(port);
        listener.Start();
        Console.WriteLine("LISTENING http://localhost:" + port + "/");
        Console.Out.Flush();

        while (true) {
            try {
                TcpClient client = listener.AcceptTcpClient();
                ThreadPool.QueueUserWorkItem(_ => Handle(client, fullRoot));
            } catch {
                break;
            }
        }
    }

    private static void Handle(TcpClient client, string root) {
        using (client) {
            try {
                client.ReceiveTimeout = 5000;
                client.SendTimeout = 10000;
                NetworkStream stream = client.GetStream();
                StreamReader reader = new StreamReader(stream, Encoding.ASCII, false, 1024, true);
                string requestLine = reader.ReadLine();
                if (string.IsNullOrEmpty(requestLine)) return;

                // Drain headers
                string line;
                while (!string.IsNullOrEmpty(line = reader.ReadLine())) { }

                string[] parts = requestLine.Split(' ');
                if (parts.Length < 2) {
                    WriteResponse(stream, "400 Bad Request", "text/plain", new byte[0], "no-cache");
                    return;
                }

                string rawUrl = parts[1];
                int qIdx = rawUrl.IndexOf('?');
                if (qIdx >= 0) rawUrl = rawUrl.Substring(0, qIdx);

                string rel = Uri.UnescapeDataString(rawUrl).TrimStart('/');
                if (string.IsNullOrEmpty(rel)) rel = "index.html";

                string filePath = Path.GetFullPath(Path.Combine(root, rel.Replace('/', Path.DirectorySeparatorChar)));
                if (!filePath.StartsWith(root, StringComparison.OrdinalIgnoreCase) || !File.Exists(filePath)) {
                    byte[] nf = Encoding.UTF8.GetBytes("Not Found");
                    WriteResponse(stream, "404 Not Found", "text/plain; charset=utf-8", nf, "no-cache");
                    return;
                }

                string ext = Path.GetExtension(filePath);
                string mime;
                if (!MimeTypes.TryGetValue(ext, out mime)) mime = "application/octet-stream";

                string cache = (ext.Equals(".jpg", StringComparison.OrdinalIgnoreCase) || ext.Equals(".png", StringComparison.OrdinalIgnoreCase))
                    ? "public, max-age=3600"
                    : "no-cache";

                byte[] data = File.ReadAllBytes(filePath);
                WriteResponse(stream, "200 OK", mime, data, cache);
            } catch {
            }
        }
    }

    private static void WriteResponse(NetworkStream stream, string status, string contentType, byte[] body, string cacheControl) {
        string headers =
            "HTTP/1.1 " + status + "\r\n" +
            "Content-Type: " + contentType + "\r\n" +
            "Content-Length: " + body.Length + "\r\n" +
            "Cache-Control: " + cacheControl + "\r\n" +
            "Connection: close\r\n\r\n";
        byte[] headerBytes = Encoding.ASCII.GetBytes(headers);
        stream.Write(headerBytes, 0, headerBytes.Length);
        if (body.Length > 0) stream.Write(body, 0, body.Length);
        stream.Flush();
    }
}
'@

Add-Type -TypeDefinition $code -Language CSharp
[FastStaticServer]::Start($Port, $Root)
