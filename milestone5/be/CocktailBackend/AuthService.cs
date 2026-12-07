using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using BCrypt.Net;

public class AuthService
{
    public record Session(int UserId, string Username, string Role);
    private const string InvalidLogin = "Invalid username or password.";
    private const int MaxPayloadBytes = 32_768;

    private readonly UserStore _userStore;
    private readonly DrinkService _drinks;

    public AuthService(UserStore userStore, DrinkService drinks)
    {
        _userStore = userStore;
        _drinks = drinks;
    }

    public async Task<Session?> GetSessionAsync(string? token)
    {
        if (string.IsNullOrEmpty(token) || token.Length > 128 || InputValidator.HasControlChars(token, allowNewlines: false))
            return null;

        using var dbDoc = JsonDocument.Parse(await _userStore.ValidateSessionAsync(token));
        var db = dbDoc.RootElement;
        if (!IsSuccess(db) || !db.TryGetProperty("user", out var u) || u.ValueKind != JsonValueKind.Object)
            return null;

        if (!u.TryGetProperty("user_id", out var idEl) || !idEl.TryGetInt32(out var userId))
            return null;

        var username = u.TryGetProperty("username", out var nameEl) && nameEl.ValueKind == JsonValueKind.String
            ? nameEl.GetString() ?? ""
            : "";

        var role = u.TryGetProperty("role", out var roleEl) && roleEl.ValueKind == JsonValueKind.String
            ? roleEl.GetString() ?? "user"
            : "user";

        return new Session(userId, username, role);
    }

