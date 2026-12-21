# Review of the first new-method lists (2026-12-21)

Read-only study of production after release 2 (rating spec `2.2.0-sector-models`, rubric hash `898e082`).

## The system worked end to end
| Run | What happened |
|---|---|
| `ac9cd5f8` early list (Dec 19) | Refused by the floor as designed: `rated 13.6% (509 of 3744)`; it reused older rows without sector facts. The previous list stayed. |
| `ac9cd5f8` full scan (Dec 19 13:46 → 16:40 UTC, 2 h 54 m) | Published: 2,742 rated, 1,223 partial, 1,920 insufficient, 1,764 not rated. |
| `5bd177e7` early list (Dec 20) | Published 10 minutes in (2,540 rated, 1,377 partial): it reused the facts of `ac9cd5f8`. |
| `5bd177e7` full scan (Dec 20 16:40 → 19:22 UTC, 2 h 42 m) | Published and served: 2,754 rated, 1,216 partial. Prices are the Friday Dec 18 close. |

Scores of the 3,970 rated or partial rows: min 2.8, p10 27.3, median 49.1, p90 66.5, p99 77.9, max 88.1 (the old list had median about 2 and max 42).

## Fairness problems found
1. **Financial models score high.** Median score by model: bank 61.9, insurer 59.1, operating 50.2, utility 50.5, REIT 50.9, financial 49.0, loss-making 41.6. Banks and insurers hold 58 of the top 100 (bank 39, insurer 19) though they are 10% of rated rows. Peer grades are within a family, so each family should centre near the same level; the absolute curves of the bank and insurer models are too generous.
2. **Collapsing nano-caps rank high.** PAVS (#23, cap $2.3M, 12-month return −99.9%), BLIN (#19, $7M), JDZG (#53, $0.65M, −99.98%), MTEX (#38, $5M), CLPS (#60, $2k/day traded) score 73–78. PAVS and JDZG get downside risk 10/10 and valuation above 8.8/10. Across all rated rows, stocks under $50M cap or under $100k/day median 39.9 against 51.5 for the rest, so the problem is in the tail, not the average: 12 of the top 100.
3. **Crypto-treasury companies are rated as financial firms.** PURR (Hyperliquid Strategies, #6, 81.3) and HSDT (#50, 73.8) are SIC 6199 and pass as `financial`; the asset-holding rule (digital assets ≥ 50% of assets) did not fire because their filings do not tag the holdings it reads.
4. **Implausible 12-month returns.** 166 rated rows have a 12-month return ≤ −95% or ≥ +300% (AGL +483%, AMTD +899%, AXG −100%, ARAI −99%), all from the split-adjusted Yahoo chart. Most look like reverse splits that were not adjusted. They feed the timing and downside factors.

## Proposed fixes (need a rubric change and one new scan)
1. Calibrate each family to a common centre: grade the final family score as a percentile within the family (shrunk by peer count) before mixing families, or rescale the bank and insurer curves so their median matches the operating model's.
2. Downside risk: a 12-month loss beyond −90%, a price under $1 or a market cap under $10M cannot score full marks; trading under $100k a day caps the score as partial, never top-tier.
3. Treat an implausible 12-month return (beyond −95% / +300%) as unverified: re-check against the split events, else leave the factor out (coverage falls) rather than scoring it.
4. Asset-holding: also mark issuers whose SEC filings or name state a digital-asset treasury strategy, and SIC 6199 companies whose assets are mostly one traded asset.

## Fixes applied (release 2.4, rating spec 2.3.0)

Each fix was tested on a local replay of the live list (`5bd177e7`, 7,649 rows); unchanged code reproduced production exactly (0 differences).

| | Before (Dec 20 list) | After (replay) |
|---|---|---|
| Banks in the top 100 (11.5% of rated) | 39 | 10 |
| Insurers in the top 100 (4.0%) | 19 | 10 |
| Operating companies in the top 100 (39%) | 6 | 30 |
| Shares under $50M or under $100k/day in the top 100 | 12 | 1 |
| Operating companies with intrinsic-value grade 0 | 968 of 973 | only those with current losses (581) or no DCF |

1. **Intrinsic value** (the main cause of the skew): the base case used a 14% return and 12× earnings, so the median profitable company was valued at 29% of its price and graded 0. Now 10% and 15× (long-run market levels) and a continuous grade of value ÷ price.
2. **Family calibration:** factor grades of bank, insurer, REIT, utility and financial models are lowered to match the operating model at the 65th percentile (the upper middle where the ranking is decided). Matching medians left 1 bank in the top 100; the 80th percentile left 18. Families are never raised; management and timing are not calibrated.
3. **Market risk:** a 12-month loss beyond −50%, a market value under $100M or a price under $1 caps downside risk (PAVS: 10/10 → 0).
4. **Thin trading:** under $150k median daily dollar volume, a share keeps its score but ranks with partial ratings, labelled تداول ضعيف.
5. **Crypto treasuries:** the SEC bulk copy is rebuilt whenever its concept filter changes; PURR, MSTR and the others are then asset holders without a score.
6. **12-month returns** were checked: JDZG's split-adjusted 52-week high of $20,300 against a $1.08 price shows the history is adjusted; the extreme returns are real reverse-split collapses, now handled by the market-risk cap rather than discarded.

## First live list under 2.3.0 (scan `c245167c`, 2026-12-21)

| Top 100 | Replay | Live |
|---|---|---|
| Operating | 30 | 31 |
| Loss-making | 25 | 26 |
| Financial | 12 | 12 |
| Insurer | 10 | 10 |
| REIT | 10 | 10 |
| Bank | 10 | 8 |
| Utility | 3 | 3 |

PURR, MSTR, BMNR and HSDT have no score (asset holders). One problem remained: JDZG ($0.65M, −99.98% in a year) ranked 79th with valuation 10/10, because a nearly erased price makes every price ratio look cheap. Rating 2.3.1 applies the market-risk cap to valuation as well (replay: tiny companies in the top 100 1 → 0, family shares unchanged). The browser check also refused thin-trading partial ratings (PAVS sheet); fixed in the same release.

## Full list under 2.3.1 (scan `c9adc334`, 2026-12-21)

Revision 30153, rubric `f1eb6727`, published about 18:20 UTC. Ratings: rated 2,331, partial 1,649, insufficient 1,906, not rated 1,766. Top 100 by family: operating 31, loss-making 26, financial 12, insurer 10, REIT 10, bank 8, utility 3, the same as the 2.3.0 list and the replay. No company under $20M in the top 50/100/200 (2.3.0: 0/1/1) and no share under $1 in the top 100. JDZG fell to 36.31 (valuation 0), PAVS is partial thin-trading at 38.16, and PURR, MSTR, BMNR and HSDT stay unscored asset holders. The two top-100 names down more than 50% in a year are BLDP ($404M, cash-rich, downside capped at 8) and INTU ($73B); neither is a tiny-company artifact. The top five are INVA 83.77, TIPT 79.47, CPT 78.66, KGC 76.17 and ACT 76.16.
