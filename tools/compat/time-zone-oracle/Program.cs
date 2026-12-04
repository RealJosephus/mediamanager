using System.Globalization;
using System.Text.Json;

var samples = JsonSerializer.Deserialize<string[]>(Console.In.ReadToEnd())
    ?? throw new JsonException("Missing date inputs.");
var rows = samples.Select(input =>
{
    var date = JsonSerializer.Deserialize<DateTime>(JsonSerializer.Serialize(input));
    return new
    {
        input,
        ticks = date.Ticks.ToString(CultureInfo.InvariantCulture),
        kind = date.Kind.ToString(),
        utc = date.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture)
    };
});
Console.WriteLine(JsonSerializer.Serialize(new
{
    runtime = Environment.Version.ToString(),
    platform = Environment.OSVersion.ToString(),
    zone = TimeZoneInfo.Local.Id,
    rows
}));
