# Stock adviser / local ML task handoff

**Read this first when reopening the task.** This is the durable continuation brief for the user's multi-wave request to build a reliable local machine-learning stock adviser. The task is ongoing; this document is not a completion or deployment approval.

## User's main goal

Build and train a full, carefully validated machine-learning / deep-learning stock adviser locally on this device. It should use eligible data to help identify attractive stocks and should work in reality, not just pass synthetic demos. The user is concerned that existing ratings rarely exceed 50 and wants the rating/model investigated and corrected if there is a real defect.

The rating issue must be evaluated from its scoring definition and actual evidence. The current fixed-denominator score is an evidence grade from 0–100, **not** a calibrated probability of success. Missing or unsupported evidence must not be filled in with invented values. **Decision by the user, 2026-12-18:** the old fixed denominator (missing = 0) is replaced by coverage-based rating. A component with no source leaves the denominator; below 60% data coverage no score is shown ("insufficient"); 60–80% is "partial" and ranks after fuller stocks; 80%+ is "rated". Catalysts count only with a source-reviewed material event (lib/rating-status.ts, spec `2.2.0-sector-models`). Do not tune the displayed distribution just to force scores above 50. Diagnose whether low scores come from scoring logic, missing feature coverage, or data quality, and validate any change against independently reviewed evidence and historical replay.

The user expects an end-to-end outcome: research and a detailed plan, sensible waves/parts, implementation, data and legal-rights management, local training, rigorous validation, and an explicit readiness decision. They have asked for free-only tools/data/APIs/repositories where possible and no deployment until the model is demonstrably complete and performs well under honest evaluation. “High success rate” must be defined and measured against baselines with uncertainty; never promise or invent it.

## How to work with the user

- Preserve the task objective across sessions. Continue the work; do not make the user repeatedly restate the goal or ask whether to continue.
- Break the work into waves with concrete parts. Complete the authorized part, inspect outputs, and test it before starting the next. Keep a short progress record in the plan and this handoff when the verified state changes materially.
- Do not stop at planning, explanation, or a partial “good enough” result. When a problem appears, inspect it, identify root cause, fix it when possible, and retest. Investigate free alternatives when a source or technology is blocked. Continue independent work while resolving a blocker.
- Ask only for genuinely missing information that cannot be inferred or established. Do not ask for permission for routine, reversible local edits, audits, research, or tests already authorized by the user.
- Use agents for independent research/review/coding slices when they improve progress. Assign bounded tasks, avoid concurrent edits to the same files, track agent status, inspect all findings, and verify changes/tests yourself.
- Give concise ongoing updates during long work. Every user-facing answer must end with exactly these two clearly labeled sections: **What I did** and **What I need to do next**.

## Non-negotiable technical and data rules

- Train locally. Do not deploy until the user asks after readiness is demonstrated.
- Use only sources whose technical data contract and relevant rights permit the intended collection, retention, ML training, derived output, and use. “Free” is not itself a license. Recheck changing terms with primary provider sources before acquisition; retain source, exact artifact, date, hash, and review evidence.
- Enforce point-in-time availability, permanent security identity, issuer identity, corporate actions, dividends, delisted/bankrupt outcomes and terminal shareholder proceeds, benchmark comparability, and empirical transaction costs. Treat ambiguous records as excluded or unresolved, never as survivorship-safe by assumption.
- Keep signal/outcome maturity purges, issuer separation, chronological splits, untouched final-test access ledger, and uncertainty estimates. Never use final-test results for tuning. Synthetic fixtures prove mechanics only; they do not establish market performance or authorize a model.
- Keep probability calibration separate from a 0–100 rating. Do not present uncalibrated sigmoid scores as probabilities or claim a success rate without a defensible evaluation.
- Do not widen data/resource limits while the full learner still uses in-memory arrays and exact parity has not been proven at scale.
- User allows free libraries, MCPs, GitHub projects, and APIs, but review repository code license separately from data-provider rights and technical suitability. Previously reviewed suggested GitHub repositories did not provide a validated, rights-cleared stock-return data/model pair.
- Do not disclose or copy account credentials, email addresses, API keys, or other secrets into project docs or this handoff.

