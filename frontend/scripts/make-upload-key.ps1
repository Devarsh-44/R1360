# Creates the Play Store upload key and android/key.properties. Run it once:
#   powershell -ExecutionPolicy Bypass -File scripts\make-upload-key.ps1
# You choose the password; it is typed hidden and never printed.
param(
  [string]$AndroidDir = (Join-Path $PSScriptRoot "..\android"),
  [string]$KeyDir = (Join-Path $env:USERPROFILE "RI360-keys"),
  [securestring]$Password
)
$ErrorActionPreference = "Stop"

function ConvertTo-Plain([securestring]$s) { (New-Object System.Net.NetworkCredential("", $s)).Password }

$AndroidDir = (Resolve-Path $AndroidDir).Path
$store = Join-Path $KeyDir "ri360-upload.jks"
$props = Join-Path $AndroidDir "key.properties"
foreach ($f in $store, $props) {
  if (Test-Path $f) { throw "$f already exists. Nothing was changed: replacing an upload key locks you out of updates." }
}

$keytool = @(
  Get-ChildItem "$env:USERPROFILE\.jdks\*\bin\keytool.exe" -ErrorAction SilentlyContinue | ForEach-Object FullName
  "$env:ProgramFiles\Android\Android Studio\jbr\bin\keytool.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $keytool) { throw "keytool.exe not found. Install Android Studio or a JDK first." }

if (-not $Password) {
  Write-Host "Choose a password: 12 or more letters and numbers, no symbols. Save it in your password manager first."
  $Password = Read-Host "Password" -AsSecureString
  $again = Read-Host "Same password again" -AsSecureString
  if ((ConvertTo-Plain $Password) -cne (ConvertTo-Plain $again)) { throw "The passwords don't match. Nothing was created." }
}
$plain = ConvertTo-Plain $Password
if ($plain -cnotmatch '^[A-Za-z0-9]{12,}$') { throw "Use 12 or more letters and numbers, no symbols. Nothing was created." }

New-Item -ItemType Directory -Force $KeyDir | Out-Null
$env:RI360_KEY_PASS = $plain
try {
  # keytool reports progress on stderr, which must not count as a failure here
  $ErrorActionPreference = "Continue"
  & $keytool -genkeypair -keystore $store -storetype PKCS12 -alias upload -keyalg RSA -keysize 2048 -validity 10000 `
    -dname "CN=RI360" -storepass:env RI360_KEY_PASS -keypass:env RI360_KEY_PASS
  $code = $LASTEXITCODE
} finally {
  $ErrorActionPreference = "Stop"
  Remove-Item Env:RI360_KEY_PASS
}
if ($code -ne 0 -or -not (Test-Path $store)) { throw "keytool failed; no key was created." }

$lines = "storeFile=$($store -replace '\\','/')", "storePassword=$plain", "keyAlias=upload", "keyPassword=$plain"
[IO.File]::WriteAllLines($props, $lines)

Write-Host ""
Write-Host "Done. Your upload key: $store"
Write-Host "Now copy that file somewhere off this computer (USB stick or private cloud folder)."
