# `exports/` — Verified Public Archive Outputs Only

Only artifacts that satisfy the strict automated export gate (`bun run check:exports`) may be committed under `exports/`:

1. `license_state` is `VERIFIED_OGL` or `VERIFIED_CC` (`allows_derivatives = 1`).
2. `pi_audit_status` is `CLEARED` (no Product Identity, trademarks, or unapproved compatibility claims).
3. For `VERIFIED_OGL`, an immutable verbatim `section15_hash` is recorded in `registry/section15-known.json` and a full copy of OGL 1.0a ships alongside the export.
4. Zero entries from `QUARANTINE_AUDIT`, `PRIVATE_OUTREACH`, or `BLOCKED_LICENSE` (WotC 3.5e/5e/Eberron/Dark Sun, Square Enix, Pathfinder Infinite, Paizo CUP-only) may appear here.
