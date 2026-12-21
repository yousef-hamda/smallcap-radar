# WIKI Prices local archive status

Audit date: 2026-10-24  
Use: local historical research only

## Provenance and access

- Upstream: [Nasdaq Data Link WIKI Prices](https://data.nasdaq.com/databases/WIKIP) describes the community-curated price/dividend/split dataset as public domain. It stopped being maintained in April 2018, ends at 2018-03-27, and Nasdaq warns against using it for investment or analysis.
- Download mirror: [Kaggle `marketneutral/quandl-wiki-prices-us-equites`](https://www.kaggle.com/datasets/marketneutral/quandl-wiki-prices-us-equites). Its public endpoint returned a ZIP without an account or token. Kaggle metadata reports the formal mirror license as `Unknown`; preserve this separately from Nasdaq's upstream public-domain statement.
- The no-login mirror ZIP was downloaded, verified, and extracted to `.local-data/market/WIKI_PRICES.csv`. The redundant ZIP was later removed to reclaim local disk; the CSV and audit manifest remain ignored by Git. The original ZIP was 463,184,323 bytes with SHA-256 `adfd226694c6f3ec2c56b585d973764180a39a3ec516601721e90096dc1de94f`, preserved in the local audit manifest.
- Repeatable local audit: `python3 research/audit-wiki-prices.py --input .local-data/market/WIKI_PRICES.csv --output .local-data/market/wiki-prices-audit.json`.
- Price-panel yield audit (counts only, never fits a model): `python3 research/wiki-price-feasibility.py --input .local-data/market/WIKI_PRICES.csv --output .local-data/market/wiki-price-feasibility.json`.

## Observed contents

The full archive contains 15,389,314 rows, 3,199 ticker strings, and 14 columns: ticker/date, raw OHLCV, dividends, split ratio, and adjusted OHLCV. The observed date range is 1962-01-02 through 2018-03-27. The compressed archive passed ZIP integrity checks.

The streaming audit found 815 invalid raw OHLC rows, one nonpositive adjusted close, no invalid calendar dates, and no adjacent duplicate ticker/date rows. There are 705 ticker series ending before the final calendar year; this is only an early-ending-series statistic, not proof of delisting. The complete audit JSON is local under `.local-data` and is intentionally not committed.

## Monthly price-label feasibility pass

`research/wiki-price-feasibility.py` sampled the first valid bar for each ticker/month, entered at the next valid adjusted open, and measured the first adjusted close on or after 183 calendar days (maximum seven-day session lag). It found 735,691 monthly signals across 3,199 ticker strings. Of those, 716,279 had a complete price horizon and 19,412 were censored because a next entry or mature price horizon was unavailable.

Among mature price observations, the proportion with an adjusted net price return of at least 50% was 7.97% under a hypothetical 10 bps round-trip cost, 7.86% at 50 bps, and 7.74% at 100 bps. These are **label prevalences**, not model accuracy, a stock-success rate, calibrated probabilities, or a strategy backtest. Costs are sensitivity assumptions, and censored rows can include securities whose feed ends before the horizon. The aggregate report is local at `.local-data/market/wiki-price-feasibility.json`.

The price sample exceeds the trainer's nominal row, ticker-count, and date-span floors. The Opportunity model still cannot fit from it: permanent issuer/security identities and historical membership are missing, terminal events lack verified shareholder payoffs, and all non-price model factors lack point-in-time history. The censoring and source quality warnings also need resolution. The existing minimums are necessary checks, not sufficient proof of a valid panel.

## What this dataset can support

It supplies a substantial frozen price/dividend/split history for reproducible exploratory work. It can help build and inspect price-derived features and historical price-return labels, with bad rows rejected and return construction independently tested.

It cannot by itself support the app's Opportunity model. The schema has no permanent security ID, historical listing membership, issuer/ticker interval map, delisting codes, cash acquisition consideration, liquidation proceeds, or delisting return. A ticker series ending early cannot be assigned a terminal payoff from its final quote. This means terminal cases must remain unresolved or be sourced independently; silently dropping them would create survivorship bias. It also contains no point-in-time fundamentals or qualitative factor reviews. Its frozen endpoint makes it unsuitable for current-market signal validation.

The acquisition therefore removes one obstacle (a large, free-to-download historical price archive) and does not open the Opportunity model-fit gate. It does not justify a stock-success claim, current rating weights, a return probability, or production use.

## Local model experiment

`research/train-wiki-price-experiment.py` was run locally on the full archive. It uses a fixed L2 logistic baseline and is separate from the app's Opportunity factors. The exact model/report is `.local-data/market/wiki-price-model.json`; both its data and trainer SHA-256 hashes were verified against the local inputs. The rerun completed with Python runtime warnings promoted to errors, and the JSON parsed successfully in both Python and Node.

The model had 86,418 training labels, 209,801 validation labels, and 341,668 mature chronological test labels across 132 test months; 4,522 test candidates were censored. Test AUC was 0.788 and average precision was 0.234 among mature outcomes. The selected top decile averaged 16.9% after the 50 bps cost assumption among mature prices, with 97.5% mature-outcome coverage. When all top-decile candidates form the denominator, positive-label bounds are 18.7%–21.2%, depending on how censored labels are counted. The ordinary price-momentum comparison averaged 4.9% on mature outcomes. These statistics are conditional on WIKI's observed ticker histories and are **not performance estimates**: permanent identifiers, complete historical membership, terminal delisting payoffs, and informative-censoring resolution are missing. The model explicitly has `performanceEstimable: false`, `probability: null`, and `productionEligible: false`.

The candidate panel requires a bar on the last WIKI session in each month; 15,059 otherwise-generated ticker-month samples lacked that bar, and 14,719 late-archive signals were removed so the full outcome horizon could mature. These filters do not fix survivorship or missing-membership bias. The training report records the excluded counts and outcome coverage; do not use the conditional AUC or returns as a stock-success rate.

### Reproducibility check — 2026-10-28

The full local trainer was rerun with Python warnings promoted to errors into `.local-data/market/wiki-price-model-reproduction-20261028.json`, leaving the earlier local artifact untouched. The new JSON is byte-for-byte identical to `.local-data/market/wiki-price-model.json` (SHA-256 `89dd994fa06c6d78b917cd6d2972570abc617b098ac990866b15ca68fad725b4`). Its WIKI input hash (`ca7fb174c7948db85638917d25ff65d438e27d5cb23675da784c54db01e3d003`) and trainer hash (`416da013083a8501fbe212763f229c9a3df0875048616b5bd427d7ab718478ed`) match the current local files. Added `research/audit-wiki-price-model.py` to repeat the report schema, parameter, split, metric, eligibility, and data/trainer-hash checks. The artifact passed that auditor; it remains exploratory, publishes no probability, and has `performanceEstimable: false`.

An independent review found that the first auditor version checked safety flags only in the time-test block; it now validates all four validation/test blocks, reconciles their row counts, and bounds AUC/label-rate metrics. Focused verification: `python3 -m unittest tests/test_audit_wiki_price_model.py` (11/11), the full discovered Python suite (87/87), Python byte-compilation, the full-size artifact audit, and `git diff --check` passed. The broader research suite also passed 113/113 before this Python-only checker hardening. This verifies reproducibility and output-contract integrity only; it does not repair the dataset's unresolved identity, membership, rights, or terminal-payoff gaps.

### Fresh local training reproduction — 2026-10-31

The full trainer was run again locally into `.local-data/market/wiki-price-model-reproduction-20261031-continuation.json`. It completed on 3,199 ticker strings with 86,418 train labels, 209,801 validation labels, and 341,668 mature time-test labels across 132 signal months. The output is byte-for-byte identical to the prior reproduction (report SHA-256 `89dd994fa06c6d78b917cd6d2972570abc617b098ac990866b15ca68fad725b4`), confirming deterministic local fitting for the pinned data and implementation. The independent audit again returned `AUDITED_EXPLORATORY_ONLY`, with `productionEligible=false`, `probability=null`, and `performanceEstimable=false`.

Added `tests/test_train_wiki_price_experiment.py` to cover future-feature leakage, next-open/first-mature-close outcome construction, month-end alignment, ticker ordering rejection, and the artifact safety contract. The focused Python suite passes 14/14, the two JavaScript WIKI audit/feasibility tests pass 2/2, Python byte-compilation passes, and `git diff --check` passes. These checks strengthen the local research learner; they do not establish valid full-universe stock-selection performance or clear the main Opportunity model's source and outcome gates.
