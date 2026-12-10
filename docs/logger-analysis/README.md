# Logger analysis: diagnostic parameters and polling architecture

This folder holds the analysis done **before** a data logger is built for ZoeWeb.
It is documentation only. No application source file, ECU definition (`assets/`),
diagnostic command, or Web Serial / transport code was changed for the
analysis. Phase 1 later added the headless logger core in `js/logger/` (see
`PHASE1_IMPLEMENTATION.md`), still without touching those files.

| File | What it contains |
|---|---|
| [`DIAGNOSTIC_PARAMETER_INVENTORY.md`](DIAGNOSTIC_PARAMETER_INVENTORY.md) | How many diagnostic parameters exist, grouped by car, ECU, UDS/KWP service and category. Includes the battery and charging shortlist and the parameters that must be checked on a real vehicle. |
| [`POLLING_ARCHITECTURE_ANALYSIS.md`](POLLING_ARCHITECTURE_ANALYSIS.md) | How the poller, ELM327 driver and field decoder work today, and what limits them as a logging engine. |
| [`LOGGER_ARCHITECTURE_PROPOSAL.md`](LOGGER_ARCHITECTURE_PROPOSAL.md) | The recommended logger architecture, implementation phases, risks and the next development task. |
| [`PHASE1_IMPLEMENTATION.md`](PHASE1_IMPLEMENTATION.md) | Phase 1 (headless logger core in `js/logger/`): implementation, test results, limitations and Phase 2 recommendations. |
| [`battery-charging-parameters.csv`](battery-charging-parameters.csv) | 5,719 read-only candidate fields for battery, charging and 12 V/DC-DC analysis, selected by ECU and keywords (all cars). |
| [`inventory-summary.json`](inventory-summary.json) | The counts the inventory document quotes, as generated. |
| [`generate-inventory.mjs`](generate-inventory.mjs) | Reproducible generator. It loads `assets/` with the app's own `js/core/fields.js` parser and has no dependencies. |

Regenerate (from the repository root, Node 18 or later):

```bash
node docs/logger-analysis/generate-inventory.mjs                      # summary + battery/charging CSV
node docs/logger-analysis/generate-inventory.mjs --full /tmp/all.csv  # plus every field (~58k rows, ~10 MB)
```

## Evidence levels used in every document

Each statement is tagged with one of these levels:

| Tag | Meaning |
|---|---|
| **[VERIFIED]** | Checked in this repository: read in source or data, or reproduced by running code here (the generator, syntax checks, the existing build, or the poller against the bundled *demo* transport). |
| **[SOURCE]** | A capability the source code supports, by reading it, but that has **not** been run against a real vehicle. |
| **[ASSUMPTION]** | Engineering judgement or general ELM327/CAN/browser knowledge that this repository does not prove. It must be measured or checked before anyone relies on it. |
| **[RECOMMENDATION]** | A proposal for future work. |

**No vehicle data was collected, used or invented for this analysis.** The only
runtime measurement was taken against `js/device/demo.js`. That transport
*synthesizes* values, so it says nothing about real-bus timing or real values.

## Checks run (all read-only)

| Check | Result |
|---|---|
| `node --check` on every tracked `js/**/*.js`, `sw.js`, `build/build.mjs` | all pass |
| `python3 -m py_compile tools/*.py` | pass (the `__pycache__` folder was removed afterwards) |
| `npm install && node build/build.mjs` (existing build, existing devDependency) | pass: `dist/zoeweb.html` 1.23 MB (gitignored, not committed) |
| Generator over all four car databases | 57,698 field definitions parsed |
| Real `Poller` + `Elm327` against `DemoTransport` for 5 s | 7 SIDs became 5 jobs and 207 jobs ran (see the polling analysis) |

The repository has no unit tests and no linter configuration, so no further
checks were available.
