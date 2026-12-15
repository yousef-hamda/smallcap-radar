# مختبر أوزان رادار الشركات الصغيرة

### Local SEC fundamental growth experiment (2026-10-31)

`train-sec-fundamental-experiment.py` fits a local, L2 logistic research model to predict whether an issuer's reported trailing-twelve-month revenue grows by at least 10% over the next 12 months. It uses one December anchor per CIK/year, checks both reported annual revenue and exact annual-plus-YTD-minus-prior-YTD contexts, requires four current SEC metrics, purges labels whose filing availability crosses a split, and reserves chronological and unseen-CIK tests. Scikit-learn/NumPy inference warnings on this macOS Python build were reproduced on synthetic data; the trainer now calculates the finite-checked linear score explicitly and passed a warning-as-error full run.

The fitted artifact `.local-data/research/sec-fundamental-revenue-experiment-20261031.json` is `EXPLORATORY_AUXILIARY_NOT_STOCK_ADVISER`. It has 10,983 train rows / 3,785 CIKs, 6,528 validation / 3,444 CIKs, and 8,584 final time-test rows / 3,718 CIKs. Final time-test AUC is 0.6352 and average precision 0.4417 at 0.3384 prevalence. On the exact same 7,580 test rows with a prior-year revenue input, the persistence baseline AUC is 0.6455 versus 0.6370 for the learned model, so the model does **not** beat the baseline. The separate unseen-issuer test has 1,648 rows / 695 CIKs, AUC 0.6479. These repeated issuer rows, censoring, current-snapshot reconstruction, and sector coverage mean the metrics remain descriptive; neither calibrated probabilities nor stock-return performance is claimed.

Run locally with the pinned Python libraries already in `.local-data/python-deps`:

```text
python3 -W error research/train-sec-fundamental-experiment.py --input .local-data/sec/companyfacts-pit-issuer-monthly-2026-10-v2.jsonl.gz --output .local-data/research/sec-fundamental-revenue-experiment-20261031.json
python3 research/audit-sec-fundamental-experiment.py --report .local-data/research/sec-fundamental-revenue-experiment-20261031.json --input .local-data/sec/companyfacts-pit-issuer-monthly-2026-10-v2.jsonl.gz
```

The artifact auditor binds the exact panel, panel-manifest, and trainer hashes and rejects production eligibility, probability output, feature/split drift, invalid metrics, or too-small splits. Regression suites: `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest tests/test_train_sec_fundamental_experiment.py tests/test_audit_sec_fundamental_experiment.py`. This experiment does not change the fixed-denominator app rating or satisfy the missing security-level returns panel. Full protocol and result are in [SEC_FUNDAMENTAL_EXPERIMENT_2026_10_31.md](../docs/SEC_FUNDAMENTAL_EXPERIMENT_2026_10_31.md).

### Trainer integrity gates (2026-10-29)

The local weight lab now binds every validation error to its input row by index, including historical-membership and coverage checks whose messages do not contain a ticker key. Opportunity fitting and final-test access require a present manifest with status `OUTPUT_HASH_VERIFIED`, zero rejected and censored source observations, and consistent coverage attestations across every signal-date cohort. Missing, unreadable, invalid, rejection-bearing, or censored sidecars stop fitting, ledger claims, and test metrics. Regression checks use an otherwise admissible 10,000-row panel and confirm these failures leave zero fit iterations and no final metrics. This closes admission-control defects; it does not create a training-ready dataset or change production ratings.

### Local JSONL resource preflight (2026-10-29)

`weight-lab` now scans JSONL bytes and observation count in a bounded streaming preflight, then parses a second pass only after the versioned `weight-lab-jsonl-preflight-v1` limits pass: 64 MiB maximum input and 25,000 observations. It pins exact-byte SHA-256 and rejects changes between preflight and parse. This removes the full raw Buffer and decoded input string copies; the current learner still keeps parsed rows and split arrays in memory. Inputs over either limit are blocked before JSON parsing, fitting, or final-test ledger access. The caps are a local safety guard, **not** a full-scale training budget: a ready Opportunity test window needs roughly 240 months and broad issuer coverage, while inline 183-day price bars and evidence bindings make panel rows much larger than compact learner features.

The versioned `opportunity-outcome-bars-v1` slice now keeps daily price/dividend bars in a compact JSONL sidecar and leaves stable identity, time, source, and content references in the panel. The builder pins sidecar schema, bytes, SHA-256, and record count in its immutable panel manifest; the learner streams and replays sidecar records in strict panel order. Admission also requires an independently trusted source-evidence manifest to pin the exact sidecar bytes/count; the panel manifest is not a trust anchor. Panel and sidecar publication uses temporary files and immutable links with fail-closed orphan/recovery checks. Integrity verification does not establish source authenticity, legal rights, or training eligibility.

Builder output is written one JSONL record at a time to temporary files, hashing and counting bytes as it writes. A versioned `opportunity-builder-output-v1` guard keeps the learner panel at or below 64 MiB / 25,000 rows and rejects a panel record above 4 MiB. Raw signals are externally sorted in bounded 8-MiB runs, merged with fan-in 32, and transformed one at a time into the panel, market outcome-bar sidecar, and row-trace sidecar. Raw input remains capped at 25,000 records, 64 KiB per record, and 1,638,400,000 bytes total. The manual `benchmark-opportunity-builder-memory.mjs` probe remains a synthetic serialization comparison; it does not execute this complete builder path or include the row-trace output. Its latest 1,000-row run measured 30.6 MiB panel + 19.2 MiB market-bar sidecar, 213.7 MiB RSS with both JSONL strings, and 177.3 MiB maximum sampled RSS while serializing from retained fixture objects. Treat those measurements as fixture-specific only, not as a 10,000-row capacity result.

This is not yet a bounded full-scale learner. Replayable source-evidence verification now has an explicit external-sort/merge path, while the legacy array path keeps its 500,000-record index guard. A synthetic 10,000-observation / 50,000-distinct-record run passed in 5.4 seconds with about 118 MiB sampled peak RSS using 512-KiB sort runs and fan-in 4; this tests join plumbing only, not a real trusted bundle or the whole learner. A larger artifact probe also found and fixed a 64-KiB read-boundary bug, with a permanent >64-KiB regression. The learner still retains compact panel rows and cross-row diagnostics under its 64-MiB / 25,000-row preflight. A strict 240-month final-test design still needs partitioned or streamed learning beyond that row ceiling. The 10,000-row raw sizing template is not a valid training panel. Keep training blocked until end-to-end learner resources, replay equivalence, and rights-cleared identity/outcome/cost data are verified.

The `opportunity-panel-store.mjs` utility is a bounded disk-backed store: it hashes exact JSONL input bytes, stores original rows, extracts a strictly validated typed projection, and replays rows or projections in bounded batches. Projection columns are indexed by permanent security/date, firm/date, month, and label/safety. It supports atomic row diagnostics and partition assignments, with a monotonically increasing fit-snapshot version that advances when assignments or eligibility statuses change. A fit can pin that version across median reads and row replays. Limits are explicit (default 256 MiB input, 50,000 rows, 4 MiB/record, 1 GiB temporary storage); symlink inputs/roots are rejected and cleanup removes the private directory. `runLab` now uses this store in a shadow pass for sidecar, row-validation, and split parity, then discards it; final learning still uses the existing 64 MiB / 25,000-row in-memory path. Store and synthetic replay tests do not establish actual-universe capacity. The utility uses Node 22's experimental `node:sqlite` API, which emits a runtime warning.

`opportunity-panel-split-plan.mjs` computes the existing Opportunity chronological and issuer-holdout pre-fit split diagnostics from two verified ordered passes, reporting maturity-purged rows explicitly while retaining only distinct dates, issuer sets, and test months. `runLab` compares its shadow disk-backed split plan with the legacy in-memory result, including per-partition member digests. The planner matches the in-memory split reference on a synthetic 240-month panel; a separate store-to-planner test streams 24,000 synthetic rows through disk and reaches eight six-month blocks in both test partitions at 71.7 MiB sampled RSS. The parity audit is not the fit path and cannot authorize final-test access without all other evidence and cost gates.

`weight-lab.mjs` exports `validateOpportunityRowStream` with exact array-validator parity tests and a 50,000-row/256-MiB bounded stream contract. `runLab` runs it against authenticated outcome-bar and row-trace sidecars, then compares every committed SQLite status/error with the in-memory reference. After exact parity, it releases per-row error arrays and uses SQLite statuses for eligibility and partition digests; on mismatch it retains the reference and withholds fitting. Opportunity training/holdout fits, validation thresholds, and rolling stability folds use SQLite replay only after all gates pass. Threshold replay accepts strictly increasing original panel indices (which are sparse inside a partition), validates exact membership by digest, and preserves source-order utility sums. Rolling folds use maturity-aware cutoffs, SQL upper medians, ordered digests, and a pinned store snapshot. After in-memory and disk-backed split diagnostics match, a replay summary independently checks report counts, coverage, test-window dates, and rolling-fold plans. Test-window replay verifies row order, `VALID` status, exact count, and membership digest. Only after that parity succeeds does `runLab` release parsed panel rows, split arrays, and summary sets; training then consumes stored rows. After a final-test ledger claim, `compact-final-metrics.mjs` calculates metrics from ordered test-partition replay and verifies the pinned membership digest. It retains compact scored records, not replayed source rows. Store cleanup follows metric replay; unknown or failed cleanup states suppress metrics and weights, and a post-claim failure leaves the evaluation claim consumed. A synthetic plumbing integration test now composes store partitioning, train/holdout fits, validation thresholds, rolling folds, ledger claim, final replay, and cleanup without emitting a candidate report or performance data. It does not bypass source authenticity/empirical-cost gates and does not replace the missing real-data `runLab` success-path test. This remains an incremental migration: input parsing and reference-parity phases materialize rows under the 64-MiB/25,000-row guard, so it is not yet a full-scale streamed learner. Synthetic tests establish code-path behavior, not real-data readiness or investing performance.

`opportunity-stream-fit.mjs` is a bounded L2 logistic fitter over the store's train, issuer-disjoint firmTrain, or cutoff-bounded historical rollingFold rows. Its adapter checks exact membership against the in-memory reference digest, uses SQL upper medians, and pins one partition/eligibility version through each fit; the three-fold stability sequence shares one version. `opportunity-stream-threshold.mjs` reproduces the existing validation selector from partition-filtered SQLite replay, including source-order floating point utility sums and the existing lower-threshold tie rule. `compact-final-metrics.mjs` preserves final-test AUC/AP ties, per-month top-decile weights, source-order means, monthly market returns, rank correlation, and compact paired bootstrap inputs; parity tests compare the seeded bootstrap result with full rows. `runLab` conditionally uses streamed fitting, thresholds, stability folds, and post-ledger final metric replay for Opportunity after all pre-fit gates pass. Replay checks the pinned split membership and exact metrics against the in-memory reference. Store cleanup occurs after final-test replay; a cleanup failure consumes the ledger claim but suppresses metrics and weights. The current Opportunity source-authenticity and empirical-cost gates prevent fit eligibility, so no real panel has exercised this path and no stock model has been trained.

### MCW delisting-identity case (2026-10-29)

The [MCW case review](../docs/MCW_PILOT_CASE_REVIEW_2026_10_29.md) now records a candidate dated association from CUSIP `60646V105` to `BBG011FS2K38`: the frozen delist snapshot's FTD-derived history is corroborated by a current OpenFIGI CUSIP lookup and Nasdaq's event notice. The FTD interval is based on sightings, while OpenFIGI's lookup is current; neither by itself proves historical effective dates or complete security continuity. Local API evidence is private under `.local-data/sec/openfigi-cusip-captures/`. This identity evidence does not resolve actual settlement, a rights-cleared last close, total-return outcomes, or point-in-time Opportunity rows. Keep MCW `trainingEligible:false`.

### Latest prospective listing capture (2026-10-29)

