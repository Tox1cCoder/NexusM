using System;
using System.ComponentModel;
using System.Configuration;
using System.IO;
using System.Net.WebSockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace NexusM
{
    internal static class NexusBrowserSignIn
    {
        private static readonly Uri Endpoint = new Uri("wss://sso.nexusmods.com");
        private const int MaxMessage = 16 * 1024;
        internal static string RegisteredSlug {
            get {
                string slug = ConfigurationManager.AppSettings["NexusSsoSlug"] ?? "";
                return Regex.IsMatch(slug, @"\A[a-zA-Z0-9_-]{1,100}\z") ? slug : "";
            }
        }

        internal static async Task<string> RequestAsync(string slug, Action<string> openBrowser, CancellationToken token)
        {
            using (var socket = new ClientWebSocket()) {
                socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(25);
                try {
                    await socket.ConnectAsync(Endpoint, token);
                    return await AuthorizeAsync(socket, slug, openBrowser, token).ConfigureAwait(false);
                }
                catch (WebSocketException) {
                    token.ThrowIfCancellationRequested();
                    throw new InvalidOperationException("The Nexus sign-in connection was interrupted. Try again.");
                }
            }
        }

        internal static async Task<string> AuthorizeAsync(WebSocket socket, string slug, Action<string> openBrowser, CancellationToken token)
        {
            string id = Guid.NewGuid().ToString("D");
            var request = Data.Obj("id", id, "token", null, "protocol", 2);
            var bytes = Encoding.UTF8.GetBytes(JsonTools.Serializer().Serialize(request));
            await socket.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, token);

            var handshake = await ReceiveAsync(socket, token);
            if (String.IsNullOrWhiteSpace(Data.Get(handshake, "connection_token") as string))
                throw new InvalidOperationException("Nexus couldn’t start browser sign-in. Try again.");
            token.ThrowIfCancellationRequested();
            try { openBrowser("https://www.nexusmods.com/sso?id=" + id + "&application=" + Uri.EscapeDataString(slug)); }
            catch (Win32Exception) { throw new InvalidOperationException("The default browser couldn’t be opened. Check Windows default apps and try again."); }

            var approval = await ReceiveAsync(socket, token).ConfigureAwait(false);
            string key = Data.Get(approval, "api_key") as string;
            if (String.IsNullOrWhiteSpace(key) || key.Length > 1024 || key.IndexOfAny(new[] { '\r', '\n' }) >= 0)
                throw new InvalidOperationException("Nexus didn’t provide an application key. Try again.");
            token.ThrowIfCancellationRequested();
            return key;
        }

        private static async Task<object> ReceiveAsync(WebSocket socket, CancellationToken token)
        {
            using (var message = new MemoryStream()) {
                var buffer = new byte[2048];
                WebSocketReceiveResult frame;
                do {
                    frame = await socket.ReceiveAsync(new ArraySegment<byte>(buffer), token).ConfigureAwait(false);
                    if (frame.MessageType == WebSocketMessageType.Close)
                        throw new InvalidOperationException("Nexus ended the sign-in request. Try again.");
                    if (frame.MessageType != WebSocketMessageType.Text || message.Length + frame.Count > MaxMessage)
                        throw new InvalidOperationException("Nexus returned an invalid sign-in response.");
                    message.Write(buffer, 0, frame.Count);
                } while (!frame.EndOfMessage);

                object reply;
                try {
                    string json = new UTF8Encoding(false, true).GetString(message.ToArray());
                    reply = JsonTools.Serializer().DeserializeObject(json);
                }
                catch (ArgumentException) { throw new InvalidOperationException("Nexus returned an invalid sign-in response."); }
                catch (InvalidOperationException) { throw new InvalidOperationException("Nexus returned an invalid sign-in response."); }
                if (!Object.Equals(Data.Get(reply, "success"), true))
                    throw new InvalidOperationException("Nexus didn’t approve browser sign-in. Check the browser and try again.");
                return Data.Get(reply, "data");
            }
        }
    }
}
