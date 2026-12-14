# Phase A baseline note

Recorded at the start of Android Phase A work (2026-12-10).

| Item | Value |
|---|---|
| `main` | `cf167b0` (merge of PR #2) |
| PR #1 — Logger Phase 1 | merged 2026-12-10 06:30 UTC, head `54276ab`, merge `cda37fb` |
| PR #2 — Logger Phase 2 | merged 2026-12-10 06:34 UTC, head `943d28b`, merge `cf167b0` |
| Phase A started from | `d15a630` on `claude/nifty-goldberg-cpm9yw` = `main` `cf167b0` + docs only (`CLAUDE.md`, `docs/ANDROID_PHASES_BCD.md`) |

Nothing on `main` or the PR branches was merged, rebased or pushed by this work.

# Phase B baseline note

Recorded at the start of Android Phase B work (2026-12-10).

| Item | Value |
|---|---|
| `main` | `cf167b0` (unchanged since Phase A started) |
| PR #3 — Android Phase A | open, not merged; head `26e1efc` on `claude/nifty-goldberg-cpm9yw` |
| Phase A device status | T01–T15 PASS on Xiaomi 14T Pro (physical); API 29 emulator NOT TESTED (owner runs them in parallel) |
| Phase B started from | `26e1efc` on new branch `claude/android-phase-b` |

Phase B is stacked on PR #3. Review and merge PR #3 first; the Phase B PR targets
`main` after that (or `claude/nifty-goldberg-cpm9yw` while PR #3 is open).

## Phase C baseline (2026-12-14)
- `main` at `b1b929d`: PR #3 (Phase A, head `26e1efc`, merge `14aa2b1`) and PR #4 (Phase B, head `855242b`, merge `b1b929d`) are merged.
- Phase C starts from `b1b929d` on the session branch `claude/nifty-goldberg-cpm9yw`, fast-forwarded to `main`.
- Open PRs: none.
