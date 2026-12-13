# Creates secrets\db_password.txt and secrets\jwt_secret.txt with random values.
# Existing files are NOT overwritten (a database keeps the password it was created with).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dir = Join-Path $root 'secrets'
New-Item -ItemType Directory -Force $dir | Out-Null
function New-RandomSecret {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    ([Convert]::ToBase64String($bytes) -replace '[/+=]', '').Substring(0, 32)
}
foreach ($name in 'db_password', 'jwt_secret') {
    $file = Join-Path $dir "$name.txt"
    if (Test-Path $file) { Write-Host "secrets\$name.txt already exists - keeping it" }
    else {
        [System.IO.File]::WriteAllText($file, (New-RandomSecret))
        Write-Host "created secrets\$name.txt"
    }
}
