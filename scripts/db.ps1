# Start/stop the project-owned local PostgreSQL (port 54329, data in .pgdata).
param([ValidateSet('start','stop')][string]$Action='start')
$pg = 'C:\Program Files\PostgreSQL\17\bin\pg_ctl.exe'
$root = Split-Path $PSScriptRoot -Parent
if ($Action -eq 'start') { Start-Process $pg -ArgumentList '-D',"$root\.pgdata",'-o','"-p 54329"','-l',"$root\.pgdata\server.log",'start' -WindowStyle Hidden }
else { & $pg -D "$root\.pgdata" stop }
