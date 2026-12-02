# End-to-end check of the Genius2Play Telegram endpoints (function g2p).
# Run in your own terminal:  powershell -ExecutionPolicy Bypass -File scripts\g2p-smoke.ps1
# The key is read from the clipboard (or asked for) and never printed.
$ErrorActionPreference = 'Stop'
$base = 'https://djnmrvhdklpclbrhxxqs.supabase.co/functions/v1/g2p'
$user = 'smoke-test-dejan'

$key = (Get-Clipboard -Raw)
if ($key) { $key = $key.Trim() }
if ($key -notmatch '^[0-9a-f]{64}$') {
  $sec = Read-Host 'Server key (input hidden)' -AsSecureString
  $key = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}
$headers = @{ Authorization = "Bearer $key" }

function Invoke-G2P($method, $path, $body, $idem) {
  $h = $headers.Clone()
  if ($idem) { $h['Idempotency-Key'] = $idem }
  try {
    if ($body) {
      $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Depth 5 -Compress))
      return Invoke-RestMethod -Method $method -Uri "$base$path" -Headers $h -ContentType 'application/json' -Body $bytes
    }
    return Invoke-RestMethod -Method $method -Uri "$base$path" -Headers $h
  } catch {
    $status = [int]$_.Exception.Response.StatusCode
    $text = ''
    try { $text = (New-Object IO.StreamReader($_.Exception.Response.GetResponseStream())).ReadToEnd() } catch {}
    return [pscustomobject]@{ http = $status; raw = $text }
  }
}
function Show($label, $r) { Write-Host ("{0,-34} {1}" -f $label, ($r | ConvertTo-Json -Compress)) }

$r = Invoke-G2P GET "/telegram/link?user_ref=$user"
Show '1 status before' $r
if ($r.http -eq 401) { Write-Host 'The key was refused. Copy it again from your password manager and rerun.'; exit 1 }

$r = Invoke-G2P POST '/telegram/send' @{ user_ref = $user; text = 'test' } "smoke-$(Get-Date -Format yyyyMMddHHmmss)-a"
Show '2 send before linking (expect 404)' $r

$code = Invoke-G2P POST '/telegram/link-code' @{ user_ref = $user }
Show '3 link code' ([pscustomobject]@{ expires_at = $code.expires_at; has_url = [bool]$code.url })
Write-Host ''
Write-Host 'Open this link on a phone or PC with Telegram and press START (answer the 18+ question if she asks):'
Write-Host $code.url -ForegroundColor Green
Write-Host ''

$linked = $null
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Seconds 3
  $linked = Invoke-G2P GET "/telegram/link?user_ref=$user"
  if ($linked.linked -and $linked.deliverable) { break }
  if ($linked.linked -and $i % 5 -eq 0) { Write-Host "   linked, waiting: $($linked.reason)" }
}
Show '4 status after' $linked
if (-not ($linked.linked -and $linked.deliverable)) { Write-Host 'Not linked within 3 minutes. Nothing was sent.'; exit 1 }

$idem = "smoke-$(Get-Date -Format yyyyMMddHHmmss)-b"
$alert = @{ user_ref = $user; text = 'Test alert from Genius2Play: kick-off in 15 minutes.'; button = @{ text = 'Open Genius2Play'; url = 'https://www.genius2play.com/en/matches/today' } }
Show '5 send (expect delivered)' (Invoke-G2P POST '/telegram/send' $alert $idem)
Show '6 same key again (expect duplicate)' (Invoke-G2P POST '/telegram/send' $alert $idem)
Show '7 foreign button (expect 422)' (Invoke-G2P POST '/telegram/send' @{ user_ref = $user; text = 'x'; button = @{ text = 'x'; url = 'https://example.com' } } "$idem-c")

$answer = Read-Host 'Did the alert with the button arrive in Telegram? Press Enter to remove the test link'
Show '8 disconnect' (Invoke-G2P DELETE "/telegram/link?user_ref=$user")
Show '9 send after disconnect (expect 404)' (Invoke-G2P POST '/telegram/send' @{ user_ref = $user; text = 'test' } "$idem-d")
