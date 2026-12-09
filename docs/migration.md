# DSH compatibility and profile migration

The current source targets official, unmodified DSH `0.2.3-alpha.3` and `0.2.3-alpha.4`. RC.1–RC.5 and Alpha.2 remain historical data formats. The historical preflight below retains its original target and evidence requirements.

## Feature boundary

New tasks use native delegation. DSH's `llm-retry` applies the provider's retry policy within the same child Session before completion notification. The legacy AgentDeck `childContinuation` option defaults to `{ enabled: false, maxContinuations: 1 }`. A saved explicit `enabled: true` still asks for the legacy settlement and text-mutation contracts. Both stock hosts refuse those starts with `AGENTDECK_CONTINUATION_DEPENDENCY`. Existing enrollment records and their migration restrictions still apply.

## Forward reopen from Alpha.3 to Alpha.4

Use the same AgentDeck archive on both hosts. Stop the Alpha.3 host, preserve the source data, and test the copy before adopting it. The SQLite provider records the absolute database path in its Session markers. Use an isolated test layout that preserves this path across the two process runs, with `recovery: report` for the target open. The release gate exercises both official Session persistence backends and validates a manual continuation of the original child.

## Before opening historical data

Keep the source profile with its matching runtime. Stop all writers before making a consistent copy. Check in the compatible source environment and repeat on the stopped copy, before any target open or Session resume. Never run different DSH versions concurrently against the same profile.

Call `preflightMigration(ctx, sourceVersion, { inventorySessionIds, signal })` from `dsh-agentdeck/migration` in an isolated compatible Host with `storageDomain` and raw `sessionPersistence` services. `inventorySessionIds` must return every stored Session ID, including ones with unreadable headers, from an independent inventory of the same stopped source or copy. The official JSONL and SQLite `sessionPersistence.list()` calls can omit unreadable entries. If your source environment cannot provide a complete independent inventory, preflight is unavailable for that profile.

The helper compares both inventories twice, reads raw logs, and verifies AgentDeck run, snapshot, child, preset and workspace references. It closes its handles and preserves stored identities, budgets and snapshots. Legacy storage reads may import older storage, so perform those reads on the preserved copy. Keep writers stopped and the checked copy closed until the target is ready to open it.

Every legacy continuation or work row, including settled or cancelled rows, refuses the entire profile because the adapted-host receipt protocol is unverified. An ordinary human followup can pass when the raw native inbox history proves that it was durably admitted as a user message or explicitly cancelled. Stock RC.5, Alpha.2, and Alpha.3 relays within a verified native Session tree and completion notices from a direct child can pass when the receiving log proves a matching durable message append after the inbox claim. A fork with inherited native input needs an exact prefix match against an already verified stored log. Its inherited native input must be settled by the fork cut. Pending input, uncommitted claims, and unknown receipt formats refuse the profile even without a matching AgentDeck row. Preserve the source records for investigation by the original runtime owner.

A positive inventory result checks only the supported evidence above. It does not establish that a particular historical preset can resume under the target. Verify its materialized native tool registry, exact role guard, immutable policy, working directory and actual request budget in the isolated copy before adopting it. Unprovable history remains on the source runtime.

## SQLite profiles only

Copy the database together with the matching WAL/SHM state while all writers are stopped, or use the storage provider's supported consistent backup. Configure the documented `recovery: report` behavior before the first target open. If report mode cannot be enforced, stop. Default replacement recovery can rename an unreadable database and start empty, which is not migration success.

Alpha.3 upgrades the SQLite schema from 1 to 3. Earlier runtimes cannot reopen the upgraded database. Compare the saved Session inventory and required parent/child/snapshot references after opening; startup alone is insufficient. Roll back using the untouched copy with its matching source runtime. JSONL profiles do not need the SQLite-specific checks.

## Verification

Run TypeScript checking, the full suite with BrowserSkill fixtures, package-resource checks, and the same-archive isolated cold-boot gate described in [validation](validation.md). Runtime unit fixtures and deterministic model adapters do not establish real GUI behavior or model quality. Exercise the installed candidate at the existing GUI only when that GUI actually runs the target version. No shared runtime/profile upgrade is implied by these development checks.