## Current verified state (2026-11-07)

Workspace: `/Users/yousef/Desktop/smallcap-radar`.

The main Opportunity stock-return model is **not trained and remains BLOCKED**. `research/datasets/opportunity.jsonl` is absent. The latest private readiness report is:

`.local-data/research/opportunity-readiness-20261107-streamed-coverage-v1.json`

Its SHA-256 is `e4b8292af5d6c3a870bfd38803f58699b5dc9ddd9dc476b06c86e20a2576cb45`; implementation hash `403ffad7cc995c28539dca5c42038ff2acf2926d13e98257634c7fa097143047`; protocol hash `9f2c8f2ca4c400f429f66132975b01b38d45663ea6f0f00e5e83b5b74e141b85`. It records a missing panel, zero rows/weights, 40 blockers, missing source trust anchor, and `NOT_CLAIMED_PREFIT_BLOCKED`. No final-test evaluation was claimed or accessed, and no deployment occurred. Report exit code 3 is the expected blocked-readiness result; private report writing is enforced by the learner.

Recent verified engineering work:

1. `research/opportunity-panel-observations.mjs` replays authenticated compact rows and their verified row-trace sidecars from SQLite, binding indices, counts, identity, issuer, as-of date, and stable store identity.
2. Source-evidence joins use that replay after successful disk-backed admission; full learner arrays still exist for reference parity and other consumers.
3. Cross-row rights and coverage aggregation replays the verified SQLite snapshot, compares ordered rights entries/conflicts, coverage signatures/cohorts, and the streamed validator's conflict count with the in-memory reference. Exact parity is required before using streamed rights aggregation for snapshot verification.
4. SQLite outcome-replay statuses and ordered errors are compared row-by-row with the reference after diagnostics parity. On successful SQLite admission, no per-row `verifiedOutcomeBars`/`outcomeReplayErrors` collections are built; blocked admission retains the in-memory diagnostic fallback. Parity requires sidecar integrity, exact callback and verified-record counts, and the exact SQLite panel row count. Stored outcome status shape is validated before row checks.
5. SQLite row-validation errors and status are now compared per row with the reference during authenticated row-trace replay. The successful admission path keeps only a bounded error sample and summary counts instead of a per-row diagnostic array. Exact error order/status, row-trace coverage, and exact SQLite row counts must match; any mismatch blocks fitting. Blocked admission keeps its existing detailed in-memory diagnostics.
6. Opportunity SQLite admission runs after byte/count preflight and manifest load but **before** the in-memory JSONL reference parse. The reference parse remains pinned to the original preflight hash. An invalid-manifest regression confirms admission reports the earlier stage while the reference still returns row diagnostics; this ordering change alone does not reduce peak row-object memory.
7. The 2026-11-07 report-summary migration replaced per-test-row month arrays with scalar extrema in the streamed summary, in-memory parity reference, and final-test ledger-window calculation. In-memory parity/split diagnostics use one-pass coverage/class/issuer counters, and uncertainty preflight now consumes a replayable iterable while retaining only unique month ordinals. Delayed-outcome and generator-based regressions pass; independent reviewers found no semantic mismatch in the month or split counters. This reduces transient allocations but does **not** remove the parsed-row array or partition-reference arrays. The source tree remains capped at 64 MiB / 25,000 rows.
8. Score-distribution review found no proven rating ceiling to fix. Prior current local evidence was sparse/stale; do not change the fixed-denominator score to inflate it.
9. The 2026-11-03 audit and 2026-11-07 primary-source delta found no qualifying free full-panel source. New leads screened: Alpha Vantage does not establish free full adjusted history plus durable ML-retention rights; Nasdaq WIKI has a public-domain data claim but ended in 2018 and still lacks verified universe/identity/payoff coverage; Finazon's free trial is restricted to three tickers and its terms limit use; AlgoSeek/AWS offers only a short sample with post-subscription deletion; SEC Rule 605 reports have small-cap coverage gaps, are venue aggregates, and carry rights/correction issues. The local source-rights directory still contains only synthetic markers.
10. A local WIKI price archive and deterministic exploratory price-only model do exist. The Kaggle mirror license is recorded as unknown; WIKI lacks permanent security IDs, point-in-time membership, and verified terminal shareholder proceeds. Keep this price-only work separate from the Opportunity panel and do not treat its metrics as predictive performance. SEC EDGAR is reusable for filing-level fundamental/event inputs under fair-access rules but does not provide returns or permanent share-class history. OpenFIGI may corroborate IDs but is not a dated full security master. FINRA OTC Daily List remains a narrow, rights-restricted event lead. Tiingo Starter terms forbid durable local retention. Full source findings and primary links are in `docs/FREE_HISTORICAL_EQUITY_DATA_AUDIT_2026_10_26.md`.
11. The existing WIKI exploratory artifact was re-audited against the current local archive and trainer on 2026-11-07: `AUDITED_EXPLORATORY_ONLY`, 86,418 train rows, 209,801 validation rows, 341,668 mature test rows, `productionEligible=false`, `probability=null`, `performanceEstimable=false`. This verifies reproducibility and report integrity only; it does not establish rights or performance.