    public async Task<string> ProcessRequestAsync(string jsonPayload, CancellationToken token)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(jsonPayload) || Encoding.UTF8.GetByteCount(jsonPayload) > MaxPayloadBytes)
                return Error("invalid_input");

            using var doc = JsonDocument.Parse(jsonPayload, new JsonDocumentOptions { MaxDepth = 16 });
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                return Error("invalid_input");

            var action = GetString(root, "action");
            if (string.IsNullOrEmpty(action) || action.Length > 40 || InputValidator.HasControlChars(action, allowNewlines: false))
                return Error("invalid_input");

            if (action is "register" or "login" or "validate" or "logout" or "update_account")
            {
                return action switch
                {
                    "register"       => await RegisterAsync(root),
                    "login"          => await LoginAsync(root),
                    "validate"       => await ValidateAsync(root),
                    "update_account" => await UpdateAccountAsync(root),
                    _                => await LogoutAsync(root),
                };
            }

            Session? session = DrinkService.SkipsSessionLookup(action)
                ? null
                : await GetSessionAsync(GetString(root, "token"));

            return await _drinks.HandleAsync(action, root, session) ?? Error("Unknown action.");
        }
        catch (JsonException)
        {
            return Error("invalid_input");
        }
        catch (ArgumentException)
        {
            return Error("invalid_input");
        }
        catch (Exception ex)
        {
            Console.WriteLine($"[auth] Processing error: {ex.GetType().Name}");
            return Error("authentication_unavailable");
        }
    }

    private async Task<string> UpdateAccountAsync(JsonElement root)
    {
        var session = await GetSessionAsync(GetString(root, "token"));
        if (session is null)
            return Error("not_logged_in");

        var currentPassword = GetString(root, "current_password") ?? "";
        var newUsername = (GetString(root, "new_username") ?? "").Trim();
        var newPassword = GetString(root, "new_password") ?? "";

        if (string.IsNullOrEmpty(currentPassword) || currentPassword.Length > 128 ||
            InputValidator.HasControlChars(currentPassword, allowNewlines: false))
            return Error("Please enter your current password to confirm changes.");

        if (string.IsNullOrEmpty(newUsername) && string.IsNullOrEmpty(newPassword))
            return Error("Enter a new username or a new password.");

        if (!string.IsNullOrEmpty(newUsername) &&
            (newUsername.Length < 2 || newUsername.Length > 50 || InputValidator.HasControlChars(newUsername, allowNewlines: false)))
            return Error("Username must be 2 to 50 valid characters.");

        if (!string.IsNullOrEmpty(newPassword) &&
            (newPassword.Length < 8 || newPassword.Length > 128 || InputValidator.HasControlChars(newPassword, allowNewlines: false)))
            return Error("New password must be 8 to 128 valid characters.");

        using var dbDoc = JsonDocument.Parse(await _userStore.LookupUserAsync(session.Username));
        var db = dbDoc.RootElement;
        if (!IsSuccess(db) || !db.TryGetProperty("user", out var dbUser) ||
            !dbUser.TryGetProperty("password_hash", out var hashEl) || hashEl.ValueKind != JsonValueKind.String)
        {
            return Error("Could not verify account.");
        }

        if (!BCrypt.Net.BCrypt.Verify(currentPassword, hashEl.GetString()!))
            return Error("Current password is incorrect.");

        var payload = new Dictionary<string, object?>
        {
            ["action"] = "update_account",
            ["user_id"] = session.UserId
        };

        if (!string.IsNullOrEmpty(newUsername) && newUsername != session.Username)
            payload["new_username"] = newUsername;

        if (!string.IsNullOrEmpty(newPassword))
            payload["new_password_hash"] = BCrypt.Net.BCrypt.HashPassword(newPassword, workFactor: 12);

        if (!payload.ContainsKey("new_username") && !payload.ContainsKey("new_password_hash"))
            return JsonSerializer.Serialize(new { success = true, username = session.Username, message = "No changes needed." });

        return await _userStore.CallAsync(payload);
    }

    private async Task<string> RegisterAsync(JsonElement root)
    {
        var username = (GetString(root, "username") ?? "").Trim();
        var password = GetString(root, "password") ?? "";
        var email = (GetString(root, "email") ?? "").Trim();

        if (string.IsNullOrWhiteSpace(username) || string.IsNullOrEmpty(password) || string.IsNullOrWhiteSpace(email))
            return Error("Username, email, and password are required.");

        if (username.Length < 2 || username.Length > 50 || InputValidator.HasControlChars(username, allowNewlines: false))
            return Error("Username must be 2 to 50 valid characters.");

        if (!InputValidator.IsValidEmail(email))
            return Error("Please enter a valid email address.");

        if (password.Length < 8 || password.Length > 128 || InputValidator.HasControlChars(password, allowNewlines: false))
            return Error("Password must be 8 to 128 valid characters.");

        var hash = BCrypt.Net.BCrypt.HashPassword(password, workFactor: 12);

        using var dbDoc = JsonDocument.Parse(await _userStore.RegisterUserAsync(username, email, hash));
        var db = dbDoc.RootElement;

        if (!IsSuccess(db))
            return Error(ErrorText(db, "Registration failed."));

        return JsonSerializer.Serialize(new
        {
            success = true,
            user = new { username, email }
        });
    }

    private async Task<string> LoginAsync(JsonElement root)
    {
        var rawUsername = GetString(root, "username");
        var password = GetString(root, "password");

        if (string.IsNullOrWhiteSpace(rawUsername) || string.IsNullOrEmpty(password))
            return Error("Username and password are required.");

        var username = rawUsername.Trim();
        if (username.Length > 50 || password.Length > 128 ||
            InputValidator.HasControlChars(username, allowNewlines: false) ||
            InputValidator.HasControlChars(password, allowNewlines: false))
            return Error("invalid_input");

        using var dbDoc = JsonDocument.Parse(await _userStore.LookupUserAsync(username));
        var db = dbDoc.RootElement;

        if (!IsSuccess(db))
        {
            if (ErrorText(db, "") == "database_timeout")
                return Error("database_timeout");
            return Error(InvalidLogin);
        }

        if (!db.TryGetProperty("user", out var dbUser) || dbUser.ValueKind != JsonValueKind.Object)
            return Error("authentication_unavailable");

        if (dbUser.TryGetProperty("is_active", out var active) && active.ValueKind == JsonValueKind.False)
            return Error(InvalidLogin);

        // Enforce DB-tracked brute-force lockout before running BCrypt
        if (dbUser.TryGetProperty("locked_until", out var lockedEl) &&
            lockedEl.ValueKind == JsonValueKind.String &&
            DateTime.TryParse(
                lockedEl.GetString(),
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                out var lockedUntil) &&
            lockedUntil > DateTime.UtcNow)
        {
            return Error("Account is temporarily locked due to too many failed attempts. Please try again later.");
        }

        if (!dbUser.TryGetProperty("password_hash", out var hashEl) || hashEl.ValueKind != JsonValueKind.String ||
            !dbUser.TryGetProperty("user_id", out var idEl) || !idEl.TryGetInt32(out var userId))
        {
            Console.WriteLine("[auth] DB login reply missing fields. Got: " +
                string.Join(", ", dbUser.EnumerateObject().Select(p => p.Name)));
            return Error("authentication_unavailable");
        }

        var storedHash = hashEl.GetString()!;
        var isValid = BCrypt.Net.BCrypt.Verify(password, storedHash);

        _ = _userStore.SendLoginResultAsync(userId, isValid);

        if (!isValid)
            return Error(InvalidLogin);

        var dbUsername = dbUser.TryGetProperty("username", out var u) && u.ValueKind == JsonValueKind.String
            ? u.GetString()!
            : username;

        var tokenBytes = new byte[32];
        RandomNumberGenerator.Fill(tokenBytes);
        var sessionToken = Convert.ToHexString(tokenBytes);

        using var sessDoc = JsonDocument.Parse(await _userStore.CreateSessionAsync(userId, sessionToken));
        if (!IsSuccess(sessDoc.RootElement))
            return Error("authentication_unavailable");

        return JsonSerializer.Serialize(new
        {
            success = true,
            token = sessionToken,
            user = new { username = dbUsername }
        });
    }

    private async Task<string> ValidateAsync(JsonElement root)
    {
        var token = GetString(root, "token");
        var s = await GetSessionAsync(token);
        if (s != null)
            return JsonSerializer.Serialize(new { success = true, user = new { username = s.Username, role = s.Role } });

        return JsonSerializer.Serialize(new { success = false });
    }

    private async Task<string> LogoutAsync(JsonElement root)
    {
        var token = GetString(root, "token");
        if (!string.IsNullOrEmpty(token) && token.Length <= 128 && !InputValidator.HasControlChars(token, allowNewlines: false))
            await _userStore.DeleteSessionAsync(token);

        return JsonSerializer.Serialize(new { success = true });
    }

    private static string? GetString(JsonElement root, string name) =>
        root.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.String ? el.GetString() : null;

    private static bool IsSuccess(JsonElement json) =>
        json.TryGetProperty("success", out var s) && s.ValueKind == JsonValueKind.True;

    private static string ErrorText(JsonElement json, string fallback) =>
        json.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String ? e.GetString()! : fallback;

    private static string Error(string message) =>
        JsonSerializer.Serialize(new { success = false, error = message });
}

internal static class InputValidator
{
    private static readonly Regex EmailRegex = new(@"^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,}$", RegexOptions.Compiled);

    public static bool HasControlChars(string value, bool allowNewlines)
    {
        foreach (var ch in value)
        {
            if (ch == '\0' || ch == '\u007F') return true;
            if (ch < 0x20)
            {
                if (allowNewlines && (ch == '\n' || ch == '\r' || ch == '\t')) continue;
                return true;
            }
        }
        return false;
    }

    public static bool IsValidEmail(string email) =>
        email.Length <= 254 && !HasControlChars(email, allowNewlines: false) && EmailRegex.IsMatch(email);

    public static bool TryValidateHttpsUrl(string? raw, out string cleaned)
    {
        cleaned = "";
        if (string.IsNullOrWhiteSpace(raw)) return true;
        var trimmed = raw.Trim();
        if (trimmed.Length > 255 || HasControlChars(trimmed, allowNewlines: false)) return false;
        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var uri)) return false;
        if (uri.Scheme != Uri.UriSchemeHttps) return false;
        cleaned = uri.AbsoluteUri;
        return cleaned.Length <= 255;
    }
}