# Local SEC fundamental growth experiment — 2026-10-31

## Purpose and boundary

This is a real local machine-learning fit on public SEC filing-derived data. It is a bounded auxiliary experiment to confirm that the local environment can construct time-ordered issuer features, learn from later outcomes, and produce reproducible validation artifacts. It is **not** the requested stock-return adviser, is not connected to the application rating, and is not eligible for deployment.

The SEC source provides issuer CIKs and financial statements, not historical listed-security membership, share-class identifiers, prices, corporate actions, execution costs, or terminal shareholder proceeds. The main Opportunity return model remains blocked until those inputs are lawfully available and independently verified.

## Source and local artifact

- Panel: `.local-data/sec/companyfacts-pit-issuer-monthly-2026-10-v2.jsonl.gz`
- Panel manifest: `.local-data/sec/companyfacts-pit-issuer-monthly-2026-10-v2.jsonl.gz.manifest.json`
- Model report and coefficients: `.local-data/research/sec-fundamental-revenue-experiment-20261031.json`
- Trainer: `research/train-sec-fundamental-experiment.py`
- Independent artifact audit: `research/audit-sec-fundamental-experiment.py`
- Test suites: `tests/test_train_sec_fundamental_experiment.py` and `tests/test_audit_sec_fundamental_experiment.py`

