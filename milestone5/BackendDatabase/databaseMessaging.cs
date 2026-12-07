using RabbitMQ.Client;
using RabbitMQ.Client.Events;
using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;

// BE-DB relay. Flow for each request:
//
//   BE-FE --(bedb_exchange / bedb.rpc)--> [q_backend_database] --> BE-DB
//   BE-DB --(databaseQueue, reply_to = BE-DB's own reply queue)--> DB worker
//   DB worker --(reply)--> BE-DB's reply queue --> BE-DB
//   BE-DB --(original requester's reply_to, original correlation_id)--> BE-FE
//
// Requests are validated before they reach databaseQueue:
//   - body must be non-empty and within Database:MaxPayloadBytes
//   - body must be a JSON object with a string "action"
//   - action must be in Database:AllowedActions
//   - in-flight requests are capped at Database:MaxPendingRequests
// A rejected request gets an immediate error reply, so the caller doesn't wait for the timeout.
public class DatabaseMessaging : BackgroundService
{
    private readonly RMQCredentials _cred;

    private static readonly JsonDocumentOptions JsonOptions = new() { MaxDepth = 8 };

    private sealed record Pending(string ReplyTo, string CorrelationId, ulong DeliveryTag, DateTime CreatedUtc);

    public DatabaseMessaging(IConfiguration config)
    {
        _cred = new RMQCredentials();
        config.GetSection("Database").Bind(_cred);
    }

