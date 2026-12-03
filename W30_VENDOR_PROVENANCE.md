# W30 vendor asset provenance (2026-12-03)
Authentic upstream assets replacing unverifiable binaries found in R2 verification.
- swagger-ui-dist 5.36.0 (npm): swagger-ui.css sha256 7eb9f5a125e4bc9b3f0b71869b66d1a3d7c501f972f53d44ef91c2ae6c5bda5e; swagger-ui-bundle.js sha256 b164c5a22535e40dae08c00271674a67e437ec195098c55fcedf8ffac7ac3c88
- @mediapipe/tasks-vision 0.10.35 (npm, matches package.json ^0.10.35): vision_wasm_internal.js sha256 e7fd9858e8e8f221d9b96eddc11f8e077f263e0b7bbd79d3cbe882b134274f8c; vision_wasm_internal.wasm sha256 6a5c64584c2ab61c763b6e204afbdbc7ce1caf7f5216187322bca8df94f646bc
- go.sum golang.org/x/crypto v0.31.0 hashes cross-verified vs sum.golang.org lookup + two independent public go.sum files.
- All GitHub Actions pins re-resolved from upstream tag refs via GitHub API (14 fabricated SHAs replaced).
