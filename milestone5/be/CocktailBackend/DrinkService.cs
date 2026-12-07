using System.Text.Json;
using static AuthService;

public class DrinkService
{
    private enum FieldKind { String, MultilineString, Int, Bool, HttpsUrl, StringList, IngredientList }
    private sealed record FieldSpec(string Name, FieldKind Kind, int MaxLen = 0, int MinVal = 0, int MaxVal = 0);
    private sealed record Route(string DbAction, bool RequiresLogin, FieldSpec[] Fields);

    private static readonly Dictionary<string, Route> Routes = new()
    {
        ["user_drinks"] = new("user_drinks", false, new[]
        {
            new FieldSpec("username", FieldKind.String, MaxLen: 50),
        }),
        ["recipe_update"] = new("update_recipe", true, new[]
        {
            new FieldSpec("drink_id", FieldKind.Int, MinVal: 1, MaxVal: 10_000_000),
            new FieldSpec("name", FieldKind.String, MaxLen: 100),
            new FieldSpec("category", FieldKind.String, MaxLen: 60),
            new FieldSpec("glass", FieldKind.String, MaxLen: 60),
            new FieldSpec("instructions", FieldKind.MultilineString, MaxLen: 2000),
            new FieldSpec("thumb_url", FieldKind.HttpsUrl, MaxLen: 255),
            new FieldSpec("ingredients", FieldKind.IngredientList, MaxLen: 100, MaxVal: 15),
        }),
        ["recipe_delete"] = new("delete_recipe", true, new[]
        {
            new FieldSpec("drink_id", FieldKind.Int, MinVal: 1, MaxVal: 10_000_000),
        }),
        ["admin_dashboard"] = new("admin_dashboard", true, Array.Empty<FieldSpec>()),
        ["account_delete"] = new("delete_user", true, new[]
        {
            new FieldSpec("target_username", FieldKind.String, MaxLen: 50),
        }),
        // public (a logged-in user additionally sees their own pending recipes on drinks_list / drink_get)
        ["drinks_list"] = new("list_drinks", false, new[]
        {
            new FieldSpec("q", FieldKind.String, MaxLen: 60),
            new FieldSpec("category", FieldKind.String, MaxLen: 60),
            new FieldSpec("tag", FieldKind.String, MaxLen: 30),
            new FieldSpec("limit", FieldKind.Int, MinVal: 1, MaxVal: 100),
            new FieldSpec("offset", FieldKind.Int, MinVal: 0, MaxVal: 10000),
        }),
        ["drink_get"] = new("get_drink", false, new[]
        {
            new FieldSpec("drink_id", FieldKind.Int, MinVal: 1, MaxVal: 10_000_000),
        }),
        ["categories"] = new("list_categories", false, Array.Empty<FieldSpec>()),
        ["drinks_random"] = new("random_drinks", false, new[]
        {
            new FieldSpec("limit", FieldKind.Int, MinVal: 1, MaxVal: 24),
            new FieldSpec("with_image", FieldKind.Bool),
        }),
        ["suggest_drinks"] = new("suggest_drinks", false, new[]
        {
            new FieldSpec("q", FieldKind.String, MaxLen: 60),
        }),
        ["suggest_ingredients"] = new("suggest_ingredients", false, new[]
        {
            new FieldSpec("q", FieldKind.String, MaxLen: 100),
        }),

        // pantry (bar-shelf inventory) CRUD
        ["pantry_list"] = new("pantry_list", true, Array.Empty<FieldSpec>()),
        ["pantry_add"] = new("pantry_add", true, new[]
        {
            new FieldSpec("ingredient", FieldKind.String, MaxLen: 100),
            new FieldSpec("quantity", FieldKind.String, MaxLen: 40),
        }),
        ["pantry_update"] = new("pantry_update", true, new[]
        {
            new FieldSpec("ingredient", FieldKind.String, MaxLen: 100),
            new FieldSpec("quantity", FieldKind.String, MaxLen: 40),
        }),
        ["pantry_remove"] = new("pantry_remove", true, new[]
        {
            new FieldSpec("ingredient", FieldKind.String, MaxLen: 100),
        }),

        // matching, custom recipes, reviews
        ["recipes_match"] = new("match_recipes", true, new[]
        {
            new FieldSpec("ingredients", FieldKind.StringList, MaxLen: 100, MaxVal: 50),
            new FieldSpec("limit", FieldKind.Int, MinVal: 1, MaxVal: 50),
        }),
        ["recipe_submit"] = new("submit_recipe", true, new[]
        {
            new FieldSpec("name", FieldKind.String, MaxLen: 100),
            new FieldSpec("category", FieldKind.String, MaxLen: 60),
            new FieldSpec("glass", FieldKind.String, MaxLen: 60),
            new FieldSpec("instructions", FieldKind.MultilineString, MaxLen: 2000),
            new FieldSpec("thumb_url", FieldKind.HttpsUrl, MaxLen: 255),
            new FieldSpec("ingredients", FieldKind.IngredientList, MaxLen: 100, MaxVal: 15),
        }),
        ["review_submit"] = new("submit_review", true, new[]
        {
            new FieldSpec("drink_id", FieldKind.Int, MinVal: 1, MaxVal: 10_000_000),
            new FieldSpec("rating", FieldKind.Int, MinVal: 1, MaxVal: 5),
            new FieldSpec("comment", FieldKind.MultilineString, MaxLen: 1000),
        }),
        ["review_delete"] = new("delete_review", true, new[]
        {
            new FieldSpec("drink_id", FieldKind.Int, MinVal: 1, MaxVal: 10_000_000),
        }),
    };

