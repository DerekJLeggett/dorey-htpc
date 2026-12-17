# Run the Schedules Direct capture on Windows under Strawberry Perl, the way
# the rest of TheDorey expects it:
#
#   1. The app reads %USERPROFILE%\.xmltv\SchedulesDirect.DB
#      (sd_epg.rs resolves ~ to USERPROFILE when HOME is unset — the dir
#      Strawberry Perl writes ~/.xmltv into, matching the server's
#      ~/.xmltv convention).
#   2. Configure once, then grab nightly:
#         pwsh/powershell -File scripts\sd-grab-windows.ps1 -Configure
#         powershell -File scripts\sd-grab-windows.ps1 -InstallSchedule
#   3. "Re-run the grab to refresh" — the About page capture panel mirrors
#      the latest `downloaded` stamp of the DB.
#
# The server-side equivalent is maintenance/crontab.txt:
#   30 12 * * * /usr/bin/tv_grab_zz_sdjson_sqlite --quiet > /dev/null 2>&1
# ...with the same .conf under %USERPROFILE%\.xmltv.
param(
    [switch]$Configure,        # interactive first-run: choose lineups + credentials
    [switch]$InstallSchedule,  # create a nightly 04:00 Task Scheduler job
    [switch]$UninstallSchedule,
    [string]$Grabber = "",     # override; default = tv_grab_zz_sdjson_sqlite(.bat) on PATH
    [string]$ConfDir = "$env:USERPROFILE\.xmltv"
)
$ErrorActionPreference = "Stop"

# --- locate the grabber ------------------------------------------------------
function FindXmltvGrabber {
    param([string]$Preferred)
    if ($Preferred -and (Test-Path $Preferred)) { return $Preferred }
    $cmd = Get-Command tv_grab_zz_sdjson_sqlite -ErrorAction SilentlyContinue
    if ($cmd -and (Test-Path $cmd.Source)) { return $cmd.Source }

    # Strawberry install layout: xmltv drops .bat shims into perl\bin.
    $candidates = @( "C:\Strawberry\perl\bin\tv_grab_zz_sdjson_sqlite.bat", "C:\Strawberry\perl\site\bin\tv_grab_zz_sdjson_sqlite.bat", "C:\Strawberry\perl\bin\tv_grab_zz_sdjson_sqlite.pl" )
    foreach ($candidate in $candidates) {
        if (Test-Path $candidate) { return $candidate }
    }
    throw @'
tv_grab_zz_sdjson_sqlite not found. Install XMLTV under Strawberry Perl:
    cpan App::cpanminus; cpanm XMLTV   (or grab the XMLTV Windows zip and
unblock tv_grab_zz_sdjson_sqlite.bat). Then re-run with -Grabber "path".
'@
}

# --- which perl runs it -------------------------------------------------------
# .bat shims invoke perl themselves. For .pl sources pass them via perl
# explicitly so Strawberry's perl.exe is used even when it isn't on PATH.
function InvokeXmltv {
    param([string]$Tool, [string[]]$ToolArgs)
    if ($Tool -match '\.bat$|\.cmd$') {
        & $Tool @ToolArgs
    } else {
        $perl = Join-Path (Split-Path $Tool -Parent) "perl.exe"
        if (-not (Test-Path $perl)) { $perl = "C:\Strawberry\perl\bin\perl.exe" }
        & $perl $Tool @ToolArgs
    }
    return $LASTEXITCODE
}

# --- xmltv capture dir --------------------------------------------------------
if (-not (Test-Path $ConfDir)) {
    New-Item -ItemType Directory -Path $ConfDir -Force | Out-Null
    Write-Host "created xmltv capture dir: $ConfDir"
}

# --- nightly Task Scheduler entry --------------------------------------------
$SchedName = "TheDorey Schedules Direct grab"
if ($UninstallSchedule) {
    Unregister-ScheduledTask -TaskName $SchedName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "scheduled task '$SchedName' removed."
    exit 0
}

if ($Configure) {
    $grab = FindXmltvGrabber $Grabber
    Write-Host "interactive configure — credentials and lineups land in $ConfDir"
    InvokeXmltv -Tool $grab -ToolArgs @("--configure") | Out-Host
    exit $LASTEXITCODE
}

if ($InstallSchedule) {
    $self = $MyInvocation.MyCommand.Path
    $action = New-ScheduledTaskAction -Execute "powershell.exe" `
        -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$self`""
    $trigger = New-ScheduledTaskTrigger -Daily -At 04:00
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable   # missed runs catch up (Persistent-cron semantics)
    Register-ScheduledTask -TaskName $SchedName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
    Write-Host "scheduled '$SchedName' nightly at 04:00 (missed runs catch up)."
    exit 0
}

# --- the nightly grab itself ---------------------------------------------------
$confFile = Join-Path $ConfDir "tv_grab_zz_sdjson_sqlite.conf"
if (-not (Test-Path $confFile)) {
    Write-Warning "no $confFile — run once with -Configure to pick lineups (Schedules Direct credentials)."
    exit 1
}
$grab = FindXmltvGrabber $Grabber
Write-Host "grabbing → $ConfDir\SchedulesDirect.DB"
InvokeXmltv -Tool $grab -ToolArgs @("--quiet")
exit $LASTEXITCODE