An additional official Nasdaq Trader directory / SEC ticker-map snapshot was retrieved at `2026-10-28T23:21:09.231Z` UTC and independently audited from three raw source files: 13,287 listing rows, 5,305 classified common listings, 5,253 exact-CIK common rows, 27 normalized candidates held for review, and zero listing-key collisions. The full replay includes the Oct 26 baseline plus seven timestamped snapshots; its 106,326 observations record 13 newly seen listings, 4 issuer-mapping availability changes, 2 description changes, 25 later non-observations, and zero CIK remaps, confirmed delistings, or terminal payoffs. The replay report is `.local-data/sec/prospective-listing-history-3769019ae4e5b232a5077393.json` (SHA-256 `3769019ae4e5b232a5077393e62ca753c7e48984053fbc9ba6cfb7b3b67da9db`), with manifest SHA-256 `9104ae28c25bec3bdccbcb3d4f53d011e12dd7840f729db53084dc2acf344c1a`; the independent audit output is `.local-data/sec/prospective-listing-history-3769019ae4e5b232a5077393.audit.json`. These remain prospective, current-source observations; non-observation is not a delisting, and the Nasdaq-directory/model-use rights review remains open. No training eligibility was added.

For this capture, `research/report-current-crosswalk-feature-coverage.mjs` verifies the compressed crosswalk and all three raw source hashes before reporting SEC issuer-profile coverage. Its output `.local-data/sec/current-crosswalk-feature-coverage-20261029-v8.json` has SHA-256 `0fe81fd8a941ea8ec9b0bfa58e233966bd7206a690bce5411142f68d022e6a6c`. Of 5,233 exact-mapped common issuers, 4,850 have an attached issuer profile; current revenue is present for 3,822, net income for 4,388, operating cash flow for 4,386, cash for 4,508, and shares outstanding for 4,436. The fundamentals vintage is 2026-10-24, issuer metrics may repeat across 19 multi-class issuers, and the crosswalk manifest still requires rights review; these counts do not establish small-cap membership, historical PIT coverage, or training eligibility.

مواصفة بناء البيانات التفصيلية موجودة في [DATASET_SPEC_AR.md](./DATASET_SPEC_AR.md)، وخطة اعتماد الإنتاج المختصرة في [WEIGHTING_RESEARCH_PLAN_AR.md](../docs/WEIGHTING_RESEARCH_PLAN_AR.md)، والخطة العلمية والتنفيذية الكاملة في [PREDICTIVE_RATING_VALIDATION_PLAN_AR.md](../docs/PREDICTIVE_RATING_VALIDATION_PLAN_AR.md).

هذا المجلد يفصل البحث الإحصائي عن درجة الإنتاج. لا يجوز تعديل `lib/strategy-spec.ts` أو نشر أوزان جديدة لأن تجربة واحدة بدت جيدة.

## أرشيف WIKI المحلي