Latest checks after the 2026-11-07 report-summary/ledger, split-counter, and streamed uncertainty-preflight changes: focused report-summary/learner/lifecycle/bootstrap tests passed; `npm run test:research` passed 266 tests; `npm run typecheck`, focused ESLint, and `git diff --check` passed. Independent read-only reviews found no semantic mismatch in month extrema/fallback or split counters. The existing WIKI exploratory report passed `python3 research/audit-wiki-price-model.py` against the local archive. Fresh private report exit 3 is expected and confirms `BLOCKED`, missing input, zero rows/weights, 40 blockers, and `NOT_CLAIMED_PREFIT_BLOCKED`. Full app build/test was not rerun this turn because changes are limited to research modules/tests and docs.

The working tree was already broadly modified and had many untracked research artifacts before this handoff request. Preserve all existing work; inspect `git status` before editing and never use blanket cleanup/revert commands.

## Next work, in order

1. Read this handoff, `AGENTS.md`, and the latest sections of `docs/ML_RATING_SYSTEM_PLAN_2026_10_24.md`; inspect the current working tree and rerun focused checks if source files changed since the recorded verification.
2. Continue the bounded SQLite migration. Outcome replay and row-diagnostic arrays are no longer constructed on successful admission after their direct parity checks, and report-summary parity now uses scalar extrema/counters, but the learner still materializes input rows and uses array-backed split/metric references. Next, migrate the next safe downstream reference consumer to authenticated replay and reduce parsed-row retention; preserve exact order/hash/cutoff/issuer parity, between-pass drift and tamper checks, cleanup, and ledger ordering. Keep blocked-admission detailed diagnostics and do not raise the 64-MiB/25,000-row ceiling.
3. Continue source qualification and rights-cleared data acquisition under the $0 constraint. The missing dataset/trust anchor, empirical costs, permanent historical identity, and survivorship/delisting outcomes are independent blockers. Investigate source alternatives and legal terms; do not fabricate provider confirmation or use a paid source.
4. Once qualifying data truly exists, build the agreed baseline first (regularized logistic/ranking baseline, train-only preprocessing; validation-only threshold selection), add more complex models only if data volume supports them, then require chronological and issuer-holdout evaluation, costs, adequate independent blocks, calibration protocol, and uncertainty before a recommendation claim.
5. Keep all model training local. Deployment remains a later user-authorized step only after evidence-backed readiness.

## Key project records

- Overall plan and dated progress: `docs/ML_RATING_SYSTEM_PLAN_2026_10_24.md`
- Free historical data and provider-rights audit: `docs/FREE_HISTORICAL_EQUITY_DATA_AUDIT_2026_10_26.md`
- Research code: `research/weight-lab.mjs`, `research/opportunity-panel-*`, `research/opportunity-stream-*`, `research/evaluation-ledger.mjs`
- Focused tests: `tests/research-weight-lab.test.mjs`, `tests/opportunity-panel-admission.test.mjs`, `tests/opportunity-panel-stream-pipeline.test.mjs`, and other `tests/opportunity-*` suites
- Private readiness artifacts are under ignored `.local-data/research/`; never commit raw licensed data or secrets.
