# Exercise the payload of the shipping Setup.exe on a fresh, disposable Windows
# runner only. A developer machine should use npm run desktop:verify instead.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:ACC_RUNNER -ne 'github-hosted' -or
    $env:GITHUB_REF -ne 'refs/heads/desktop-version' -or $PSVersionTable.PSEdition -ne 'Desktop') {
    throw 'Requires the hosted Windows packaging job and Windows PowerShell.'
}

$out = (Resolve-Path (Join-Path $PSScriptRoot '..\..\desktop\out')).Path
$version = (Get-Content (Join-Path $out '..\release.json') -Raw | ConvertFrom-Json).version
$baseName = "ACC-Studio-Desktop-$version-win-x64"
$package = Join-Path $out "$baseName.msi"
$setup = Join-Path $out "$baseName-Setup.exe"
$destination = Join-Path $env:LOCALAPPDATA 'Programs\ACC Studio Desktop'
$profileDir = Join-Path $env:LOCALAPPDATA 'ACC Studio Desktop'
$links = @(
    (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'ACC Studio Desktop.lnk')
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'ACC Studio Desktop.lnk')
)
foreach ($file in (@($destination, $profileDir) + $links)) {
    if (Test-Path -LiteralPath $file) { throw 'Existing installation or user profile on this runner' }
}
$runtime = Join-Path $env:LOCALAPPDATA 'ACC-Desktop-Build\MicrosoftEdgeWebView2RuntimeInstallerX64.exe'
$auth = Get-AuthenticodeSignature -LiteralPath $runtime
if ($auth.Status -ne 'Valid' -or $auth.SignerCertificate.Subject -notlike 'CN=Microsoft Corporation,*') {
    throw 'The runtime was not signed by Microsoft.'
}

# Call the exact install operation in the verified EXE without simulating
# consent in any user session or adding an unattended install switch.
$assembly = [Reflection.Assembly]::LoadFrom($setup)
$entry = $assembly.GetType('AccStudio.Setup.Setup', $true)
$flags = [Reflection.BindingFlags]'NonPublic,Static'
if (-not $entry.GetMethod('HasFramework', $flags).Invoke($null, $null)) { throw '.NET Framework missing' }
$progress = [System.Progress[string]]::new()
Add-Type -Path (Join-Path $PSScriptRoot 'RunnerWindow.cs')
$installed = $false
$app = $null
try {
    $code = $entry.GetMethod('Install', $flags).Invoke($null, [object[]]@($progress, $false))
    if ($code -ne 0) { throw "Setup failed with code $code" }
    $installed = $true
    if (-not $entry.GetMethod('HasWebView', $flags).Invoke($null, $null)) { throw 'WebView2 missing' }
    foreach ($file in $links) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw 'Shortcut missing' }
    }
    $source = Join-Path $out 'ACC Studio'
    $files = Get-ChildItem -LiteralPath $source -Recurse -File
    foreach ($file in $files) {
        $target = Join-Path $destination $file.FullName.Substring($source.Length + 1)
        if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath $target).Hash) {
            throw "Installed file did not match the package: $($file.Name)"
        }
    }
    Write-Output "PASS installed $($files.Count) files, WebView2 and both shortcuts"
    $exe = Join-Path $destination 'ACC Studio.exe'
    $app = Start-Process -FilePath $exe -WorkingDirectory $destination -ArgumentList '--setup' -WindowStyle Hidden -PassThru
    $ready = $false
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Milliseconds 500
        $app.Refresh()
        if ($app.HasExited) { throw "The installed application exited early with code $($app.ExitCode)" }
        if (Test-Path -LiteralPath $profileDir) {
            $views = Get-CimInstance -ClassName Win32_Process -Filter "Name='msedgewebview2.exe' AND ParentProcessId=$($app.Id)"
            if ($views) { $ready = $true; break }
        }
    }
    if (-not $ready) { throw 'The installed app did not start a WebView2 process' }
    Start-Sleep -Seconds 3
    $app.Refresh()
    if ($app.HasExited -or -not $app.Responding) { throw 'The installed app stopped responding' }
    Write-Output 'PASS installed application started its connection screen'
    $marker = Join-Path $profileDir 'keep-on-uninstall.txt'
    [IO.File]::WriteAllText($marker, 'retained')
} finally {
    if ($null -ne $app -and -not $app.HasExited) {
        $requested = $app.CloseMainWindow() -or [RunnerWindow]::Close($app)
        if (-not $requested -or -not $app.WaitForExit(15000) -or $app.ExitCode -ne 0) {
            throw 'The fresh connection screen did not close'
        }
        Write-Output 'PASS installed window closed normally'
    }
    if ($installed) {
        $uninstaller = Start-Process -FilePath (Join-Path ([Environment]::SystemDirectory) 'msiexec.exe') -WindowStyle Hidden -Wait -PassThru -ArgumentList ('/x "' + $package + '" /qn /norestart')
        if ($uninstaller.ExitCode -ne 0) { throw "Removal failed with code $($uninstaller.ExitCode)" }
    }
}
foreach ($file in (@($exe) + $links)) {
    if (Test-Path -LiteralPath $file) { throw 'Uninstall left an executable or shortcut' }
}
if ([IO.File]::ReadAllText($marker) -ne 'retained') { throw 'Uninstall modified user data' }
Write-Output 'PASS uninstall removed the program and shortcuts and retained user data'