    protected override async Task ExecuteAsync(CancellationToken token)
    {
        if (string.IsNullOrWhiteSpace(_cred.SendQueue) || string.IsNullOrWhiteSpace(_cred.SendExchange))
        {
            throw new InvalidOperationException(
                "Database section in appsettings.json is missing SendQueue or SendExchange.");
        }

        // Refuse to start with an empty allowlist. An empty list would reject everything,
        // and a missing one must never fall back to allowing every action.
        var allowed = new HashSet<string>(_cred.GetAllowedActions(), StringComparer.OrdinalIgnoreCase);
        if (allowed.Count == 0)
        {
            throw new InvalidOperationException(
                "Database:AllowedActions is empty in appsettings.json. Refusing to start without an action allowlist.");
        }

        var factory = new ConnectionFactory
        {
            UserName = _cred.Username,
            Password = _cred.Password,
            VirtualHost = _cred.VirtualHost,
            RequestedHeartbeat = TimeSpan.FromSeconds(30),
            AutomaticRecoveryEnabled = false
        };

        var hosts = _cred.GetHosts();
        Console.WriteLine($"[*] RabbitMQ nodes: {string.Join(", ", hosts)} (vhost {_cred.VirtualHost}, user {_cred.Username})");
        Console.WriteLine($"[*] Limits: {_cred.MaxPayloadBytes} bytes per request, {_cred.MaxPendingRequests} in flight, {allowed.Count} allowed actions");

        var queueArgs = new Dictionary<string, object?>();
        if (_cred.QueueType.Equals("quorum", StringComparison.OrdinalIgnoreCase))
        {
            queueArgs["x-queue-type"] = "quorum";
        }

        while (!token.IsCancellationRequested)
        {
            using var connCts = CancellationTokenSource.CreateLinkedTokenSource(token);
            try
            {
                var endpoints = hosts
                    .OrderBy(_ => Random.Shared.Next())
                    .Select(h => new AmqpTcpEndpoint(h, _cred.Port))
                    .ToList();

                using var connection = await factory.CreateConnectionAsync(
                    endpoints, $"be-db-{Environment.MachineName}", token);
                using var receiveChannel = await connection.CreateChannelAsync(); // requests in
                using var sendChannel = await connection.CreateChannelAsync();    // DB hop + relayed replies

                await receiveChannel.ExchangeDeclareAsync(_cred.SendExchange, ExchangeType.Direct, durable: true);
                await receiveChannel.QueueDeclareAsync(
                    _cred.SendQueue, durable: true, exclusive: false, autoDelete: false, arguments: queueArgs);
                await receiveChannel.QueueBindAsync(_cred.SendQueue, _cred.SendExchange, _cred.SendRoutingKey);
                await receiveChannel.BasicQosAsync(0, (ushort)_cred.PrefetchCount, false);

                var myReplyQueue = (await sendChannel.QueueDeclareAsync(
                    "", durable: false, exclusive: true, autoDelete: true)).QueueName;

                sendChannel.BasicReturnAsync += (s, e) =>
                {
                    Console.WriteLine($"[!] Unroutable message (no queue '{e.RoutingKey}' on '{e.Exchange}')");
                    return Task.CompletedTask;
                };

                var pending = new ConcurrentDictionary<string, Pending>();

                var shutdown = new TaskCompletionSource();
                connection.ConnectionShutdownAsync += (s, e) =>
                {
                    Console.WriteLine($"[!] Connection shut down: {e.ReplyText}");
                    shutdown.TrySetResult();
                    return Task.CompletedTask;
                };

                // ---- Database answers arrive here and are relayed back to the requester ----
                var replyConsumer = new AsyncEventingBasicConsumer(sendChannel);
                replyConsumer.ReceivedAsync += async (model, ea) =>
                {
                    var requestId = ea.BasicProperties.CorrelationId ?? "";
                    if (!pending.TryRemove(requestId, out var p))
                    {
                        Console.WriteLine($"[!] Reply for unknown/expired request {requestId}, dropping");
                        return;
                    }

                    Console.WriteLine($"Database replied for {p.CorrelationId}: '{Encoding.UTF8.GetString(ea.Body.Span)}'");
                    await RelayAsync(sendChannel, receiveChannel, p, ea.Body);
                };
                await sendChannel.BasicConsumeAsync(myReplyQueue, autoAck: true, consumer: replyConsumer);

                // ---- Requests from BE-FE are validated, then forwarded to the database ----
                var requestConsumer = new AsyncEventingBasicConsumer(receiveChannel);
                requestConsumer.ReceivedAsync += async (model, arg) =>
                {
                    try
                    {
                        var replyTo = arg.BasicProperties.ReplyTo;
                        var corrId = arg.BasicProperties.CorrelationId ?? "";

                        // Without reply_to there is nowhere to send an answer, so drop it.
                        if (string.IsNullOrEmpty(replyTo))
                        {
                            Console.WriteLine("[!] Request has no reply_to, rejecting");
                            await receiveChannel.BasicNackAsync(arg.DeliveryTag, false, requeue: false);
                            return;
                        }

                        // Flood guard: stop accepting work when too many requests are waiting on the database.
                        if (pending.Count >= _cred.MaxPendingRequests)
                        {
                            await RejectAsync(receiveChannel, arg, "busy");
                            return;
                        }

                        var error = Validate(arg.Body, _cred.MaxPayloadBytes, allowed, out var action);
                        if (error is not null)
                        {
                            await RejectAsync(receiveChannel, arg, error);
                            return;
                        }

                        // Log the action and size only. Request bodies can carry tokens and password hashes.
                        // login_result is logged in full because threat_watch.sh counts those lines.
                        if (action == "login_result")
                            Console.WriteLine($"Received request: '{Encoding.UTF8.GetString(arg.Body.Span)}'");
                        else
                            Console.WriteLine($"Received request: action={action} ({arg.Body.Length} bytes) corr={corrId}");

                        var requestId = Guid.NewGuid().ToString("N");
                        pending[requestId] = new Pending(replyTo, corrId, arg.DeliveryTag, DateTime.UtcNow);

                        try
                        {
                            var props = new BasicProperties
                            {
                                ReplyTo = myReplyQueue,
                                CorrelationId = requestId,
                                ContentType = arg.BasicProperties.ContentType ?? "application/json"
                            };
                            await sendChannel.BasicPublishAsync(
                                _cred.Exchange ?? "", _cred.RoutingKey, true, props, arg.Body);
                        }
                        catch (Exception ex)
                        {
                            Console.WriteLine($"[!] Forward to database failed, requeueing: {ex.Message}");
                            pending.TryRemove(requestId, out _);
                            try { await receiveChannel.BasicNackAsync(arg.DeliveryTag, false, requeue: true); }
                            catch { }
                        }
                    }
                    catch (Exception ex)
                    {
                        // Never let one bad message take down the consumer.
                        Console.WriteLine($"[!] Request handler error: {ex.Message}");
                        try { await receiveChannel.BasicNackAsync(arg.DeliveryTag, false, requeue: false); }
                        catch { }
                    }
                };
                await receiveChannel.BasicConsumeAsync(_cred.SendQueue, autoAck: false, consumer: requestConsumer);

                // ---- Sweeper: if the DB never answers, tell the requester instead of hanging ----
                _ = Task.Run(async () =>
                {
                    try
                    {
                        while (!connCts.IsCancellationRequested)
                        {
                            await Task.Delay(1000, connCts.Token);
                            var cutoff = DateTime.UtcNow.AddSeconds(-_cred.ReplyTimeoutSeconds);
                            foreach (var kv in pending.Where(kv => kv.Value.CreatedUtc < cutoff).ToList())
                            {
                                if (!pending.TryRemove(kv.Key, out var p)) continue;
                                Console.WriteLine($"[!] Database timeout for {p.CorrelationId}");
                                var err = Encoding.UTF8.GetBytes("{\"success\":false,\"error\":\"database_timeout\"}");
                                await RelayAsync(sendChannel, receiveChannel, p, err);
                            }
                        }
                    }
                    catch (OperationCanceledException) { }
                    catch (Exception ex) { Console.WriteLine($"[!] Sweeper stopped: {ex.Message}"); }
                });

                Console.WriteLine($"Connection Succeeded (node {connection.Endpoint.HostName}), reply queue {myReplyQueue}");

                await Task.WhenAny(shutdown.Task, Task.Delay(Timeout.Infinite, token));
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                Console.WriteLine($"[!] RabbitMQ error ({ex.GetType().Name}): {ex.Message}");
                await Task.Delay(TimeSpan.FromSeconds(5), token);
            }
            finally
            {
                connCts.Cancel();
            }
        }
    }