للتدقيق والتجارب التاريخية فقط، يمكن الحصول على WIKI/PRICES من [مرآة Kaggle العامة](https://www.kaggle.com/datasets/marketneutral/quandl-wiki-prices-us-equites) دون مفتاح API. يقول مصدر Nasdaq الأصلي إن بياناته العامة من المجتمع منشورة للملكية العامة، لكن Kaggle يضع ترخيص المرآة `Unknown`. الأرشيف متوقف عند 2018-03-27، ولا يوصي Nasdaq باستخدامه للاستثمار أو التحليل. تفاصيل النزاهة والتغطية والقيود موجودة في [WIKI_DATASET_STATUS_2026_10_24.md](./WIKI_DATASET_STATUS_2026_10_24.md).

بعد فك الضغط إلى `.local-data/market/WIKI_PRICES.csv`، شغّل:

```text
python3 research/audit-wiki-prices.py --input .local-data/market/WIKI_PRICES.csv --output .local-data/market/wiki-prices-audit.json
python3 research/wiki-price-feasibility.py --input .local-data/market/WIKI_PRICES.csv --output .local-data/market/wiki-price-feasibility.json
```

لا يحتوي الأرشيف على معرّف دائم للأداة المالية أو عضوية تاريخية موثقة أو عوائد نهائية عند الشطب؛ لا يكفي وحده لبناء لوحة Opportunity أو ادعاء خلو النتائج من تحيز البقاء.

## لقطة أسعار مستقبلية قصيرة من MarketParquet

أُضيف مسار اختياري لالتقاط ملفات الأسهم اليومية السبعة الأحدث المتاحة للعامة دون تسجيل، وتخزينها محلياً وبشكل غير قابل للكتابة فوقه تحت `.local-data/market/marketparquet-free-sample/`. لا يرسل هذا المسار بيانات المستخدم أو مفاتيح اعتماد. راجع أولاً [صفحة البيانات](https://marketparquet.com/guides/free-historical-stock-data)، [الترخيص](https://marketparquet.com/license)، [الشروط](https://marketparquet.com/terms)، و[ملاحظات الجودة](https://marketparquet.com/data-quality): مزود البيانات يقول إن الأسعار معدلة للتجزئة فقط، وإن الأرباح النقدية غير مضمنة، وإن أسماء الشركات المشطوبة تحمل لاحقة `-DELISTED`.

صفحة الأسعار الحالية تعرض عينة مجانية لمدة سنة تتطلب حساباً مجانياً. يسمح نص الترخيص صراحةً بتغذية نماذج AI/ML المحلية وتخزين البيانات ونشر النتائج المشتقة، ويقول دليل العينة إن الترخيص يغطي الطبقتين؛ لكن قسم نطاق الترخيص يقول إن المنح يكون لكل حساب عند الدفع مقابل الأرشيف. هذا التعارض لا يحسم حق الطبقة المجانية، لذا لا تدرّب من ملفات الحساب المجاني حتى يؤكد المزود ذلك كتابةً. يظل الالتقاط العام لسبعة أيام لأغراض فحص البنية فقط. انظر [تدقيق المصادر المجانية](../docs/FREE_HISTORICAL_EQUITY_DATA_AUDIT_2026_10_26.md#2026-10-31-marketparquet-free-account-capture-adapter).

التقاط تواريخ صريحة (عددها الأقصى سبعة):

```text
node research/marketparquet-sample-capture.mjs 2026-10-20 2026-10-21 2026-10-22 2026-10-23 2026-10-26
```

للتدقيق البنيوي المحلي:

```text
python3 -m venv .local-data/venvs/marketparquet-audit
.local-data/venvs/marketparquet-audit/bin/python -m pip install -r research/requirements-marketparquet-audit.txt
.local-data/venvs/marketparquet-audit/bin/python research/audit_marketparquet_sample.py .local-data/market/marketparquet-free-sample/CAPTURE_ID/manifest.json
```

كل لقطة تبقى معزولة ومعلّمة `trainingEligible: false`. التدقيق يتحقق من الـParquet، البصمة، التاريخ، تفرّد الرمز/التاريخ، والقيم الأساسية OHLCV فقط. لا يثبت الحقوق اللازمة لعرض بيانات خام داخل منتج عام، ولا هوية دائمة، ولا اكتمال الشركات المشطوبة أو حصيلتها النهائية، ولا صحة التعديلات السعرية؛ وأي صف OHLC غير صالح يبقى في الملف الخام لكنه يُستبعد من الصفوف البنيوية الصالحة.

أداة حساب MarketParquet مغلقة افتراضياً: لن ترسل طلباً قبل وجود تأكيد مكتوب فعلي من المزود (محفوظ كرسالة أو خطاب)، ومراجعة بشرية محلية لنطاق الاستخدام، ونسخة الشروط وملف التأكيد محفوظين ببصمتي SHA-256. خزّن ملف المراجعة والنسختين بصلاحية `0600` تحت `.local-data/research/source-rights/`؛ لا تملأ تأكيد المزود بتخمين. بعد الحصول على التأكيد، استخدم المفتاح في متغير بيئة ولا تضعه في سطر الأوامر أو الملفات:

```text
MARKETPARQUET_API_KEY=... node research/marketparquet-account-daily-capture.mjs 2025-11-01 2026-10-30 --rights-review .local-data/research/marketparquet-free-rights-review.json
```

يحفظ المسار Parquet وبصماتها محلياً تحت `.local-data/market/marketparquet-account-daily/` ويزيل الملفات الجزئية عند الفشل. يتحقق من تطابق بصمة نسخة الشروط مع المراجعة المسجلة قبل الشبكة، لكنه لا يثبت صحة تأكيد المزود أو رأي المراجع قانونياً. وتظل `trainingEligible: false` و`productionEligible: false` دائماً. نافذة السنة لا تكفي لحدود الاختبار الزمنية، ولا تتضمن الأسعار الأرباح النقدية أو حصيلة الشطب، ولا توفر لوحدها معرفاً دائماً أو عوامل Opportunity. دقق صفوف Parquet وبصمة إثبات الحقوق باستخدام:

```text
.local-data/venvs/marketparquet-audit/bin/python research/audit_marketparquet_account_capture.py .local-data/market/marketparquet-account-daily/CAPTURE_ID/manifest.json
```

المدقق يتحقق من البصمات، والصلاحيات، ومخطط Parquet، وتفرّد المفاتيح، وتوافق التاريخ، والقيم الأساسية؛ لا يثبت دقة المزود أو هوية السهم أو العائد الكلي أو حصيلة الشطب. شغّل الاختبارات الشبكية الوهمية بـ`node --test tests/marketparquet-account-daily-capture.test.mjs`، واختبارات المدقق بـ`npm run test:research:marketparquet-account`.

### نموذج سعر تجريبي محلي

`train-wiki-price-experiment.py` يدرّب نموذج ترتيب لوجستي L2 على ميزات سعرية متأخرة فقط. الإشارة شهرية وعلى جلسة WIKI المشتركة الأخيرة في الشهر، والدخول في الافتتاح المعدل التالي، والخروج عند أول إغلاق معدل بعد 183 يومًا. النموذج يثبت C=0.1 مسبقًا، ولا يضبطه على عوائد الناجين. تقارير العائد للصفوف ذات الخروج المرصود وصفية فقط؛ التقرير يضع `performanceEstimable=false` لأن حالات الاختفاء والشطب بلا تعويض نهائي موثوق. النموذج لا يخرج احتمالًا ولا يدخل تقييم Opportunity أو ترتيب التطبيق. نسخ المكتبات المجانية مثبتة في `requirements-wiki-experiment.txt`.

شغّله محليًا بعد تثبيت `scikit-learn` و`numpy` في بيئة Python محلية:

```text
python3 -m pip install --target .local-data/python-deps -r research/requirements-wiki-experiment.txt
python3 research/train-wiki-price-experiment.py --input .local-data/market/WIKI_PRICES.csv --output .local-data/market/wiki-price-model.json
```

يحفظ JSON محليًا تحت `.local-data/` المتجاهل في Git. يتضمن الملف بصمتي البيانات والمدرّب، split زمنيًا، معلمات النموذج، حدود الميزات الثابتة وعدد القيم المقصوصة، تغطية الخروج المرصود، حدود إيجابية النتيجة مع اعتبار النتائج المجهولة نجاحًا أو إخفاقًا، وحدًا سفليًا للعائد بافتراض خسارة رأس المال بالكامل لكل حالة censored. حتى لو بدت المقاييس جيدة، لا يجوز اعتبارها نجاحًا استثماريًا أو استخدامها لترتيب حي.

لتدقيق تقرير محفوظ مقابل ملف الأسعار والمدرّب الفعليين، شغّل:

```text
python3 research/audit-wiki-price-model.py --report .local-data/market/wiki-price-model.json --input .local-data/market/WIKI_PRICES.csv
```

يرفض المدقق اختلاف البصمات، أو مخطط الميزات والمعلمات غير المتوقعة، أو خرق التقسيم الزمني، أو أي تغيير يعلن أهلية إنتاج/احتمال/قابلية تقدير غير مسندة. اجتياز التدقيق يثبت اتساق الملف ونسبه فقط، ولا يجعل البيانات أو الأداء صالحين للاستخدام الاستثماري.

## الفكرة

لكل صف بحثي نقطة زمنية `asOf` تمثل المعلومات التي كانت معروفة في ذلك اليوم فقط، ومجموعة `features` مطبّعة بين 0 و1 بحيث تكون القيمة الأعلى أفضل داخل الاستراتيجية. كل عامل يملك حالة توفر ومصدرًا، وكل نتيجة مستقبلية تقع بعد `asOf`. الصفوف التي تحتوي على معلومة مستقبلية أو نتيجة مكررة أو قيمة غير صالحة تُرفض.

إقرار `dataRights` العام لا يكفي لتغطية مصادر مختلفة. يجب أن يحتوي الصف على `dataRights.sourceReviews` بسجل واحد لكل مصدر مستخدم: اسم المصدر المطابق تمامًا لسلسلة النسب، و`researchUse=true` و`machineLearningTraining=true`، والترخيص، و`licenseEvidence` مع رابط HTTPS ومرجع النسخة المحفوظة وبصمة SHA-256 ووقت الالتقاط، ومراجعة `approved` بتاريخ ومراجع ونطاق ودليل. يجب التقاط نسخة الشروط قبل اعتماد المراجعة والاحتفاظ بها كي يمكن تدقيق البصمة؛ ويُرفض السجل المفقود أو المكرر أو الزائد. هذه بيانات مراجعة يُدخلها المشغل ولا تثبت بنفسها صحة الترخيص أو تمنح حق الاستخدام؛ يلزم التحقق من المستندات والشروط الأصلية لكل مصدر.

يفصل المختبر بين:

- **بوابات السلامة:** سهم عادي قابل للتداول، سعر صالح، عدم وجود تعارض، وعدم وجود خطر حرج مثبت. فشلها أو نقصها يمنع التأهيل مهما ارتفعت الدرجة.
- **عوامل الترتيب:** التقييم، الربحية، النمو، السيولة، الحجم، التخفيف، الاتجاه الفني، نقطة الدخول، الهوامش، الميزانية، الشراء الداخلي وغيرها. هذه العوامل تسهم في درجة 100 بحسب علاقتها المقاسة بالنتيجة المستقبلية.

## النتائج المستقبلية

في Bounce يستخدم المختبر نتيجة خروج محافظة: الهدف +20%، الوقف −15%، خروج زمني بعد ثلاثة أشهر، الوقف أولًا عند لمس الهدف والوقف في الشمعة نفسها، والتنفيذ عند الافتتاح في الفجوة أو عند أول افتتاح متاح بعد الانتهاء. الصف المفتوح أو الذي ينقصه تاريخ لاحق يصبح censored ولا يدخل تسمية النجاح.

في Core يجب أن تأتي النتيجة من 12 و24 شهرًا مع أقصى هبوط وتكلفة تنفيذ. لا يقبل المختبر ملفًا يقدّم fundamentals الحالية على أنها fundamentals تاريخية؛ يجب أن يكون لكل fact `availableAt` و`periodEnd` و`source`.

في Opportunity هدف التعلم المحلي هو `opportunity-net-total-return-50pct-183d-v2`: عائد كلي صافٍ لا يقل عن 50% بعد تكلفة الذهاب والإياب خلال 183 يومًا، محسوبًا من أول دخول تنفيذي بعد الإشارة حتى إغلاق الأفق أو العائد النهائي عند الشطب/الاستحواذ/الإفلاس. معدل `majorUpsideRate` يقيس هذا العائد النهائي، أما `reachedMajorUpsideRate` فيقيس بلوغ 50% مؤقتًا في أي وقت أثناء الفترة؛ لا تخلط بين المقياسين. يلزم 10,000 صف، و1,000 شركة، و60 شهرًا كحد أدنى؛ الملصق يجب أن يتطابق مع العائد والتكلفة. هذا الهدف لا يصفه المختبر كاحتمال نجاح حتى يجتاز المعايرة والاختبار المغلق.

سعر الدخول هو افتتاح أول جلسة تنفيذية بعد الإشارة، ويبدأ أفق 183 يومًا من هذا الدخول. لذلك لا يجوز احتساب توزيع نقدي في يوم الدخول نفسه؛ المشترك يشتري بعد تاريخ ex-date. تتطلب لوحة البحث أن يطابق `securityMaster.issuerId` مُصدر الميزات، وأن يحتوي `securityMaster.issuerMappingEvidence` على المصدر ووقت توفر لا يتجاوز `asOf` وبصمة SHA-256 لسجل المصدر. هذا يفرض سلسلة نسب مؤرخة ولا يثبت صحة المصدر أو الترخيص أو الربط الواقعي؛ يلزم تدقيق مستقل. يجب أن يكون `securityType=us-common-equity`، وأن تكون الأسعار والتوزيعات والمتحصلات النهائية لكل مكافئ سهم دخول واحد (`shareBasis=entry-share-equivalent`) مع `adjustment=split-adjusted-entry-share-equivalent-close-separate-cash-dividends` و`dividendBasis=ex-date-cash-per-entry-share-equivalent`. يجب أن تطابق عملة السعر عملة benchmark؛ لا يجرى تحويل FX ضمن هذا الهدف.

يحمل كل مخرج `outcome.returnCalculation` سعر الدخول وقيمة الخروج والتوزيعات لكل مكافئ سهم دخول. يعيد المختبر التحقق من المعادلة `grossReturn = (exitValuePerEntryShare + cashDividendsPerEntryShare) / entryPrice - 1`. وفي الشطب أو الاستحواذ يجب أن تكون قيمة الخروج مطابقة للمتحصل المثبت، وأن يقع الحدث خلال أفق 183 يومًا من الدخول؛ الأحداث اللاحقة لا تحل محل سعر الأفق.

كل عائد شطب يحتاج `prices.delisting.payoffEvidence` بمصدر ومرجع للسجل وبصمة SHA-256 ووقت توفر لا يتجاوز وقت رصد النتيجة والـcutoff، إضافة إلى عملة مطابقة ومبلغ `proceedsPerEntryShare` يطابق المتحصل المعلن على أساس `entry-share-equivalent` وحالة نهائية (`settled` أو `resolved_worthless`). حالة انعدام القيمة تتطلب متحصلًا نهائيًا يساوي صفرًا. ولا يُقبل `assumed_par` أو تقدير Shumway بصفته متحصلًا فعليًا. المنشئ يحول هذه السلسلة إلى `outcome.terminalPayoffEvidence`، والمختبر يعيد فحصها مستقلًا.

يحسب المختبر تحسن AUC وتحسن منفعة أعلى عُشر من مجموعة الاختبار بفاصل bootstrap مقترن يعيد أخذ عينات الشركات وكتل الأشهر المتصلة معًا؛ طول الكتلة 6 أشهر ويمثل تداخل أفق نتيجة Opportunity. يستخدم 1,000 تكرار، ويلزم 20 مُصدرًا و8 كتل مستقلة على الأقل (48 شهر اختبار متصل، أي نحو 20 سنة بيانات عند تقسيم 60/20/20) حتى يصدر الفاصل؛ عدد الأسهم الكبير في فترة قصيرة لا يعوض نقص التاريخ. إذا كانت نافذة الاختبار أقصر يبقى حد الثقة غير متاح ويظل المرشح محجوبًا. يستخدم Core كتلاً بطول 24 شهرًا، وBounce كتلاً بطول 3 أشهر، بما يناسب أفق كل نتيجة.

يبني `build-opportunity-training.mjs` ملف JSONL من مشاهدات Opportunity الخام بعد التحقق من تصريح استخدام البحث ومراجعة الحقوق لكل مصدر، ومعرّف السهم الدائم، وعضويته عند تاريخ الإشارة، وبوابات السلامة، والمصادر المؤرخة، واكتمال العائد، وتكاليف benchmark. الناتج لوحة بحث فقط؛ لا ينشئ نموذجًا ولا احتمالًا. سجلات مراجعة المصدر حواجز إدخال قابلة للتدقيق وليست حكمًا قانونيًا آليًا أو إثباتًا لصحة بيانات الترخيص. يحتفظ ملف manifest ببصمات SHA-256 وأعداد المقبول/المرفوض/المؤجل وأسباب الرفض. شغّله هكذا:

يتطلب كل `licenseEvidence.snapshotRef` مسارًا نسبيًا داخل `.local-data/research/source-rights/`. يتحقق كل من منشئ الملفات و`weight-lab` من أن الملف منتظم وغير رابط رمزي، لا يتجاوز 10 MiB، وأن SHA-256 لبايتاته يطابق السجل؛ أي مسار مفقود أو غير آمن أو متعارض يوقف إنشاء اللوحة أو الملاءمة قبل التدريب. هذا يثبت تطابق البايتات المحفوظة مع البصمة فقط؛ لا يصادق على موقع المصدر ولا يفسر المنح أو نطاقه القانوني. يجب أن تبقى نسخة الشروط ومراجعتها البشرية محفوظتين وقابلتين للتدقيق.

يتحقق المُنشئ من سلامة المشاهدة حتى `observedUntil` وسلامة benchmark حتى `benchmark.availableAt`، ثم يطبق `--cutoff` لتضمين النتائج التي وصل كل من عائدها وbenchmark إلى تاريخ القطع فقط. دالة بناء الصفوف نفسها تعيد الصفوف الناضجة فقط وتفصل مفاتيح `pending`؛ لا يمكن لمستهلكها أخذ labels المستقبلية بطريق الخطأ. يُحفظ وقت توفر benchmark في صف التدريب ويصبح `outcome.observedAt` أحدث وقت بين المصدرين. تواريخ القطع تقبل ISO حقيقيًا فقط، ولا يعتمد التحقق على ساعة الجهاز. تستخدم قسمة البيانات ونافذة سجل الاختبار أيضًا أحدث وقت توفر بين النتيجة وbenchmark. يستخدم manifest وفاحصا البيانات عدد أشهر التقويم الفعلية بين أول وآخر إشارة.

```text
node research/build-opportunity-training.mjs --input research/datasets/opportunity-raw.jsonl --output research/datasets/opportunity-training.jsonl --cutoff 2026-10-24
```

Frozen panel and manifest paths cannot be overwritten. The builder uses unique per-call staging files, links the manifest before the panel commit file, can resume a manifest-only interruption only when it exactly matches the same input/cutoff build, and refuses an orphan panel without verifiable provenance.

يتطلب `weight-lab` ملف manifest بجوار لوحة Opportunity ويتحقق من تطابق `outputSha256` مع بايتات JSONL، والهدف والمنهج والميزات والأعداد وcutoff. ويعيد التحقق من عضوية السهم في تاريخ الإشارة، وسجل الفئة الدقيق، ونطاقات تغطية الكون والنتائج والإجراءات؛ يجب أن تتفق مراجع التغطية لكل الأوراق في تاريخ الإشارة نفسه. هذا يكشف تعديلات اللوحة والتعارضات البنيوية؛ لا يثبت وحده صحة artifact أو الحقوق أو أن تقرير التدقيق خارجي وحقيقي، لأن sidecar قابل للتعديل. يجب التحقق المستقل من ملفات المصدر الفعلية ومراجعات الحقوق قبل قبول اللوحة.

لتشخيص ضغط الدرجات من نقص البيانات دون تغيير أي نقاط، استدعِ `auditOpportunityAvailability(snapshot)` من `lib/opportunity-proxies.ts`. يعيد حالة كل مكوّن وأسباب مثل `missing-value`, `missing-provenance`, `future-evidence`, `stale-fundamental-observation`, `incompatible-currency` و`source-conflict`، ويعرض حالة الحقوق منفصلة عن قابلية استخدام الرقم. لا يعيد القيم الخام ولا يعيد معايرة الدرجة؛ وهو مسار تشخيصي لا إقرار بحقوق المصدر.

For a prospective current-listing issuer-fundamentals overlay, run `node research/build-current-listing-prospective-issuer-state.mjs`; replay the pinned crosswalk and SEC feature-event inputs with `node research/audit-current-listing-prospective-issuer-state.mjs`. It only joins explicitly common, non-test listings through unique exact ticker-to-CIK matches, selects the latest issuer event no later than the listing capture, applies the 183-day freshness policy, and retains SEC accession lineage. Normalized/ambiguous/unmapped rows and non-common instruments are withheld. Every record remains issuer-scoped, not share-class scoped. The immutable output is marked `PROSPECTIVE_RESEARCH_ONLY_NOT_TRAINING_ELIGIBLE`: the listing capture is current-only, its exchange-data rights review is pending, and it contains no permanent security identity or return labels. Never backdate this overlay or use issuer-level shares outstanding as a listing-level denominator.

The 2026-10-26 local overlay was replay-audited against 13,299 crosswalk rows and 415,845 SEC feature events at decision time `2026-10-26T01:30:32.120Z`. It retains 5,258 exact-mapped common listing rows (4,880 with a prior event and 378 without one), withholds 8,041 rows, and marks all rows training-ineligible. Its compressed output SHA-256 is `192a1d270d7d4ac0c4604cb6e0a9f78b20495e5c4bebaa2ab39d930ea2a196ec`; uncompressed record SHA-256 is in the local manifest. This demonstrates a current issuer-fundamentals overlay only; it is not a trained stock model or a backtest.

For a local historical rating comparison, first run `npm run test:runtime` to build the current `.test-build` modules, then run `node --disable-warning=ExperimentalWarning research/replay-archived-rating.mjs --database DATABASE.sqlite --archive DATABASE.sqlite.gz --run-id RUN_ID --output REPORT.json`. The SQLite database and gzip archive are opened read-only; the tool verifies that the decompressed archive hash matches the selected database, then checks saved ranking completeness, archived rubric identity, current factor arithmetic, and score bounds. Its aggregate report is labeled as historical input, not current production or performance. When historical payloads lack component inputs with usable point-in-time provenance, the report withholds the score distribution instead of publishing a misleading all-zero result. The replay output path is immutable; use a new path for each run.

For a read-only local score audit, run `node scripts/audit-rating-distribution.mjs DATABASE.sqlite RUN_ID`. The report now includes per-factor component trace counts for observed zero grades, positive grades, missing-zero components, conflict-withheld components, instrument-withheld components, and missing grade-trace entries. Factor conflict totals count conflicts attached to a factor; only component `withheld-conflict` indicates that a specific component was blocked. These categories describe the saved trace only; `missing-zero` still does not identify whether its source was absent, stale, rights-ineligible, or incompatible. The audit does not change any rating and does not establish predictive returns.

## طريقة التعلم

يثبت المختبر تعريف النتيجة قبل تقسيم البيانات. التقسيم زمني: 60% تدريب، 20% تحقق، 20% اختبار نهائي لم يُستخدم في الضبط. يوجد أيضًا holdout ثابت على مستوى الشركة، ويستخدم `firmId` أو `firm` أو CIK قبل الرمز لمنع تسرب الشركة عند تغيير ticker. يتعلم نموذج لوجستي منتظم بمعامل L2، ثم يحول مقدار المعاملات المستقرة إلى أوزان مجموعها 100. الاتجاه السالب يُحفظ في التقرير ولا يُقلب بصمت. يجب أن تتوفر 20 شركة على الأقل في كل فئة نتيجة داخل كل تقسيم، كما يجب أن تتجاوز تغطية كل ميزة 80% في كل تقسيم قبل بدء التدريب.

يسجل التدريب دالة الهدف، ومعيار حجم التدرج، وعدد الخطوات، وحالة التقارب في النموذج الزمني ونموذج الشركات غير المرئية وثلاث طيات الاستقرار التاريخية. إعداداته الافتراضية هي L2=0.2، وخطوة ثابتة 0.04، و1,800 خطوة كحد أقصى؛ ويتطلب التقارب أن يصبح معيار التدرج 0.0002 أو أقل. لا يفتح المختبر نافذة الاختبار ولا يصدر مقاييسها أو الأوزان إذا لم تتقارب النماذج الخمسة كلها؛ وتدخل إعدادات التدريب ضمن بصمة البروتوكول.

ناتج sigmoid الداخلي ليس احتمالًا منشورًا: هو مخرج خام يُستخدم فقط لحساب مقاييس التشخيص والعتبة. يعيد التقرير `probability: null` و`calibrationStatus: uncalibrated` إلى أن تنجح معايرة منفصلة على validation مغلق ثم تُثبت على test النهائي.

يختار التقرير أعلى عُشر لكل شهر إشارة على حدة، مع اختيار كسري عند حد 10%، ثم يحسب متوسطًا متساويًا بين الأشهر. هذا مقياس لترتيب المقاطع الشهرية وليس محاكاة محفظة: لا يمثل تخصيص رأس المال أو تداخل فترات الاحتفاظ أو الدوران أو السعة أو العائد القابل للاستثمار. يميز التقرير بين خط أساس ترتيب التقييم الحالي (`incumbentRatingBaseline`) ومتوسط وصفي لعائد market benchmark في كامل الكون (`marketBenchmark`)، ولا يعرض الأخير كعائد نشط للمرشح. كما يحسب فاصل عدم يقين منفصلًا للاختبار الزمني ولـholdout الشركات. حالة `RESEARCH_CANDIDATE` تعني فقط اجتياز بوابات تشخيص تاريخي؛ لا تعني معايرة احتمالات أو إثبات أداء أو أهلية نشر. تظل الاحتمالات محجوبة والأوزان خارج الإنتاج. يسجل المختبر الوصول النهائي محليًا ويمنع إعادة استخدام أشهر الاختبار المتداخلة للاستراتيجية ذاتها.

## عقد الإدخال

ملف JSONL، صف واحد لكل `symbol + asOf`:

```json
{"symbol":"ABC","asOf":"2024-06-30","features":{"valuation":0.8,"liquidity":0.7},"availableAt":{"valuation":"2024-05-10","liquidity":"2024-06-30"},"safety":{"tradable":"PASS","conflict":"PASS","criticalData":"PASS"},"outcome":{"label":1,"observedAt":"2025-06-30","return":0.31,"maxDrawdown":-0.12}}
```

الملف التجريبي لا يدخل الإنتاج تلقائيًا. إنشاء dataset حقيقي يتطلب لقطات fundamentals تاريخية، corporate actions، أسعارًا معدلة، الشركات المشطوبة، وتكاليف التنفيذ. البيانات الحالية المضمنة في التطبيق لا تحتوي هذه السلسلة الكاملة؛ فهي fallback سريع لـ12 رمزًا بمدى تاريخي غير متساوٍ (55–379 شمعة) ولا تحتوي نتائج مستقبلية. لذلك سيصدر المختبر `BLOCKED` بدل اختلاق أوزان.

## التشغيل

```text
node research/weight-lab.mjs --strategy bounce --input research/datasets/bounce.jsonl --output research/outputs/bounce-weight-candidate.json
node research/weight-lab.mjs --strategy core --input research/datasets/core.jsonl --output research/outputs/core-weight-candidate.json
node research/weight-lab.mjs --strategy opportunity --input research/datasets/opportunity.jsonl --output research/outputs/opportunity-weight-candidate.json --source-evidence-root .local-data/research/source-evidence --source-evidence-manifest-sha256 <independently-reviewed-manifest-sha256>
```

The Opportunity source-evidence root and independently reviewed manifest digest are mandatory for admission. The current research builder emits compact learner rows with separate hashed outcome-bar and row-trace sidecars; those retain the calculation inputs needed for deterministic outcome and factor replay. A passing digest/record check proves integrity only; it does not establish source authenticity or rights. The available local panel still lacks an independently trusted source-evidence anchor, a complete rights-cleared historical universe with terminal proceeds, and empirically calibrated execution costs, so Opportunity remains explicitly training-ineligible.

يسجل المختبر فتح نافذة الاختبار الأخيرة في `.local-data/research/final-test-access.jsonl` قبل عرض مقاييسها، ويمنع تكرار تقييم الاستراتيجية ذاتها على نافذة تبدأ عند الإشارة وتمتد حتى نضوج آخر نتيجة. يحتوي الملف على سلسلة SHA-256 ورأس منفصل لكشف التعديل أو الحذف العرضي لجزء من السجل. لكنه تخزين محلي قابل للتعديل؛ حذف السجل ورأسه أو استدعاء واجهة المختبر البرمجية بسجل بديل يمكن أن يتجاوز الحماية، لذلك لا تدّعِ أنه سجل مقاوم للتلاعب. فساد السجل أو وجود قفل نشط يحجب المقاييس. إذا تعطل البرنامج وبقي قفل، تحقق من عدم وجود عملية تدريب فعالة قبل إزالة ملف `.lock` يدويًا. لا تمسح السجل لبدء الاختبار من جديد. هذا السجل يوثق الوصول للاختبار ولا يمنح موافقة إنتاج أو يغني عن مراجعة منفصلة ونسخة استراتيجية جديدة.

المخرجات البحثية لا تُقرأ من محرك الإنتاج تلقائيًا. `RESEARCH_CANDIDATE` لا يعني نشرًا أو أداءً مثبتًا؛ راجع الملف كاملًا، واستخدم سجل موافقة إصدار مستقل قبل أي تغيير إنتاجي.

## SEC FSDS point-in-time fundamentals intake

The free SEC Financial Statement Data Sets (FSDS) can supply accession-level primary-statement facts from 2009 onward. The downloader requires a genuine, monitored operator contact in the `SEC_USER_AGENT` environment variable, following SEC fair-access guidance. Use the `Application Name (contact@example.org)` shape; malformed prefixes containing an email are rejected so the manifest's application identity field cannot accidentally retain one. Set the value only in your local shell; do not commit it or put it in a manifest. The complete 2009 Q1–2026 Q3 archive range was downloaded for this local intake using an operator-provided contact; the contact itself is not stored in the workspace.

After configuring that value, download a bounded range of official quarterly ZIP archives into the ignored local data directory. Then inspect the download manifest and convert the archives offline:

```text
python3 research/download-sec-fsds.py --start 2009q1 --end 2026q3 --output-dir .local-data/sec/fsds
python3 research/sec-fsds-pit.py --input-dir .local-data/sec/fsds --output .local-data/sec/fsds-pit.jsonl.gz
python3 research/audit-sec-fsds-pit.py --input .local-data/sec/fsds-pit.jsonl.gz --output .local-data/sec/fsds-pit-coverage.json
```

The converter preserves each filing accession separately, including amendments, writes gzip-compressed JSONL to keep the full history practical on local storage, hashes every input and the output, and marks gaps in the quarter range. The coverage auditor rechecks the compressed output hash and reports candidate statement-tag availability by CIK/form/year; it does not calculate features or map filers to securities. It streams the entire large archive and can take a while. The converter conservatively makes facts available at noon UTC on the day after the source acceptance date because the FSDS documentation does not identify the acceptance clock's timezone. This is an engineering availability policy, not an SEC timestamp conversion. Downstream code must still select compatible facts and prevent later accessions from replacing information available at an earlier `asOf` date.

FSDS provides issuer CIKs, not permanent security IDs or historical listing membership. It contains no prices, corporate-action returns, delisting proceeds, or survivorship-safe universe; its rendered primary statements may omit footnote and custom facts. The intake therefore improves only the point-in-time fundamentals layer. It does not unblock a production stock-ranking model or a valid historical performance claim. Review SEC fair-access and reuse terms and any embedded third-party content before redistribution.

## SEC Company Facts issuer sidecar

The official SEC [Company Facts bulk ZIP](https://www.sec.gov/search-filings/edgar-application-programming-interfaces) provides standard-taxonomy observations with exact XBRL `start`/`end`, filing date, form, unit, and accession. The local verified archive contains 20,501 JSON members (1.41 GB compressed; 19.33 GB uncompressed) and was retrieved 2026-10-23. Acquire it with a valid monitored `SEC_USER_AGENT`, then build a local CIK-only profile:

```text
python3 research/download-sec-companyfacts.py --output .local-data/sec/companyfacts.zip
python3 research/build-sec-pit-issuer-fundamentals.py --input .local-data/sec/companyfacts.zip --as-of 2026-10-24 --output .local-data/sec/companyfacts-pit-2026-10-24.jsonl.gz
```

The builder verifies the archive manifest/hash, applies the cutoff before choosing facts, uses a conservative next-day availability policy based on the date-only `filed` field, keeps only explicit standard tags and USD/share units, selects annual/instant observations with accession provenance, and withholds same-day conflicts. It uses fixed tag precedence, keeps continuing-operations cash flow/capex separate from total-operation concepts, never adds debt aliases, and does not serialize the current archive's entity name into historical profiles. TTM flows use exact source `start`/`end` contexts and the existing annual/YTD bridge; derived TTM rows do not claim one exact XBRL context start. It does not use SEC FSDS `qtrs` to invent start dates. The manifest reports available, missing, and conflicted metric counts over all nonempty validated CIK profiles. The output is a research-only issuer profile keyed by CIK; it has no ticker, share-class link, market price, score, label, or probability. CIK-level shares and financials must not be joined to listed securities without a separate dated share-class/listing crosswalk.

### Historical issuer feature-state events

The one-date sidecar above is not a historical feature panel. To create a sparse replay of CIK-level states from the SEC archive's historical accession observations, run:

```text
python3 research/build-sec-pit-issuer-feature-events.py --input .local-data/sec/companyfacts.zip --output .local-data/sec/companyfacts-pit-issuer-feature-events-2026-10-26-period-guard.jsonl.gz
python3 research/audit-sec-pit-issuer-feature-events.py --input .local-data/sec/companyfacts-pit-issuer-feature-events-2026-10-26-period-guard.jsonl.gz
```

The builder reads the ZIP once and emits a full metrics state only when a selected value/status/provenance changes. It excludes any source observation with `periodEnd > filedDate`, since such a context cannot describe an already-filed fact. The event timestamp is the later of `filed + 1 day at 12:00 UTC` and `periodEnd + 1 day at 12:00 UTC`; this conservative date-only policy is not the SEC acceptance time. The auditor replays every CIK timeline from the hash-pinned Company Facts archive and compares the complete expected state stream, while also validating row lineage and future-period/availability guards. Amendments affect only states after their conservative availability time. State-change counts are sparse issuer events, not stock-universe or monthly coverage.

Use `research/sec-pit-feature-state.mjs` only after independently resolving a historical CIK-to-security join. `resolveSecPitIssuerState(eventsForCik, cik, signalAsOf, maxAgeDaysByMetric)` selects the last state at/before an explicit UTC signal timestamp and requires a predeclared positive staleness limit for every metric; stale values become null. The resolver does not link CIKs to tickers/security classes, turn raw accounting values into Opportunity grades, or create outcomes. Do not feed these rows directly to `weight-lab.mjs`.

For an issuer-only monthly view, run `node research/build-sec-pit-issuer-monthly-panel.mjs --input .local-data/sec/companyfacts-pit-issuer-feature-events-2026-10-26-period-guard.jsonl.gz --output .local-data/sec/companyfacts-pit-issuer-monthly.jsonl.gz`, then verify it with `node research/audit-sec-pit-issuer-monthly-panel.mjs --input .local-data/sec/companyfacts-pit-issuer-monthly.jsonl.gz`. The builder validates the pinned event artifact and source manifests, emits one CIK row per full month from the first known event through the latest fully covered month, and writes an immutable hash/count manifest. The fixed freshness limit is 183 days for every selected metric; stale values become null. Each source accession and period remains attached, and row metadata explicitly says per-fact FSDS corroboration is not joined. This is an issuer feature-history artifact only: it has no historical stock membership, permanent security IDs, market outcomes or labels, and the current Company Facts archive is not a preserved vintage archive. It cannot train the stock model.

This is a conservative filing-date-based replay from one current Company Facts bulk snapshot, not a contemporaneous archive-vintage history. Source accessions and SEC URLs are retained, but selected historic values still need cross-dataset/source-document verification. Coverage applies only to SEC issuers with selected standard-tag data. The SEC describes EDGAR public filing content as free to access and reuse with limited exceptions; the manifest records that qualified guidance, while third-party filing content and product redistribution require separate review ([SEC reuse FAQ](https://www.sec.gov/about/webmaster-frequently-asked-questions)). These issuer-level events do not provide historical listing membership, security-level prices, corporate actions, terminal proceeds, or survivorship-safe outcomes.

To check selected feature-event source facts against the SEC's normalized Financial Statement Data Sets, run:

```text
python3 research/reconcile-sec-companyfacts-fsds.py \
  --events .local-data/sec/companyfacts-pit-issuer-feature-events-2026-10-26-period-guard.jsonl.gz \
  --companyfacts .local-data/sec/companyfacts.zip \
  --fsds .local-data/sec/fsds-pit.jsonl.gz \
  --output .local-data/sec/companyfacts-fsds-reconciliation-2026-10-26-context-qualified.json
```

The completed scan verified 2,972,031/2,972,031 selected Company Facts source observations against the raw archive. In the SEC FSDS representation, 2,316,556 candidate values matched at exact period end and another 147,857 matched with an explicitly reported <=3-day period-end variant. It surfaced 66 candidate values differing by more than 1%, 17 within 1%, 44,096 over-three-day period-end mismatches, 435,681 concept/tag no-matches, and two ambiguous Company Facts contexts. These numeric differences are not confirmed filing-fact errors: FSDS lacks exact duration start dates, and approximate `qtrs` plus period end can match a different same-filing duration. For example, a Repro Med Systems 10-Q reports both three-month sales of $3,829,457 and four-month cumulative sales of $5,339,076 through June 30, 2017; the latter can be paired to a coarse FSDS duration candidate without an exact start-date join ([SEC filing](https://www.sec.gov/Archives/edgar/data/704440/000116169717000357/form_10-q.htm)). Review of the 13 official XBRL instances for all 25 numeric examples found 19 candidate values at the same filed end date but a different duration start, and six at nearby dates. Those six are within two days of FSDS's rounded `ddate`, but the exact filing-context mapping remains unresolved; none of the 25 is labeled a data error. All 13 accessions have `prevrpt=0` in this SEC FSDS snapshot; that metadata does not verify filing content. The hash-verified context review is `.local-data/sec/companyfacts-fsds-filing-context-review-2026-10-26.json`; see its manifest, the captured filing manifest, and the reconciliation report/manifest under `.local-data/sec/`.

The reconciliation verifies all input hashes/manifests and records the reconciliation-builder hash. It scans FSDS facts by exact CIK/accession/taxonomy/tag/unit/form, then checks unsegmented candidate contexts by rounded duration and exact period end. A period-end difference of at most three days is separately reported; when FSDS cannot disambiguate multiple exact Company Facts duration contexts, both are withheld as ambiguous. Numeric candidate differences are prioritized in the example list. FSDS duration never supplies a synthetic start date, and a candidate value difference is not proof that two exact XBRL contexts differ. This is a consistency check between two SEC representations of the same filings, not independent vendor verification, a complete filing-document audit, or proof of contemporaneous historical vintages. No reconciliation result supplies security identity, terminal returns, or model-training eligibility.

Company Facts `filed` values also require an accession-level availability check. FSDS SUB carries both a `filed` date and an `accepted` timestamp date, and those can differ substantially: an SEC filing can retain an original filing date even when its acceptance happens much later. Therefore, use an availability bound no earlier than the next day at noon UTC after the latest of the Company Facts filed date, SEC SUB filed date, SEC SUB accepted calendar date, and fact period end. Acceptance is still not proof of first public visibility, so this remains a conservative date-only bound. Audit selected accessions against all hash-pinned SUB tables without parsing the 181-million-row NUM stream:

```text
python3 research/audit-sec-companyfacts-fsds-filed-dates.py \
  --events .local-data/sec/companyfacts-pit-issuer-feature-events-2026-10-26-period-guard.jsonl.gz \
  --fsds-archives .local-data/sec/fsds \
  --fsds-manifest .local-data/sec/fsds-pit.jsonl.gz.manifest.json \
  --output .local-data/sec/companyfacts-fsds-availability-date-audit-YYYY-MM-DD.json
```

The audit compares by accession because a single SEC submission can contain multiple filers; the SUB primary CIK is diagnostic and need not match every co-filer CIK. Any missing or ambiguous SUB metadata, or any Company Facts date earlier than the SEC availability bound, blocks point-in-time qualification. The audit does not silently repair or rewrite existing event artifacts.

On 2026-10-28, this audit checked 417,745 selected CIK/accession pairs. It found 654 whose Company Facts date is earlier than the SEC bound and 4,215 with no corresponding SUB record; PIT qualification is blocked. For example, the Salesforce 10-Q accession `0001108524-22-000007` reports a 2020-06-01 filing date but an SEC acceptance date of 2022-02-24, so Company Facts' 2020 date cannot establish when that filing became available. The full accession-level report and hashes are `.local-data/sec/companyfacts-fsds-availability-date-audit-2026-10-28-final.json` (output SHA-256 `f719f0385f6bd74580d11641a65e1ecfee48161c8dd361219f5b66d6fff7059b`). The audit relies on the upstream event artifact's separately replay-checked period-end guard; it does not reread each period end. Existing event and monthly artifacts remain unrepaired and ineligible until rebuilt with verified availability dates and replay-audited. See the [SEC filing detail](https://www.sec.gov/Archives/edgar/data/1108524/000110852422000007/0001108524-22-000007-index.htm).

#### Corrected SEC-acceptance-bound event replay (2026-10-28)

The blocked event artifact above was superseded by a rebuild that uses the hash-verified accession date index from all 71 local SEC FSDS SUB archives. Rebuild and replay-audit it with:

```text
python3 research/build-sec-pit-issuer-feature-events.py \
  --input .local-data/sec/companyfacts.zip \
  --fsds-archives .local-data/sec/fsds \
  --fsds-manifest .local-data/sec/fsds-pit.jsonl.gz.manifest.json \
  --output .local-data/sec/companyfacts-pit-issuer-feature-events-2026-10-28-sec-acceptance-bound.jsonl.gz
python3 research/audit-sec-pit-issuer-feature-events.py \
  --input .local-data/sec/companyfacts-pit-issuer-feature-events-2026-10-28-sec-acceptance-bound.jsonl.gz
```

The builder quarantines facts lacking an accession in the pinned SEC submission archives and computes the conservative availability cutoff at noon UTC on the day after the latest of Company Facts `filed`, SEC SUB `filed`, SEC SUB `accepted` calendar date, and fact period end. The full replay audit passed: 411,703 events for 16,873 CIKs, from 2009-04-16 through 2026-10-01; 44,766 candidate fact rows were quarantined for missing SEC submission metadata. Compressed event SHA-256 is `ac25834e8c9a57d519d41a331637772d016d4258fadcfca76406c2dfcdc38b85`; the output manifest pins the input and all 71 quarter archives and explicitly sets `trainingEligible:false`.

For an independent accession-date check of the included events, run:

```text
python3 research/audit-sec-companyfacts-fsds-filed-dates.py \
  --events .local-data/sec/companyfacts-pit-issuer-feature-events-2026-10-28-sec-acceptance-bound.jsonl.gz \
  --fsds-archives .local-data/sec/fsds \
  --fsds-manifest .local-data/sec/fsds-pit.jsonl.gz.manifest.json \
  --output .local-data/sec/companyfacts-fsds-event-availability-audit-2026-10-28.json
```

It passed for all 413,547 unique CIK/accession pairs represented by event sources: 412,897 were already no earlier than the SEC bound and 650 were corrected to the later bound during the rebuild; none of the included sources lacked SEC submission metadata or remained early. The separate initial scan had 3,863 accessions missing within the covered FSDS period and 352 from 2026-10 beyond the available archive range; facts tied to absent accession metadata stay quarantined. These checks qualify only the date handling of this issuer feature history. They do not validate the reported accounting values, provide security identities or returns, establish contemporaneous archive vintages, or make the artifact eligible for model training.

#### SEC Company Submissions fallback and expanded issuer history (2026-10-28)

For FSDS-missing accessions, capture the official SEC Company Submissions JSON responses and historical fragments. Set `SEC_USER_AGENT` to an application name and monitored contact; the tool validates it, spaces request starts by at least 150 ms, saves each raw response and retrieval-time/hash sidecar, and refuses to replace a capture:

```text
SEC_USER_AGENT="Small Cap Radar (monitored-contact@example.org)" \
  python3 research/capture-sec-submission-dates.py \
    --companyfacts .local-data/sec/companyfacts.zip \
    --fsds-archives .local-data/sec/fsds \
    --fsds-manifest .local-data/sec/fsds-pit.jsonl.gz.manifest.json \
    --output-dir .local-data/sec/sec-submissions-date-capture-YYYY-MM-DD-v1
python3 research/audit-sec-submission-date-capture.py \
  --capture-manifest .local-data/sec/sec-submissions-date-capture-YYYY-MM-DD-v1/manifest.json \
  --output .local-data/sec/sec-submissions-date-capture-YYYY-MM-DD-v1/replay-audit.json
```

The capture joins by exact accession, records SEC filed and acceptance timestamps, validates the Company Facts CIK against its ZIP member, handles current and historical-fragment response layouts, and fails closed on invalid dates, ambiguous rows, or form mismatches. This current SEC API capture is not a contemporaneous data vintage. The 2026-10-28 capture replay audit passed for 4,937 structurally eligible candidate accessions across 3,432 CIKs: 4,888 resolved with raw SEC responses hash-pinned; 49 remain excluded (47 form discrepancies and two missing/ambiguous submission rows). The capture has 3,518 raw responses. Its output manifest and independent replay audit are under `.local-data/sec/sec-submissions-date-capture-2026-10-28-v1/`.

Use only a completed capture and its passing audit report to rebuild the event history:

```text
python3 research/build-sec-pit-issuer-feature-events.py \
  --input .local-data/sec/companyfacts.zip \
  --fsds-archives .local-data/sec/fsds \
  --fsds-manifest .local-data/sec/fsds-pit.jsonl.gz.manifest.json \
  --sec-submissions-fallback .local-data/sec/sec-submissions-date-capture-2026-10-28-v1/manifest.json \
  --sec-submissions-audit .local-data/sec/sec-submissions-date-capture-2026-10-28-v1/replay-audit-verified.json \
  --output .local-data/sec/companyfacts-pit-issuer-feature-events-YYYY-MM-DD-sec-submissions-fallback.jsonl.gz
python3 research/audit-sec-pit-issuer-feature-events.py \
  --input .local-data/sec/companyfacts-pit-issuer-feature-events-YYYY-MM-DD-sec-submissions-fallback.jsonl.gz
python3 research/audit-sec-companyfacts-fsds-filed-dates.py \
  --events .local-data/sec/companyfacts-pit-issuer-feature-events-YYYY-MM-DD-sec-submissions-fallback.jsonl.gz \
  --fsds-archives .local-data/sec/fsds \
  --fsds-manifest .local-data/sec/fsds-pit.jsonl.gz.manifest.json \
  --output .local-data/sec/companyfacts-fsds-event-availability-audit-YYYY-MM-DD-sec-submissions-fallback.json
```

The builder verifies the capture, its context, the raw response hashes, and the independent capture replay report before merging fallback dates. For this build, the archive-based event replay passed with 415,813 events for 16,896 CIKs through 2026-10-24; the output SHA-256 is `2244a296a2afcca836bc509eadde1a23aa6691553109f7edb29817bbfa631eee`. The independent event date audit passed for 417,715 source CIK/accession pairs: 417,065 safe at the declared bound and 650 whose cutoff was moved to the later SEC bound. No emitted source lacked verified submission metadata or was still early. The event artifact has 11,820 quarantined candidate fact rows and remains `trainingEligible:false`.

The rebuilt issuer-only monthly panel is `.local-data/sec/companyfacts-pit-issuer-monthly-2026-10-fallback.jsonl.gz`: 2,302,447 issuer-month rows for 16,888 CIKs through 2026-09. `node research/audit-sec-pit-issuer-monthly-panel.mjs --input .local-data/sec/companyfacts-pit-issuer-monthly-2026-10-fallback.jsonl.gz` passed full event-to-panel replay; output SHA-256 is `859fc2920d55038104502532f9a18ae51e0df274c72ef2de321343dd86639eab`. It remains an issuer fundamentals history with no historical share-class membership, security returns, delisting proceeds, or stock labels. Neither the SEC fallback nor this panel unblocks stock-model training.

To download standalone XBRL instance files for the report's cited accessions into a new immutable local review directory, use a genuine monitored contact in `SEC_USER_AGENT`:

```text
SEC_USER_AGENT="Small Cap Radar (monitored-contact@example.org)" \
  python3 research/download-sec-filing-review.py \
  --report .local-data/sec/companyfacts-fsds-reconciliation-2026-10-26-context-qualified.json \
  --output .local-data/sec/filing-context-review-YYYYMMDD
```

The helper derives at most 100 unique accessions from the report, accepts only `sec.gov` HTTPS archive URLs, serializes requests at no more than two per second, records each file URL/size/SHA-256 and the source report hash, and refuses to overwrite a capture. It stores the application name, not the contact. These filing copies support local context review and do not independently validate figures or convey rights beyond the SEC's qualified access/reuse guidance.

Run the offline context checker on that capture with:

```text
python3 research/audit-sec-filing-context-candidates.py \
  --report .local-data/sec/companyfacts-fsds-reconciliation-2026-10-26-context-qualified.json \
  --capture .local-data/sec/filing-context-review-YYYYMMDD \
  --output .local-data/sec/companyfacts-fsds-filing-context-review-YYYY-MM-DD.json
```

It validates every captured file hash and the report/capture linkage, requires exactly one actual XBRL instance per accession, and checks unsegmented facts by tag, unit, exact context dates, and value. It distinguishes an exact-end alternate-duration candidate from a nearby-date context; neither category is silently promoted to a confirmed source-data error.

### Dated current listing crosswalk

`node research/build-current-listing-crosswalk.mjs` captures the official Nasdaq Trader directories and SEC ticker-to-CIK file, preserves each source row, and writes exact raw sources, a gzip JSONL crosswalk, and hash/count manifest below ignored `.local-data/sec`. Set `SEC_USER_AGENT` to an application name and genuine monitored contact in parentheses before running. Each capture has a unique immutable path; the builder refuses to overwrite a capture and validates the contact with the SEC helper. It joins profiles only through an exact unique current SEC CIK match and attaches issuer-level fundamentals only to explicitly classified common listings. Punctuation-normalized joins remain held for manual review. Ambiguous, unmapped, non-common, unknown, and test rows remain visible without issuer metrics. Row retrieval time is distinct from the exchange file creation time, which is preserved as the provider's original raw string without assuming a timezone. A CIK can represent multiple common classes, so repeated issuer facts are not class-level valuation data or historical security identity.

Run `node research/audit-current-listing-crosswalk.mjs PATH_TO_CAPTURE.jsonl.gz` to verify the local artifact, each raw source line/hash, source and profile hashes, attachment constraints, and date cutoffs offline. After that passes, create a new immutable report with `node research/report-current-crosswalk-feature-coverage.mjs PATH_TO_CAPTURE.jsonl.gz NEW_REPORT.json`. The report requires timestamped source retrieval records, checks each raw source hash, and refuses legacy captures with missing retrieval times. Coverage counts only exact alias-to-CIK matches as confirmed; punctuation-normalized matches remain manual-review candidates and cannot carry issuer metrics. Unit tests run under `npm run test:research`. This current snapshot does not reconstruct past exchange membership or provide terminal security returns, and it does not clear third-party data rights for product redistribution. Do not use it as an ML training sample or change production scores.

### Prospective listing observations and current FIGI research crosswalk

`node research/build-prospective-listing-history.mjs PATH_TO_CAPTURE.jsonl.gz` consumes independently audited snapshots and writes immutable observations/change records with capture timestamps and hashes. `node research/audit-prospective-listing-history.mjs MANIFEST.json` replays those checks offline. Listing identity remains the source/exchange/symbol key; a symbol disappearing from a later snapshot is only `not_observed_in_following_capture`, never a confirmed delisting, terminal event, or zero payoff. One baseline snapshot is not a time series.

For a separate current-only share-class identifier lookup, run `node research/map-crosswalk-to-openfigi.mjs PATH_TO_CAPTURE.jsonl.gz`; `--dry-run` checks the request plan without API calls. The mapper verifies the source crosswalk, submits at most 10 exact-ticker US jobs per request, and serially delays this process to about 24 requests/minute under OpenFIGI's unauthenticated 25-per-minute, per-IP limit. Other concurrent callers behind the same IP still share that quota; the mapper honors `Retry-After`, retries transient failures, checkpoints sanitized responses, and refuses to overwrite final artifacts. Each checkpoint stores a response-body hash, but raw API responses and per-request timestamps are not retained; manifest `generatedAt` records artifact build time only. Resume by rerunning the same command. Run `node research/audit-openfigi-crosswalk.mjs PATH_TO_SHARE_CLASS_IDENTIFIERS.jsonl.gz` after it completes. It validates the complete common-listing row join and output hashes, FIGI formats, accepted-match constraints, and duplicate IDs across distinct CIKs.

Only a unique Common Stock/Equity result with exact returned ticker and a normalized name matching the SEC ticker-map issuer title receives `shareClassFIGI` as `securityId`; unresolved, multiple, and name-mismatched cases stay null. The lookup is one query per ticker, so the result is reused for same-symbol listing rows; this does not independently verify the exchange listing's full class name. SEC ticker associations are current and may be changed or incomplete; name agreement is corroborating evidence, not a permanent security identity proof. `shareClassFIGI`, `compositeFIGI`, and venue `figi` have different scopes. An OpenFIGI miss does not mean delisted: the API's default search omits unlisted equities. The provider describes FIGI identifiers as public domain, but that does not resolve rights to redistribute the Nasdaq Trader directory or the combined crosswalk. Keep these files local research pending rights review. This mapping adds no historical membership, returns, corporate-action proceeds, or delisting labels and cannot be back-joined to old ticker-price history.

#### 2026-10-28 prospective continuation

A fresh official-directory and SEC ticker-map capture was built at `2026-10-28T02:54:04.108Z` and independently audited: 13,291 listing rows, 5,305 common classifications, 5,232 distinct exact-CIK-mapped common issuers, 27 punctuation-normalized candidates held for review, and zero listing-key collisions. The capture hash is recorded in `.local-data/sec/current-listing-capture-20261028T025404.108Z-5ecacaa03fe69bff/crosswalk.jsonl.gz.manifest.json`; its audit passed after all three source payloads and their row mappings were checked. The CIK is still issuer-scoped; this snapshot cannot be used as a historical security ID map, and Nasdaq directory-data rights remain unreviewed.

Replayed the four prior captures plus this new capture through `build-prospective-listing-history.mjs`; the five-capture history replay audit passed for 66,461 observations. Across the captures it records 12 newly observed listing keys, two issuer-mapping availability changes, two listing-description changes, 20 later-snapshot absences, zero mapping changes, and zero confirmed delistings or terminal proceeds. The report is `.local-data/sec/prospective-listing-history-061aebbc70bb52d97297ccfe.json` and its manifest pins all five crosswalks. A disappearance remains an unknown observation, not a delisting label. This adds one prospective capture and does not qualify WIKI ticker rows for historical joins or model fitting.

On 2026-10-28 at `04:13:56.338Z`, a further immutable crosswalk captured 13,291 listing rows (5,621 Nasdaq and 7,670 other-listed directory rows), including 5,305 classified common listings. Its three raw-source hashes and output hash are pinned in `.local-data/sec/current-listing-capture-20261028T041356.338Z-75a3833dedb4557f/crosswalk.jsonl.gz.manifest.json`; the independent crosswalk audit passed and verified all three raw files. The correct six-capture history explicitly includes the legacy October 26 baseline plus the five timestamped capture directories. Its immutable report is `.local-data/sec/prospective-listing-history-a42bccbcec5fb4ad9c85327b.json` (SHA-256 `a42bccbcec5fb4ad9c85327b40abf11be358392f476d3d2408dbc63d1640935f`); independent replay passed for 79,752 observations, 12 newly observed keys, four mapping-availability changes, two description changes, and 20 later-snapshot absences. It confirms zero security remaps, zero confirmed delistings and zero resolved payoffs. The report produced without the legacy baseline is retained but superseded; it is not the six-capture history. These observations extend prospective collection only; Nasdaq directory-data rights, historical security identity and terminal proceeds remain unresolved, and no row is training eligible.

### Delisting outcome source snapshot and primary-evidence review queue

Run `node research/delist-outcome-review-queue.mjs` to freeze the current local delist-detection output and build a review queue. The utility copies the output CSV/JSON artifacts to a hash-addressed directory under ignored `.local-data/research/delist-outcome-snapshots/`, hashes all reference `src/` and `data/` files, pins its own code, and derives the queue from the exact pinned `delistings.csv` bytes. It rejects symlinks, out-of-workspace output locations, changed files during the snapshot, and conflicting writes. The output is a local audit artifact, not a verified payout ledger.

The 2026-10-28 snapshot is `2939fcc9411ba7a24630b1d7cedba0254fdb1fdadae3fc9aa0f6f5afdb11f222`; its queue contains 441 cases. Every queue row has `eventVerified=false` and `trainingEligible=false`. The flags include missing payoff fields, Shumway/par/default or pending values, LLM-derived payout provenance, lower confidence, missing merger consideration, and unknown event buckets. The queue retains CIK, security key, event date, SEC accession/form/date where present, source method, and row hash for follow-up. It does not independently fetch or adjudicate filings, and an event's presence in `delistings.csv` is not proof of its payoff.

The manifest deliberately keeps the current output context (`run_manifest.json`: as of 2026-09-25, `7c7e370-dirty`, 1,029 rows / 988 security IDs, 916 rows in the scorecard date window) separate from the scorecard context (same displayed as-of date, 2006-01-02 through 2024-12-29, 894 R2 endings, 362 D cases, 2,191 securities). The 22-row arithmetic difference is diagnostic only; the artifacts are explicitly not asserted to be from the same run. Current output missing fields include terminal value 349, per-share payout 518, recovery ratio 1,029, and `dlret` 38. Do not combine scorecard metrics with output rows as if reconciled. Even a filled field or a non-LLM source string still needs primary source adjudication before it can become a label.

The queue utility's synthetic tests pass with `node --test tests/delist-outcome-review-queue.test.mjs`; rerunning the real snapshot reuses its immutable hash. Independent local checks verified all 658 output/source/code/queue hashes and confirmed that all 441 rows remain explicitly unverified and training-ineligible. No target labels were created or model/production scores changed.

#### SEC complete-submission bytes for terminal-notice review

Use `python3 research/capture-sec-terminal-filings.py --review-snapshot .local-data/research/delist-outcome-snapshots/2939fcc9411ba7a24630b1d7cedba0254fdb1fdadae3fc9aa0f6f5afdb11f222 --output-root .local-data/research/sec-terminal-notice-captures` to capture the frozen queue's terminal-risk filings. The utility verifies the pinned output/source/utility hashes, allows at most 100 unique accessions, and spaces official SEC requests to no more than two per second with the declared `SEC_USER_AGENT`. It stores exact complete-submission `.txt` response bytes privately and parses SGML `<DOCUMENT>` metadata for an exact queue-form `<TYPE>` and `<FILENAME>` pair. It does not extract or interpret payout terms. Run `python3 research/audit-sec-terminal-filings.py --capture CAPTURE_DIRECTORY --review-snapshot FROZEN_SNAPSHOT_DIRECTORY` for offline URL, hash, SGML, privacy, and safety-flag replay.

The first attempt incorrectly treated `index.json` MIME/icon values (`text.gif`) as filing types. That immutable 87-index capture remains quarantined as a failed selector experiment and supplied no form matches. A later dashless complete-submission filename attempt was stopped on HTTP 404 and its temporary directory was removed; the source SEC path confirmed the complete-submission filename must preserve accession dashes. The corrected replayed capture is `.local-data/research/sec-terminal-notice-captures/20261028T031257838Z-c9aab96ce9dcf52c/`, manifest SHA-256 `1398d6759f6a2dd16d30b63a9ca4a8b640ddbe80e8c09b166cb04c4752f6ccdf`. It requested 87 unique accessions (7 Form 25 and 80 Form 25-NSE), captured 81 complete submissions with unique exact SGML type/filename matches, recorded six HTTP 404s as `complete_submission_unavailable`, and excluded 14 terminal-risk queue rows with missing/invalid accession or form. The independent audit passed and confirmed 87 requests and 81 unique matches.

The auditor independently parses each captured submission's `<SEC-DOCUMENT>` accession, `ACCESSION NUMBER`, and `CONFORMED SUBMISSION TYPE` header values and requires the accession/form to match the queue record before counting a unique `<TYPE>`/`<FILENAME>` match. It derived matching headers for all 81 captured submissions in the existing immutable batch; the older capture manifest did not store parsed header fields, so the auditor derives them directly from the hash-pinned bytes. The tests also reject mismatched accession and form headers.

These are delisting notices, not a payout ledger. The submissions generally do not establish merger consideration, liquidation recovery, or shareholder proceeds. Every captured event remains `eventVerified:false` and `trainingEligible:false`; an exact TYPE/FILENAME match locates a filing section but does not verify its terms or payoff.

#### Offline SEC filing-candidate discovery from cached Submissions responses

Run `python3 research/build-sec-terminal-payout-candidates.py` to create an immutable report from the frozen 441-case queue and the already captured SEC Company Submissions root responses. It makes no network requests. Before parsing, it verifies the frozen queue hash/size, SEC manifest sidecar, exact response bytes/SHA-256, source URL/CIK and retrieval-time sidecars. It preserves every case and reports nearby allowlisted 8-K, merger/proxy, tender, and reorganization filing metadata in a documented ±400-day window. Each candidate includes accession, filing date/form/items, primary document filename, event-day offset, and exact SEC response hash/retrieval time.

The 2026-10-28 report is `.local-data/research/sec-terminal-payout-candidates/c7638788728f9cee8d27af840d7c9279f40207fe73c85ed0bdf3e132a4642d0b.json`, SHA-256 `c7638788728f9cee8d27af840d7c9279f40207fe73c85ed0bdf3e132a4642d0b`. It retains all 441 cases; exact root response metadata covers 82 cases, 79 have one or more form/date candidates, 359 have no cached CIK response, and 362 cases have no candidate. There are 1,981 case-to-accession links representing 1,936 distinct accessions. These counts are filing-discovery coverage only; many candidates are routine or later filings, and the local root response's `primaryDocument` field is only a filename—the filing bytes are not present in this report.

The SEC Submissions capture itself is a current-vintage accession-overlay snapshot, not a complete historical filing archive or contemporaneous point-in-time filing record. The report explicitly sets `metadataVintageOnly:true`, `pointInTimeComplete:false`, `primaryDocumentAvailableLocally:false`, `discoveryStatus:DISCOVERY_ONLY`, `eventVerified:false`, and `trainingEligible:false`; it never infers payout values. Four synthetic tests pass with `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest tests/test_build_sec_terminal_payout_candidates.py`. Obtain and audit the actual candidate filing/distribution documents, then adjudicate terms and proceeds against primary sources before any outcome label can be emitted.

The strongest captured pilot is Mister Car Wash (`MCW`), event `b531bc35ff840a61f0bd626532c5403cb47c81b4a744de3366bf4e4d488b43b0`. The exact Form 25-NSE and same-issuer closing 8-K are captured and independently replay-audited. The Form 25 identifies issuer CIK 1853513 and “common stock”; the closing 8-K says the merger closed 2026-05-19, trading was suspended before that day's open, and eligible shares converted into the right to USD 7.00 cash/share. Nasdaq's primary [Corporate Actions Alert 2026-321](https://m.nasdaqtrader.com/TraderNews.aspx?id=ECA2026-321) identifies the event-date common stock by CUSIP `60646V105`, May 18 as the last trading date, and USD 7.00 consideration. The SEC Form 25 header/index also reports an “Effectiveness Date” of May 19, which conflicts with Form 25's rule-derived May 29 listing-removal date; this remains unresolved and neither date is used as the last trading date. Contractual consideration is not treated as proven holder settlement. The source delist row's $7.10 close/$7 payout is `payout_source=llm; raw_payout_source=none`. A ChartExchange historical page separately displays the May 18 $7.10 close; the private hashed capture is quarantined because provider terms offer no clear ML-training grant. A free Market History API availability capture returned no MCW ticker in its keyless US-equity catalogue and HTTP 404 for the requested May 18 hourly bar; no price was admitted as a training record. The case remains excluded from training for want of settled proceeds, independently verifiable historical validity and longitudinal continuity for the CUSIP-to-identifier mapping, rights-cleared prices, historical PIT features and mature benchmarked outcomes. The full claim ledger and pinned local source hashes are in [the MCW pilot case review](../docs/MCW_PILOT_CASE_REVIEW_2026_10_29.md).

#### Full SEC Submissions metadata capture and listing-event candidate index (2026-10-28)

The SEC provides a nightly bulk ZIP of public company-submission JSON. Download it to ignored local storage using a genuine contact-bearing `SEC_USER_AGENT`, then build the filing-candidate index:

```text
SEC_USER_AGENT='Application Name (monitored-contact@example.org)' python3 research/download-sec-submissions.py --output .local-data/sec/submissions.zip
python3 research/build-sec-listing-event-candidates.py --input .local-data/sec/submissions.zip --output .local-data/sec/listing-event-candidates-YYYYMMDD.jsonl
python3 research/audit-sec-listing-event-candidates.py --input .local-data/sec/listing-event-candidates-YYYYMMDD.jsonl
npm run test:research:sec-submissions
```

The 2026-10-28 local capture contains 996,029 CIK JSON members (5.76 GB uncompressed), including 5,405 supplemental history files; every older-history reference advertised by the main records resolved to a member in the pinned ZIP. The replayed index contains 67,178 unique Form 8-A / 25 / 25-NSE filing accessions. 20,891 repeated accession appearances across company submission contexts were consolidated while retaining each context; no conflicting form/date/document duplicates, invalid members, or missing older references remain.

This is a metadata discovery ledger only. SEC filing form codes do not prove that a security actually began or ended trading, and the accession prefix is not an issuer or security ID. No primary filing documents were fetched or parsed; class, ticker, exchange, CUSIP, security ID, listing interval, last trade, and payout fields remain null. Both build and audit set `trainingEligible:false`; the result is not a historical universe, price series, terminal-payoff ledger, or model input. SEC source and local archive/output hashes are recorded in `.local-data/sec/submissions.zip.manifest.json` and `.local-data/sec/listing-event-candidates-20261028-v4.jsonl.manifest.json`.

#### SEC Form 25 effective-date cross-check for delisting review cases (2026-10-28)

Build the cross-check from the pinned 441-case delisting review report and the hash-pinned SEC Submissions candidate index:

```text
python3 research/build-sec-form25-event-candidates.py --output .local-data/research/sec-form25-event-candidates/form25-effective-date-YYYYMMDD-vN.json
python3 research/audit-sec-form25-event-candidates.py --input .local-data/research/sec-form25-event-candidates/REPORT.json
SEC_USER_AGENT='Application Name (monitored-contact@example.org)' python3 research/capture-sec-form25-documents.py
python3 research/audit-sec-form25-document-capture.py --capture .local-data/research/sec-form25-document-captures/CAPTURE_ID
npm run test:research:form25
```

The report's exact normalized issuer-context-CIK join and candidate-date comparison found 422 of 441 queue cases linked to 507 unique Form 25 / Form 25-NSE accessions (512 case/accession links); 421 cases also match the queue's cited delisting accession exactly. The date check uses the Form 25 instruction that removal from exchange listing is effective ten calendar days after filing, and applies the same rule to amendments; candidates are retained only when the queue date is within three days of that calculated date. This is a date consistency check, not proof that the queue date is the class's final trade or that the CIK identifies the exact share class. See the [official Form 25 instructions](https://www.sec.gov/files/form25.pdf).

Report `.local-data/research/sec-form25-event-candidates/form25-effective-date-20261028-v4.json` has SHA-256 `64dc738626f93cc297ac244f0736280ddc52f28ba084162103289b8b4f7df7fc`; its deterministic replay audit passed. All 422 matches remain `eventVerified:false`, `securityIdentityEstablished:false`, `terminalProceedsEstablished:false`, and `trainingEligible:false`. The submission index currently contains 21,498 Form 25 family accessions overall; only the 507 cross-linked accessions are selected for bounded primary-document capture. Complete-submission captures validate accession, form and primary-document filename; those metadata checks alone do not review the document body or establish the actual class, effective event, final trading date, or holder proceeds.

The captured complete submissions were mechanically parsed into `.local-data/research/sec-form25-document-review/form25-document-fields-20261029-v12.json` (report SHA-256 `a048a9cba234f5fd824ad9f871c77053274fdb35aa9740a74118de12ff514073`; manifest SHA-256 `0190377897cdf2a8aec680215ae72c5c12b57bdb8e7fe4acf77f980f015eb6b2`). Independent replay validates all 507 source submissions and extracted records: 492 XML and 15 HTML primary documents; 494 class-description fields extracted; all 492 XML issuer CIKs agree with linked queue issuer context, while the 15 HTML records do not supply an issuer CIK. A lexical triage puts 390 class descriptions into common/ordinary wording review, 23 mixed wording, 76 non-common-instrument wording, 5 other wording, and 13 missing text. The report includes explicit queue-event IDs/source-row hashes and source locators constrained to semantic XML parent and field tags. Of the 494 extracted class descriptions, 492 XML values match text in their exact source field context; two HTML locations remain unavailable and 13 descriptions are absent. Entity references are decoded only inside the source-field range; a coincidental occurrence elsewhere cannot become a field locator. These are mechanical locators, not human verification or proof of instrument identity. The attachment scan found 70 lexical trading-suspension/cessation candidates in 69 filings, with 169 nearby date strings. A punctuation/paragraph heuristic finds 97 date strings within the same approximate sentence as 68 phrases. It handles tested `Inc.`/`Corp.` sentence endings and continuations, `U.S.` and month abbreviations, single-letter company classes followed by sentence starts, and LF/CRLF paragraph separators; following-token checks use a bounded 128-character lookahead. This remains a heuristic, and sentence proximity does not determine the date's meaning or whether it is a last-trading date. The per-attachment phrase cap is 50, with totals and truncation flags; no current attachment is capped. All candidate strings require source review and may be irrelevant or contradictory. No share class or security identity was human-verified, and every record remains `eventVerified:false` and `trainingEligible:false`. Neither Form 25's effective removal date nor these body fields establish last trade or terminal proceeds. SEC document/text delimiters are parsed only as line-level SGML control lines; malformed blocks fail closed. Recorded hashes and sizes describe captured TEXT payload bytes. The Form 25 extractor regression suite passes 26/26 and independent extraction replay passed. The raw document-capture reconciliation is `.local-data/research/sec-form25-document-review/form25-primary-document-metadata-20261029-v3.json`; its replay found all 507 primary documents, with zero unresolved captures.

#### Seventh prospective listing capture (2026-10-29 local)

An additional current-only Nasdaq Trader/SEC ticker-map capture was acquired at `2026-10-28T22:39:23.766Z` UTC in `.local-data/sec/current-listing-capture-20261028T223923.766Z-13873968ba2bfc0d/`. Its compressed crosswalk SHA-256 is `8d0869f88bdb14982701a22e3cbde7733cfd3f9d4e976accb2a9a4e4dd88a856`; manifest SHA-256 is `5ff7da2ef6d3e67e4a96c560bc413bf63337795ee75d0e2d4a8c75880a1f7c81`. The independent crosswalk replay passed for all 13,287 rows and three raw sources: 5,617 Nasdaq rows, 7,670 other-listed rows, 5,305 common listings, 5,253 exact-CIK common listing rows, 27 normalized candidates held for review, and zero listing-key collisions. SEC CIK remains issuer-scoped, and the manifest retains `review_required_before_training_or_redistribution` for exchange data.

Replaying the October 26 legacy baseline and all six timestamped captures passed with 93,039 observations. The history recorded 13 newly observed listing rows, 4 issuer-mapping availability changes, 2 description changes, and 25 later-snapshot non-observations; it found zero permanent security remaps, confirmed delistings, or terminal payoffs. The replay report SHA-256 is `5dddc3919315e87d6dc4af3c4a440f908bf8791473f01f519d684cd08a99baca`; manifest SHA-256 is `240c44907c997237d7d40e3c536faa9f93178d8bfc8e4be5fe20ef0e826766a8`. A latest-capture issuer-only overlay was built from SEC feature events as of the capture timestamp and independently replay-audited: 13,287 rows; 4,874 with prior issuer state; 5,253 exact common rows; 379 without prior SEC state; 8,034 withheld; no listing receives class-level issuer metrics by inference. Its gzip SHA-256 is `3a156a7453a42ca000d530607aac0cb7e23ed445f0d8f4e4216e733a85ff577d`; it remains `trainingEligible:false`. These new observations improve prospective continuity only; they do not close historical membership, rights, security-level prices or terminal proceeds.

#### SEC priority candidate filing capture (2026-10-28)

`research/capture-sec-candidate-filings.py` selects a smaller ±30-day subset: 8-K/8-K/A items 1.01, 1.03, 2.01, or 2.04, plus merger/proxy forms. It validates each complete-submission accession/form header and exact primary-document filename against the hash-pinned report; all links to duplicate accessions are preserved. The offline auditor, `research/audit-sec-candidate-filings.py`, replays selection, submission hashes, headers, SGML matches, path/privacy constraints, and eligibility flags. Transient HTTP 429/5xx, interrupted reads, and connection/timeout errors are retried at most four times with backoff; accession count and HTTP-attempt count are recorded separately. Request pacing remains <=2/sec.

The immutable capture `.local-data/research/sec-terminal-candidate-filing-captures/20261028T032832208Z-0486a305be27f680/` contains 96 accession records covering 97 event links. Thirteen complete submissions have exact primary-document metadata matches; 83 accessions returned SEC 404 and remain unresolved. There were 101 HTTP attempts. The independent audit passed with manifest SHA-256 `7079b014ee1d4d5fada47a22b616e2644c7758d7297d32f59b51956d7d12f10d`. These filing records remain discovery-only and do not establish shareholder proceeds or model labels. All discovered Python tests pass 72/72 with the pinned `pyarrow==21.0.0` loaded from `/tmp`, `npm run test:research` passes 113/113, focused SEC capture tests pass 12/12, Python compilation passes, and `git diff --check` passes.

The first content triage covered only 13 downloaded documents because the capture built SEC archive paths from accession prefixes. Its report that 83 other records were 404s is invalid: those requests used the wrong archive CIK for filing-agent accessions. Do not treat that 404 count or the 13-document review as complete. The corrected issuer-CIK capture and full-batch content review below supersede it.

#### Corrected SEC archive CIK resolution and complete candidate capture (2026-10-28)

SEC archive paths must use the issuer/archive CIK supplied by the pinned source event, not necessarily the first ten digits of the accession. For example, accession `0001104659-17-069547` is archived under issuer CIK `1331875`; the accession prefix is a filing-agent CIK. The first run requested `/data/1104659/...` and incorrectly recorded 83 404s. The updated selector obtains every archive CIK from the source event link, tries all distinct linked issuer CIKs when an accession is shared, records each path/status/retry, and preserves the exact successful URL. The offline auditor independently replays the source-CIK set and every attempted URL.

The corrected immutable capture is `.local-data/research/sec-terminal-candidate-filing-captures/20261028T033832225Z-2e3116da258402e2/`, manifest SHA-256 `0f2335e3016e3bfeff76da3a2810b4f7b1b066cfc566799bde91d3833bb39ce9`. All 96 accessions returned complete submissions and all 96 passed exact accession/form-header and primary-document TYPE/FILENAME matching, covering 97 case links; 96 HTTP requests were made. Independent replay passed with zero unresolved accession records. This replaces the prior 13/83 result.

One locally captured 8-K, accession `0001104659-17-069547`, is linked to the FNFV queue event and states that, at 5:00 p.m. ET on 2017-11-17, each outstanding FNFV Group common share was redeemed for one Cannae common share. This is primary evidence of transaction mechanics; it is not yet a realized return label because price/return cutoff, fractional-share cash treatment, the exact security-history join, and later investable outcome calculation still require separate reconciliation. Another issuer-level candidate, accession `0001331875-17-000104`, describes a 0.3066322 New Black Knight share distribution to FNF Group common holders; that is a different tracking-stock class and is not evidence of FNFV proceeds. CIK-only filing searches can cross classes and must never promote their candidate hits without primary text-level class checks. The complete offline review of all 96 documents is [SEC_CANDIDATE_FILING_TRIAGE_2026_10_28.md](../docs/SEC_CANDIDATE_FILING_TRIAGE_2026_10_28.md); it records evidence class and per-case requirements, assigns no labels, and keeps every event unverified/training-ineligible.

As a contained outcome-path check, a full exact-symbol scan of the local WIKI Prices CSV found no `FNFV` or `CNNE` rows. Therefore this locally available price file cannot value the FNFV-to-Cannae distribution or support a 183-day return label for that case.

After the archive-CIK and retry-budget corrections, focused candidate/terminal capture tests pass 16/16; the full discovered Python suite passes 76/76 with pinned `pyarrow==21.0.0` loaded from `/tmp`; `npm run test:research` passes 113/113; Python compilation and `git diff --check` pass.

#### Supplemental SEC candidate filing capture (2026-10-28)

The priority capture covers the original 96 unique accessions / 97 event links in a ±30-day window. To fetch the other form families from that same pinned window without recapturing those 96, run `SEC_USER_AGENT="Small Cap Radar local research (monitored-contact@example.org)" python3 research/capture-sec-candidate-filings.py --selection-profile supplemental-30d`. This profile is pinned to the SHA-256-verified priority manifest and selects only 425, DEFA14A, SC 13E3/A, SC 14D9/A, SC TO-I, and SC TO-I/A accessions not already in that capture. It makes no inference from a missing filing or form discrepancy.

The downloader streams in bounded chunks, rejects declared or observed responses larger than 256 MiB, and caps one capture at 1 GiB. Its private manifest records both limits and aggregate captured bytes; the offline auditor recomputes file sizes/hashes, selector decisions, the pinned exclusion set, SEC submission accession, header form, document TYPE/FILENAME, and safety flags. SEC header form names with spaces are supported. A matching accession with a header-form discrepancy is preserved as unresolved evidence; an accession mismatch still aborts and removes the temporary stage.

The 2026-10-28 supplemental capture is `.local-data/research/sec-terminal-candidate-filing-captures/20261028T040434414Z-e75c89902683d367/`, manifest SHA-256 `ee7e2d17ddf4bba0dbdaf2e0831ead8cb7c16ab79a3aa1e03f5a7adc59ef3939`. It contains 116/116 submissions covering 117 event links, captured 75,964,170 bytes total, and passed independent offline audit: 112 exact primary-document matches and four unresolved `SC 13E3/A` metadata vs. `SC TO-T/A` header discrepancies. All rows remain `eventVerified:false` and `trainingEligible:false`; a captured merger/proxy/tender filing is not a payout label. Run `python3 research/audit-sec-candidate-filings.py --capture CAPTURE_DIRECTORY` to replay either the priority or supplemental capture. Supplemental document-level review is split into [part 1 (indices 0–38)](../docs/SEC_CANDIDATE_FILING_SUPPLEMENTAL_TRIAGE_PART_1_2026_10_28.md), [part 2 (indices 39–77)](../docs/SEC_CANDIDATE_FILING_SUPPLEMENTAL_TRIAGE_PART_2_2026_10_28.md), and [part 3 (indices 78–115)](../docs/SEC_CANDIDATE_FILING_SUPPLEMENTAL_TRIAGE_PART_3_2026_10_28.md). These reviews are discovery notes only and make no payout-label assignments. Current verification: focused capture tests 22/22; full Python suite 93/93 plus 3 subtests using pinned `pyarrow==21.0.0`; research JavaScript suite 113/113; both capture audits pass; Python compilation and `git diff --check` pass.
## Quarantined historical CSV row binding

The local HistoricalData.net sample is limited to evaluation and remains excluded from training. To verify that selected KO dividend values refer to exact physical source rows in the captured CSV, run the aggregate binding audit to a new report path:

```bash
python3 research/audit_historicaldata_row_binding.py --output .local-data/research/source-row-binding/historicaldata-ko-sample-2022h2-next.json
```

The audit first rechecks the captured ZIP and provider manifest, then checks the KO CSV file digest, physical row number, row digest, event date, and raw dividend fields. Its report omits prices and explicitly sets `authenticity: NOT_ESTABLISHED`, `rightsStatus: EVALUATION_ONLY_NOT_TRAINING`, and `trainingEligible: false`. It does not create a panel row or satisfy the Opportunity learner's evidence contract.

`opportunity-rolling-fold-plan.mjs` independently derives the three historical stability-fold cutoffs and membership digests from ordered, two-pass SQLite row replay. It verifies indices and counts, hashes the ordered panel on each pass to reject drift, applies the same valid/safety and label/benchmark maturity rules, and compares its result with the legacy in-memory reference before any streamed stability fit. Synthetic parity tests also cover short panels, row reordering, truncation, and between-pass mutation. This removes the in-memory scan as the fold planner's sole source of membership, but other learner stages still retain parsed rows and metric arrays; the learner is not yet fully streamed.

`final-test-replay-lifecycle.mjs` owns the post-fit sequence: claim the final-test ledger, score only after a well-formed successful claim, and always attempt temporary-store cleanup. Denied or failed claims never score; replay errors preserve the claim and return no metrics; only `CLEANED` and `CLEANED_AFTER_RETRY` count as successful cleanup, while unknown statuses suppress metrics and weights. Seven focused tests cover success/order, overlap denial, replay failure, cleanup failure, ledger exceptions, malformed claims, and unknown cleanup states. `runLab` uses this helper for Opportunity. The end-to-end admitted-panel success case remains untested because current data gates block the learner before any final-test claim.
