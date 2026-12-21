# Ongoing stock-adviser research task

For work on the local stock-rating / machine-learning adviser, read [`docs/STOCK_ADVISER_TASK_HANDOFF.md`](docs/STOCK_ADVISER_TASK_HANDOFF.md) first. It records the user's objective, operating expectations, constraints, verified current state, and the next steps.

Keep the user's main objective intact: build and locally train a sound, evidence-backed stock-selection model from eligible data, then verify it thoroughly before any deployment. Do not mistake a subtask for completion of that objective.

When continuing this task:

- Continue from the handoff and current repository state. Do not restart completed work, overwrite the user's broad working tree, or stop after merely describing a plan.
- Work in explicit waves and parts. Finish each authorized part, inspect its result, and run its focused checks before moving on. At wave boundaries, review remaining requirements and blockers.
- Find and fix implementation/test failures autonomously when a safe route exists. If a path is blocked, investigate alternatives and continue independent work; ask only for information that cannot be established safely from the repository or public primary sources.
- Use parallel agents for independent audits or research when useful; give bounded tasks, avoid overlapping edits, inspect all results, and validate their findings in the main workspace.
- Preserve fail-closed data, licensing, point-in-time, identity, delisting, cost, leakage, and evaluation gates. Never fabricate inputs, approvals, metrics, probabilities, or success rates. Do not loosen gates just to make a model train.
- The user's “free only” constraint applies to new datasets, APIs, libraries, and services. Verify current terms and technical suitability before admission. A free endpoint or an open-source repository does not automatically grant rights to its underlying market data.
- Keep model training local on this device. Do not deploy until the user separately authorizes it after the data, model, and validation requirements are actually satisfied.
- The user expects every response to end with **What I did** and **What I need to do next**.

These instructions apply to the stock-adviser task; follow the user's intent if they clearly request a different task in this repository.
