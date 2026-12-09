# Windows-lab entry point: .\jobs.ps1 verify
#   verify   golden-ticket gate (B5), then the full verify
#   golden   golden-ticket gate only (all fixtures must pass)
#   package  packaging ([--target <t>], default: the one universal VSIX); refuses unless every golden fixture passes
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
# CARGO_TARGET_DIR (if set) is honoured by every cargo call and test helper
# (extension/src/testFixtures/sidecarBin.ts); a relative value is made absolute here
# so every child process agrees on it.
if ($env:CARGO_TARGET_DIR -and -not [System.IO.Path]::IsPathRooted($env:CARGO_TARGET_DIR)) { $env:CARGO_TARGET_DIR = Join-Path $PSScriptRoot $env:CARGO_TARGET_DIR }
switch ($args[0]) {
  "golden" { node scripts/golden-gate.mjs; exit $LASTEXITCODE }
  "package" { node scripts/package.mjs @($args | Select-Object -Skip 1); exit $LASTEXITCODE }
  "verify" { node scripts/ensure-deps.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node scripts/golden-gate.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }
}
cargo run --quiet -p jobs-core -- @args
exit $LASTEXITCODE
