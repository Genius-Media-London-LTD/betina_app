# End-to-end check of the Genius2Play account and XP endpoints (function g2p).
# Run in your own terminal:  powershell -ExecutionPolicy Bypass -File scripts\g2p-smoke-xp.ps1
# Uses your OWN existing BETina account (its e-mail address). It books one
# daily visit (2 XP) on it and links it as a Genius2Play account; nothing else.
# The key is read from the clipboard (or asked for) and never printed.
$ErrorActionPreference = 'Stop'
$base = 'https://djnmrvhdklpclbrhxxqs.supabase.co/functions/v1/g2p'

$key = (Get-Clipboard -Raw)
if ($key) { $key = $key.Trim() }
if ($key -notmatch '^[0-9a-f]{64}$') {
  $sec = Read-Host 'Server key (input hidden)' -AsSecureString
  $key = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}
$headers = @{ Authorization = "Bearer $key" }
$email = (Read-Host 'E-mail of your own BETina account (must already exist)').Trim()

function Invoke-G2P($method, $path, $body) {
  try {
    if ($body) {
      $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Depth 5 -Compress))
      return Invoke-RestMethod -Method $method -Uri "$base$path" -Headers $headers -ContentType 'application/json' -Body $bytes
    }
    return Invoke-RestMethod -Method $method -Uri "$base$path" -Headers $headers
  } catch {
    $status = [int]$_.Exception.Response.StatusCode
    $text = ''
    try { $text = (New-Object IO.StreamReader($_.Exception.Response.GetResponseStream())).ReadToEnd() } catch {}
    return [pscustomobject]@{ http = $status; raw = $text }
  }
}
function Show($label, $r) { Write-Host ("{0,-40} {1}" -f $label, ($r | ConvertTo-Json -Compress)) }

$acc = Invoke-G2P POST '/accounts/import' @{ email = $email; email_verified = $true }
if ($acc.http -eq 401) { Write-Host 'The key was refused. Copy it again from your password manager and rerun.'; exit 1 }
Show '1 import (expect created false)' ([pscustomobject]@{ has_user_id = [bool]$acc.user_id; created = $acc.created; http = $acc.http; raw = $acc.raw })
if (-not $acc.user_id) { Write-Host 'No account came back, stopping.'; exit 1 }
if ($acc.created) { Write-Host 'ATTENTION: that address had no account, a new one was created. Tell Claude.' -ForegroundColor Yellow }
$id = $acc.user_id

$before = Invoke-G2P GET "/xp?user_id=$id"
Show '2 xp before' $before
$a = Invoke-G2P POST '/xp/events' @{ user_id = $id; event = 'daily_visit' }
Show '3 daily visit (awarded or duplicate)' $a
Show '4 again (expect duplicate)' (Invoke-G2P POST '/xp/events' @{ user_id = $id; event = 'daily_visit' })
Show '5 xp after' (Invoke-G2P GET "/xp?user_id=$id")
Show '6 unknown event (expect 422)' (Invoke-G2P POST '/xp/events' @{ user_id = $id; event = 'free_money' })
Show '7 follow without ref (expect 422)' (Invoke-G2P POST '/xp/events' @{ user_id = $id; event = 'team_followed' })
Show '8 unknown user (expect 404)' (Invoke-G2P POST '/xp/events' @{ user_id = '00000000-0000-4000-8000-000000000000'; event = 'daily_visit' })
Show '9 deletion feed' (Invoke-G2P GET '/accounts/deleted?limit=5')
Write-Host ''
Write-Host 'Done. Tell Claude "ist durch", it reads the result from here.'
