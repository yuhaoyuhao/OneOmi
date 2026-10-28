# OneOmi 1.7.0 release

- [x] Read the Principles section of poteto-mode.
- [x] Phase A: Frame. Target is a runnable 1.7.0 app, a checked DMG, and a recoverable replacement of the installed 1.6.6 app.
- [x] Phase B: Design the workflow. Ground all version owners and verify the existing 1.7.0 implementation before packaging.
- [x] Phase C: Run the loop. Align version metadata, test the source, build and verify the bundle, back up and replace the installed app, then launch it.
- [x] Phase D: Keep the audit trail. Record the version decision, each verification gate, and the install result.
- [x] Phase E: Verify and hand back. Read the installed Info.plist and CLI version, compare the installed bundle to the release build, and report any remaining limitation.

Frame: Seven source version values, three bundle values, one local app replacement, and one DMG. Rigor is medium because the installed app is replaced. The unchanged 1.6.6 app is kept as an exact backup for rollback. The release is done only if the source, built app, installed app, CLI and MCP all report 1.7.0 and the installed window runs.

Throughput checkpoint:

- Blocking first steps. Confirm that 1.7.0 is already the intended source release and audit all version owners before editing.
- Independent workstreams. Read-only version tracing may run alongside the source inspection. Shared version files and app installation stay serial.
- Shared mutable state. Only one writer changes version files and the installed app. The release build must finish before the installed app is touched.
- Smallest safe decomposition. One version alignment, one test gate, one bundle gate, and one reversible install gate suffice. A code-writing fan-out would duplicate work in this checkout without Git isolation.

Release steps:

- [x] Read every version owner and run the pre-release source test suite. The current mixed-version source still passed, which exposed a missing release gate.
- [x] Add a version contract check and prove it rejects the current mismatch.
- [x] Align lockfiles, CLI, MCP and selftest to 1.7.0; rerun the version contract and relevant tests.
- [x] Build the signed local app and DMG; inspect the actual bundle versions and resources.
- [x] Back up the installed 1.6.6 app, replace it, and verify a live 1.7.0 window.