    // Returns an error code if the request must be rejected, or null if it may be forwarded.
    // Only fixed codes are returned, so they can't inject text into the reply.
    private static string? Validate(ReadOnlyMemory<byte> body, int maxBytes, HashSet<string> allowed, out string action)
    {
        action = "";

        if (body.IsEmpty)
            return "empty_payload";

        if (body.Length > maxBytes)
            return "payload_too_large";

        try
        {
            using var doc = JsonDocument.Parse(body, JsonOptions);
            var root = doc.RootElement;

            if (root.ValueKind != JsonValueKind.Object)
                return "invalid_json";

            if (!root.TryGetProperty("action", out var actionNode) || actionNode.ValueKind != JsonValueKind.String)
                return "missing_action";

            action = actionNode.GetString() ?? "";

            return allowed.Contains(action) ? null : "action_not_allowed";
        }
        catch (JsonException)
        {
            return "invalid_json";
        }
    }

    // Answers a rejected request directly, then acks it so it isn't redelivered.
    private static async Task RejectAsync(IChannel ch, BasicDeliverEventArgs arg, string error)
    {
        Console.WriteLine($"[!] Rejected request: {error} (corr {arg.BasicProperties.CorrelationId}, {arg.Body.Length} bytes)");

        try
        {
            var replyTo = arg.BasicProperties.ReplyTo;
            if (!string.IsNullOrEmpty(replyTo))
            {
                var props = new BasicProperties
                {
                    CorrelationId = arg.BasicProperties.CorrelationId,
                    ContentType = "application/json"
                };
                var body = Encoding.UTF8.GetBytes($"{{\"success\":false,\"error\":\"{error}\"}}");
                await ch.BasicPublishAsync("", replyTo, false, props, body);
            }
            await ch.BasicAckAsync(arg.DeliveryTag, false);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"[!] Reject reply failed: {ex.Message}");
            try { await ch.BasicNackAsync(arg.DeliveryTag, false, requeue: false); }
            catch { }
        }
    }

    private static async Task RelayAsync(IChannel sendChannel, IChannel receiveChannel, Pending p, ReadOnlyMemory<byte> body)
    {
        try
        {
            var props = new BasicProperties
            {
                CorrelationId = p.CorrelationId,
                ContentType = "application/json"
            };
            await sendChannel.BasicPublishAsync("", p.ReplyTo, true, props, body);
            await receiveChannel.BasicAckAsync(p.DeliveryTag, false);
            Console.WriteLine($"Relayed answer to {p.ReplyTo} ({p.CorrelationId})");
        }
        catch (Exception ex)
        {
            Console.WriteLine($"[!] Relay failed for {p.CorrelationId}: {ex.Message}");
            try { await receiveChannel.BasicNackAsync(p.DeliveryTag, false, requeue: true); }
            catch { }
        }
    }
}