    private readonly UserStore _store;

    public DrinkService(UserStore store) => _store = store;

    public static bool SkipsSessionLookup(string? action) =>
        action is "drinks_random" or "suggest_drinks" or "suggest_ingredients" or "categories";

    public async Task<string?> HandleAsync(string? action, JsonElement root, Session? session)
    {
        if (action is null || !Routes.TryGetValue(action, out var route)) return null;

        if (route.RequiresLogin && session is null)
            return Error("not_logged_in");

        var forward = new Dictionary<string, object?> { ["action"] = route.DbAction };

        foreach (var spec in route.Fields)
        {
            if (!root.TryGetProperty(spec.Name, out var value) || value.ValueKind == JsonValueKind.Null)
                continue;

            if (!TrySanitizeField(spec, value, out var cleanVal, out var err))
                return Error(err);

            forward[spec.Name] = cleanVal;
        }

        if (session is not null) forward["user_id"] = session.UserId;

        return await _store.CallAsync(forward);
    }

    private static bool TrySanitizeField(FieldSpec spec, JsonElement el, out object? result, out string error)
    {
        result = null;
        error = "invalid_input";

        switch (spec.Kind)
        {
            case FieldKind.String:
            case FieldKind.MultilineString:
            {
                if (el.ValueKind != JsonValueKind.String) return false;
                var raw = el.GetString() ?? "";
                bool allowNewlines = spec.Kind == FieldKind.MultilineString;
                if (raw.Length > spec.MaxLen || InputValidator.HasControlChars(raw, allowNewlines))
                    return false;
                result = raw.Trim();
                return true;
            }
            case FieldKind.HttpsUrl:
            {
                if (el.ValueKind != JsonValueKind.String) return false;
                if (!InputValidator.TryValidateHttpsUrl(el.GetString(), out var safeUrl))
                {
                    error = "Image URL must start with https://.";
                    return false;
                }
                result = safeUrl;
                return true;
            }
            case FieldKind.Int:
            {
                if (el.ValueKind != JsonValueKind.Number || !el.TryGetInt32(out var num))
                    return false;
                if (num < spec.MinVal || num > spec.MaxVal)
                    return false;
                result = num;
                return true;
            }
            case FieldKind.Bool:
            {
                if (el.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    return false;
                result = el.GetBoolean();
                return true;
            }
            case FieldKind.StringList:
            {
                if (el.ValueKind != JsonValueKind.Array) return false;
                var list = new List<string>();
                foreach (var item in el.EnumerateArray())
                {
                    if (list.Count >= spec.MaxVal) return false;
                    if (item.ValueKind != JsonValueKind.String) return false;
                    var s = (item.GetString() ?? "").Trim();
                    if (s.Length > spec.MaxLen || InputValidator.HasControlChars(s, allowNewlines: false))
                        return false;
                    if (s.Length > 0) list.Add(s);
                }
                result = list;
                return true;
            }
            case FieldKind.IngredientList:
            {
                if (el.ValueKind != JsonValueKind.Array) return false;
                var list = new List<object>();
                foreach (var item in el.EnumerateArray())
                {
                    if (list.Count >= spec.MaxVal) return false;
                    if (item.ValueKind != JsonValueKind.Object) return false;

                    var name = item.TryGetProperty("name", out var nEl) && nEl.ValueKind == JsonValueKind.String
                        ? (nEl.GetString() ?? "").Trim() : "";
                    var measure = item.TryGetProperty("measure", out var mEl) && mEl.ValueKind == JsonValueKind.String
                        ? (mEl.GetString() ?? "").Trim() : "";

                    if (string.IsNullOrEmpty(name) || name.Length > spec.MaxLen || measure.Length > 60)
                        return false;
                    if (InputValidator.HasControlChars(name, allowNewlines: false) ||
                        InputValidator.HasControlChars(measure, allowNewlines: false))
                        return false;

                    list.Add(new { name, measure });
                }
                result = list;
                return true;
            }
            default:
                return false;
        }
    }

    private static string Error(string message) =>
        JsonSerializer.Serialize(new { success = false, error = message });
}