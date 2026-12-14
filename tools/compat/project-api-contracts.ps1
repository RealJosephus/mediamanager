#Requires -Version 7.4
# Extract declarations only. Use the same immutable input as the native comparison jobs.
$ErrorActionPreference = 'Stop'
$repository = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$reference = Join-Path $repository 'tests/fixtures/jellyfin-reference'
$manifest = Get-Content -Raw -LiteralPath (Join-Path $reference 'jellyfin-source-package.json') | ConvertFrom-Json
$archive = Join-Path $reference $manifest.archive.path
if ((Get-FileHash -LiteralPath $archive).Hash -ne $manifest.archive.sha256) { throw 'Unexpected Jellyfin source digest.' }
$routes = [ordered]@{}
$declarations = @{}
$models = [ordered]@{}
$pending = [System.Collections.Generic.Queue[string]]::new()

function Get-ApiTypeName($node) {
    $value = $node.ToString() -creplace '\s', '' -creplace '(?:\w+\.)+(\w+)', '$1'
    foreach ($match in [regex]::Matches($value, '\w+')) { $pending.Enqueue($match.Value) }
    return $value
}

function Add-ControllerOperations($controller) {
    $prefix = $controller.Identifier.ValueText -replace 'Controller$', ''
    foreach ($attribute in $controller.AttributeLists.Attributes) {
        if ($attribute.Name.ToString() -eq 'Route') {
            $prefix = $attribute.ArgumentList.Arguments[0].Expression.Token.ValueText.Replace('[controller]', $prefix)
        }
    }
    foreach ($method in $controller.Members) {
        if ($method.Kind() -ne 'MethodDeclaration') { continue }
        $actions = @($method.AttributeLists.Attributes | Where-Object { $_ -and $_.Name.ToString() -match '^Http(Get|Head|Post|Put|Delete|Patch)$' })
        if (!$actions.Count) { continue }
        $entry = [ordered]@{}
        $query = [ordered]@{}
        $pathTypes = @{}
        $required = @()
        foreach ($parameter in $method.ParameterList.Parameters) {
            $attributes = $parameter.AttributeLists.ToString()
            if ($attributes -match '\bFromQuery\b') {
                $name = $parameter.Identifier.ValueText
                $query[$name] = Get-ApiTypeName $parameter.Type
                if ($attributes -match '\bRequired\b') { $required += $name }
            } elseif ($attributes -match '\bFromRoute\b') {
                $pathTypes[$parameter.Identifier.ValueText] = Get-ApiTypeName $parameter.Type
            } elseif ($attributes -match '\bFromBody\b') {
                $entry.body = Get-ApiTypeName $parameter.Type
            }
        }
        if ($query.Count) { $entry.query = $query }
        if ($required.Count) { $entry.required = $required }
        $returnType = (Get-ApiTypeName $method.ReturnType) -replace '^Task<(.+)>$', '$1'
        if ($returnType -cmatch '^ActionResult<(.+)>$') { $entry.result = $Matches[1] }
        elseif ($returnType -notin 'ActionResult', 'IActionResult', 'Task', 'void', 'FileResult') { $entry.result = $returnType }
        $attributes = $method.AttributeLists.ToString()
        if ($attributes -match 'ProducesResponseType\(typeof\((\w+)\),\s*StatusCodes.Status200') {
            $entry.result = $Matches[1]
            $pending.Enqueue($Matches[1])
        }
        if ($attributes -match '\bProduces(?:Video|Audio|Image|File)\w*') { $entry.binary = $true }
        $codes = @([regex]::Matches($attributes, 'StatusCodes\.Status(\d{3})') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
        if ($codes.Count) { $entry.status = $codes }
        foreach ($action in $actions) {
            $verb = $action.Name.ToString().Substring(4).ToUpperInvariant()
            $suffix = ''
            if ($action.ArgumentList -and $action.ArgumentList.Arguments.Count) {
                $argument = $action.ArgumentList.Arguments[0]
                if (!$argument.NameEquals) { $suffix = $argument.Expression.Token.ValueText }
            }
            $path = if ($suffix.StartsWith('/')) { $suffix } else { '/' + ("$prefix/$suffix").Trim('/') }
            $key = "$verb " + ($path -replace '\{[^}]+\}', '{}').ToLowerInvariant()
            if ($routes.Contains($key)) {
                if ($key -eq 'POST /users/authenticatebyname' -and !$entry.body) { continue }
                throw "Duplicate operation $key"
            }
            # A single action may declare several routes, each with a different
            # subset or ordering of parameters. Server template names can differ.
            $operation = [ordered]@{}
            foreach ($name in $entry.Keys) { $operation[$name] = $entry[$name] }
            $slots = @([regex]::Matches($path, '\{(\w+)[^}]*\}') | ForEach-Object {
                $pathTypes[$_.Groups[1].Value] ?? 'string'
            })
            if ($slots.Count) { $operation.path = $slots }
            $routes[$key] = $operation
        }
    }
}

$source = [System.IO.Compression.ZipFile]::OpenRead($archive)
try {
    foreach ($file in $source.Entries) {
        if ($file.FullName -notmatch '\.cs$' -or $file.FullName -match '/(tests|benchmarks|Migrations|ModelConfiguration)/') { continue }
        $reader = [System.IO.StreamReader]::new($file.Open())
        try { $root = [Microsoft.CodeAnalysis.CSharp.CSharpSyntaxTree]::ParseText($reader.ReadToEnd()).GetRoot() }
        finally { $reader.Dispose() }
        foreach ($namespace in $root.Members) {
            foreach ($node in $namespace.Members) {
                if ($node.Kind() -notin 'ClassDeclaration', 'EnumDeclaration', 'RecordDeclaration', 'StructDeclaration') { continue }
                if ($node.Modifiers.ToString() -notmatch '\bpublic\b') { continue }
                $name = $node.Identifier.ValueText
                if ($file.FullName -match '/Jellyfin.Api/Controllers/|/Tmdb/Api/TmdbController.cs') {
                    Add-ControllerOperations $node
                } elseif (!$declarations.ContainsKey($name) -or $file.FullName -match '/MediaBrowser.Model/') {
                    $declarations[$name] = $node
                }
            }
        }
    }
} finally { $source.Dispose() }

while ($pending.Count) {
    $name = $pending.Dequeue()
    if (!$declarations.ContainsKey($name) -or $models.Contains($name)) { continue }
    $node = $declarations[$name]
    if ($node.Kind() -eq 'EnumDeclaration') {
        $models[$name] = @{ values = @($node.Members | ForEach-Object { $_.Identifier.ValueText }) }
        continue
    }
    $model = [ordered]@{}
    if ($node.BaseList.Types.Count) { $model.base = Get-ApiTypeName $node.BaseList.Types[0].Type }
    if ($node.TypeParameterList.Parameters.Count) { $model.parameter = $node.TypeParameterList.Parameters[0].Identifier.ValueText }
    $fields = [ordered]@{}
    foreach ($property in $node.Members) {
        if ($property.Kind() -ne 'PropertyDeclaration' -or $property.Modifiers.ToString() -notmatch '\bpublic\b' -or
            $property.Modifiers.ToString() -match '\bstatic\b' -or $property.AttributeLists.ToString() -match '\bJsonIgnore\b') { continue }
        $field = $property.Identifier.ValueText
        if ($property.AttributeLists.ToString() -match 'JsonPropertyName\("([^"]+)"\)') { $field = $Matches[1] }
        $fields[$field] = Get-ApiTypeName $property.Type
    }
    $model.fields = $fields
    $models[$name] = $model
}

if ($routes.Count -lt 428 -or $routes['GET /items'].query.Count -lt 80 -or !$models.BaseItemDto.fields.Id) { throw 'Incomplete API projection.' }
$output = Join-Path $repository 'src/http/resources/jellyfin-contract.json'
$projection = [ordered]@{ sourceSha256 = $manifest.archive.sha256; routes = $routes; models = $models }
$projection | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $output -Encoding utf8NoBOM
Write-Output "Projected $($routes.Count) operations and $($models.Count) types."