The panel contains 2,302,461 issuer-month rows for 16,888 CIKs from 2010-09 through 2026-09. Its manifest intentionally retains `trainingEligible:false` for stock training. SEC states that public EDGAR filing content is free to access and reuse, while its financial-statement-data documentation warns that extracted values can contain errors and are not a substitute for full filings. [SEC reuse FAQ](https://www.sec.gov/about/webmaster-frequently-asked-questions), [SEC Financial Statement Data Sets](https://www.sec.gov/dera/data/financial-statement-data-sets.html).

For local personal research, the experiment uses only the issuer-level standard-tag feature artifact and does not redistribute filings or raw source values. This is a research-use interpretation, not legal advice. Embedded third-party content and any future commercial or public product use need separate review.

## Protocol fixed before fitting

- **Signal sampling:** one December observation per CIK per year. The selection rule uses signal-time features only; it never selects an observation based on whether the later label is available or positive.
- **Inputs:** revenue, net income, operating cash flow, and cash must all be current at the signal date. Revenue must be positive and represent an annual or trailing-twelve-month value. Net-income and operating-cash-flow margins, cash/revenue, and prior-year revenue growth are the scale-free inputs; missing prior growth has an explicit indicator. No price, symbol, security identity, or future value enters the features.
- **Revenue context:** a reported annual revenue fact must have its exact annual XBRL context. A synthesized TTM must use one annual filing plus current and prior YTD contexts with matching taxonomy, tag, unit, compatible forms, contiguous starts, similar YTD durations, and source availability by the signal date.
- **Outcome:** positive when reported TTM revenue grows by at least 10% from December (t) to December (t+12), both amounts are positive, annual endpoints are 300–430 days apart, and each amount is current by that December date. Missing/incompatible future filing data are censored, never turned into negative labels.
- **Learner:** fixed L2 logistic regression, C=1, `liblinear`, standardized by train-only means and scales. It is a small, interpretable baseline; the five-dimensional panel does not justify a deep neural network.
- **Splits:** train signals 2011–2016, validation 2018–2020, final time test 2022–2024. Signal-year gaps 2017 and 2021 separate annual outcome windows. Training labels must have actually been available before 2018-01-01; validation labels before 2022-01-01; test labels by 2026-10-01. A separate 20% deterministic CIK hash holdout checks unseen issuers.
- **Admission:** each temporal split must contain at least 1,000 labeled rows, 1,000 issuers, and 100 outcomes in each class. The actual split exceeds all three limits.
- **Calibration:** no probability is published. Brier/log-loss values are explicitly raw, uncalibrated diagnostics.

## Fit and evaluation

The warning-as-error full local run read and validated the exact panel, then fitted the model:

| Partition | Rows | CIKs | ≥10% revenue growth | Below threshold |
| --- | ---: | ---: | ---: | ---: |
| Train | 10,983 | 3,785 | 3,748 | 7,235 |
| Validation | 6,528 | 3,444 | 2,550 | 3,978 |
| Time test | 8,584 | 3,718 | 2,905 | 5,679 |
| Unseen-CIK test | 1,648 | 695 | 547 | 1,101 |

| Evaluation | Rows | AUC | Average precision | Positive prevalence | Balanced accuracy at zero |
| --- | ---: | ---: | ---: | ---: | ---: |
| Validation | 6,528 | 0.5803 | 0.4655 | 0.3906 | 0.5251 |
| Time test | 8,584 | 0.6352 | 0.4417 | 0.3384 | 0.5227 |
| Unseen-CIK test | 1,648 | 0.6479 | 0.4423 | 0.3319 | 0.5239 |
| Persistence baseline, matched subset | 7,580 | 0.6455 | Not recorded | 0.3269 | — |
| Learned model, same matched subset | 7,580 | 0.6370 | 0.4273 | 0.3269 | 0.5162 |

On the exact same 7,580 eligible rows, the simple persistence baseline ranks better than the learned model (AUC 0.6455 vs. 0.6370). Time-test AUC varies by year: 0.6179 in 2022, 0.6607 in 2023, and 0.6279 in 2024. Validation discrimination is weak, threshold balanced accuracy is close to 0.5, and Brier/log-loss values are uncalibrated diagnostics. These row-level metrics do not have issuer/time cluster confidence intervals and do not establish investable value or successful stock selection. The experiment is not a basis for a rating adjustment.

## Source and outcome limitations

1. Historical facts are reconstructed from a single current Company Facts snapshot. Accession availability times reduce obvious look-ahead but do not recreate archived vintages or eliminate all revision bias.
2. The earlier Company Facts/FSDS reconciliation matches two SEC-published representations of many exact filing facts. It is an internal consistency check, not an independent provider validation or a source for every sample label.
3. The universe is SEC issuers, not common stocks. The panel includes foreign filers and issuers with no current or historical listing; CIK is not a security ID.
4. Missing later filings can be informative. Current results condition on observable report outcomes and do not measure failed, non-filing, acquired, bankrupt, or delisted issuers.
5. Repeated annual rows remain dependent within issuer and across time. The table has no issuer/time cluster confidence intervals; uncertainty must not be inferred from the raw row count.
6. This predicts accounting revenue growth, not stock-price return, total return, or the project's 183-day major-upside outcome.

## Numerical-runtime issue found and fixed

The local Python target dependencies (NumPy 2.0.2 / scikit-learn 1.6.1) emitted divide-by-zero, overflow, and invalid-value warnings during scikit-learn's small-matrix decision-score calculation, including on synthetic data. The fitted coefficients and reported results were finite, but the warning was reproduced independently. The trainer now computes the standardized linear decision score with a finite-checked explicit summation and a numerically stable sigmoid for diagnostics. Regression tests check the hand-calculated score and reject non-finite features. The final full fit ran with Python warnings promoted to errors and passed.

## Verification record

- Trainer and audit tests: 16/16 passed.
- Python compilation passed for both scripts and test files.
- Final training command passed with `-W error` and no warnings.
- Independent artifact audit passed: `AUDITED_EXPLORATORY_AUXILIARY_ONLY`; final report SHA-256 `3907279db5bb0baf3e6bad2aae29a3e3427556dc6b8bd10c6696a0fce0ad7076`.
- Audited input hashes: panel `231f7c0023539b8c190f422c992f1cc9391ea68bad5a9b427ca4af0ea8d6f4f5`; panel manifest `f7390ed51d7b4b578ab3bc35faf55067d7d19b57998c0e0420f01459afb49eb4`; trainer `32e480f41b70736135bb1e799383840d1cc19aa0bdad80e21539c6546d088ba8`.
- `git diff --check` passed.
- No stock scores, production outputs, calibrated probabilities, or deployment state changed.

## Next research steps

1. Keep the SEC revenue experiment isolated. Test predeclared alternative business outcomes only as separate experiments and correct uncertainty for issuer/time dependence.
2. Continue looking for a $0 source with explicit model-training rights, point-in-time common-stock membership, permanent security identity, total-return/corporate-action data, delisted outcomes, and enough history for 183-day purged chronological tests.
3. If no such source appears under the $0 constraint, the stock-return model cannot be validated to the requested standard. Do not substitute the revenue classifier or price-only experiments for that missing evidence.
4. Once a compliant panel exists, use the repository's Opportunity learner gates, test against fixed/rule-based and persistence baselines, calibrate separately, and require untouched out-of-time and unseen-issuer evaluations before any use in the rating.
