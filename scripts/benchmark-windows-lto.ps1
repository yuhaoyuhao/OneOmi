$ErrorActionPreference = 'Stop'
$root = (Get-Location).Path
$results = Join-Path $env:RUNNER_TEMP 'oneomi-lto-results'
$manifest = Join-Path $root 'src-tauri/Cargo.toml'
$original = [IO.File]::ReadAllText($manifest)
if (([regex]::Matches($original, '(?m)^lto = true\r?$')).Count -ne 1) {
    throw 'Expected exactly one default release LTO setting'
}

function Build-Installer($phase) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    & npx.cmd --no-install tauri build --ci --bundles nsis -- --timings | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Tauri failed during $phase" }
    $watch.Stop()
    Write-Host "BENCH_BUILD $phase $($watch.Elapsed.TotalSeconds)"
    return $watch.Elapsed.TotalSeconds
}

foreach ($variant in @('fat', 'thin')) {
    $output = New-Item -ItemType Directory -Path (Join-Path $results $variant) -Force
    $env:CARGO_TARGET_DIR = Join-Path $env:RUNNER_TEMP "oneomi-lto-target-$variant"
    if ($variant -eq 'thin') {
        [IO.File]::WriteAllText($manifest, $original.Replace('lto = true', 'lto = "thin"'))
    }

    Write-Host "::group::$variant warmup"
    $warmSeconds = Build-Installer "$variant-warmup"
    $timings = Join-Path $env:CARGO_TARGET_DIR 'cargo-timings/cargo-timing.html'
    Copy-Item $timings (Join-Path $output.FullName 'warmup.html')
    Write-Host '::endgroup::'

    # Keep dependencies from this variant's warmup, rebuild the workspace crate.
    & cargo clean --manifest-path $manifest --release -p oneomi
    if ($LASTEXITCODE -ne 0) { throw 'Could not reset OneOmi build outputs' }
    $bundle = Join-Path $env:CARGO_TARGET_DIR 'release/bundle/nsis'
    if (Test-Path $bundle) { Remove-Item $bundle -Recurse -Force }

    Write-Host "::group::$variant measured"
    $packageSeconds = Build-Installer "$variant-measured"
    Copy-Item $timings (Join-Path $output.FullName 'measured.html')
    $installers = @(Get-ChildItem $bundle -Filter '*-setup.exe')
    if ($installers.Count -ne 1) { throw "Expected one installer for $variant" }
    $installer = $installers[0]
    Copy-Item $installer.FullName $output.FullName
    [ordered]@{
        variant = $variant
        warmupSeconds = $warmSeconds
        packageSeconds = $packageSeconds
        installerBytes = $installer.Length
        sha256 = (Get-FileHash $installer.FullName).Hash
    } | ConvertTo-Json | Set-Content (Join-Path $output.FullName 'build.json')
    Write-Host '::endgroup::'
}

# Each executable comes from its measured installer. Keep startup samples
# separate from package timing and alternate the two binaries.
foreach ($variant in @('fat', 'thin')) {
    $installer = Get-ChildItem (Join-Path $results $variant) -Filter '*-setup.exe'
    $installDir = Join-Path $env:RUNNER_TEMP "oneomi-lto-install-$variant"
    $install = Start-Process $installer.FullName -ArgumentList @('/S', "/D=$installDir") -Wait -PassThru
    if ($install.ExitCode -ne 0 -or !(Test-Path (Join-Path $installDir 'oneomi.exe'))) {
        throw "Installer smoke test failed for $variant (exit $($install.ExitCode))"
    }
}

for ($i = 0; $i -le 5; $i++) {
    $order = if ($i % 2 -eq 0) { @('fat', 'thin') } else { @('thin', 'fat') }
    foreach ($variant in $order) {
        $exe = Join-Path $env:RUNNER_TEMP "oneomi-lto-install-$variant/oneomi.exe"
        $sample = Join-Path $results "$variant/startup-$i.json"
        $env:ONEOMI_HOME = Join-Path $env:RUNNER_TEMP "oneomi-lto-home-$variant-$i"
        $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $env:ONEOMI_HOME 'webview'
        & node (Join-Path $root 'scripts/benchmark-windows-startup.mjs') $exe $sample
        if ($LASTEXITCODE -ne 0) { throw "Startup failed for $variant sample $i" }
    }
}
