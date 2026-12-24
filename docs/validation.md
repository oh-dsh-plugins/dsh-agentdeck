# Verification scope

[English README](../README.md) · [中文说明](../README.zh-CN.md)

## Compatibility verification

For AgentDeck `0.4.0-rc.2`, require four stock hosts, six forward pairs × two storage backends, and no skipped tests. CI also builds against `0.4.0-alpha.1` on macOS and runs the compatibility and migration contract suites. The workspace checks cover system aliases, project redirects and stale receipts after either `working-directory/change` or `workspace-root/change`. These checks do not certify live Web rendering.

The current source targets official DSH `0.3.0-rc.3`, `0.3.0-rc.4`, `0.3.0-rc.5` and `0.4.0-alpha.1`, with Node `>=24.22.3` subject to DSH's own engine range. Each test uses an exact stock SDK. Historical results below retain their original scope.

Make `pnpm` available to the native plugin manager. The default uses native same-child request retry. The separate legacy continuation option is off by default and refuses an explicitly enabled start when the native contract is missing. See [migration eligibility and SQLite first-open requirements](migration.md).

Build and pack once, then run the isolated 0.3.0-rc.3 through rc.5 and 0.4.0-alpha.1 checks:

```sh
npm run build
mkdir -p artifacts
npm pack --ignore-scripts --pack-destination artifacts
npm run test:compatibility -- --require-full-support
```

The runner checks the installed archive integrity, native entry resolution paths and exact host versions, loads the public package entries, and enables BrowserSkill fixtures with a local runner. It clears NODE_PATH/NODE_OPTIONS. No live profile, browser, credentials or paid provider is needed. The same bytes are used by every host cell. Tests exercise native authorization denial, caller identity, cancellation, completion, Team coexistence, normalized model metadata, unknown shapes and the existing Client contracts.

The runner installs the exact archive with each native DSH plugin manager and cold boots a disposable profile. It checks shared SDK identity and observes a child start with one parent completion notice in that profile. Each cell also typechecks against its own SDK, loads the public entries and runs the full regression suite. Logs and fresh cells remain under the task-owned `--root`, which defaults to `.agentdeck-dev/compatibility`. `--archive` selects the candidate. `--versions` takes comma-separated exact targets. A single-host result is partial and cannot pass the release gate.

`fullySupported` requires successful same-child native request retry and parent Programmatic Tool Calling (PTC) on all four hosts. It also requires separate forward cold reopens for each ordered forward pair with native JSONL and SQLite, preserving the original Session IDs, snapshot, override and result and delivering the new continuation message to the original child. The `legacyContinuationContract` report covers the explicitly enabled legacy option. Module errors, malformed reports, failed tests, skips, cancellations and TODO tests fail the gate. A root accepts one check at a time. Starting a new check in that root clears the previous `results.json` and preserves the logs. Use a fresh `--root` for a parallel run or when an interrupted run leaves `.compatibility-running` behind. Release requires `fullySupported: true`. CI preserves results and logs as `dsh-compatibility-results`. Real browser rendering is checked separately.

## Recorded baseline

AgentDeck 0.2.4 was exercised with DSH 0.2.2-rc.3, Node.js 24, and BrowserSkill 0.5.0 for the optional browser path. The full local suite passed **173 tests, zero failures and zero skips**. TypeScript checking and package resource validation also passed. This records observed validation, not a promise of compatibility with other DSH releases or model gateways.

Current CI runs source checks and the two-host same-archive matrix with isolated BrowserSkill fixtures.

## Historical source verification — 0.2.7 progressive batch setup

AgentDeck 0.2.7 was checked locally against DSH 0.2.2-rc.3 with an isolated BrowserSkill 0.5.0 fixture installation. Client syntax checking, TypeScript checking, the source/client build and package resource validation passed. The full suite reported **251 tests: 244 passed, zero failures and 7 skipped**; the skips are optional BrowserSkill cases unavailable without the installed package/module base. This is a separate source result, not a replacement for the historical 0.2.4 live baseline above.

New checks cover strategy normalization, complete independent candidates and explicit defaults, resource migration, declaration-sensitive no-op detection, minimum/unknown candidate capacities, browser image filtering, conservative scope, progressive controls, exact metadata prefill and stale-consent fencing. AI proposal coverage uses a deterministic stream fixture to verify the selected authorized generator route (with active Session fallback), role responsibilities and constraints reach the prompt, strict JSON becomes a read-only proposal, unavailable generator/candidate routes are rejected, inherited/default and auto entries use the same proposal path, and the accepted proposal still traverses preview/apply preflight. A native authenticated HTTP roundtrip exercises the actual Client controller, Host, isolated JSON storage, an inherited descendant, per-role impact acceptance (including an inherited role named `constructor`) and candidate-to-inherit migration with zero model requests. A partial-save regression proves transient prefix impacts still require acceptance when final resources match, and preserves the actual intermediate state after an injected later-write failure.

The Client panel tests render its real function through a small host-React element recorder; they do not establish DOM layout, visual quality or browser accessibility. Local validation did **not** install this change into an existing GUI/profile or run live-browser checks. Publication is handled separately by the tagged Release workflow, not established by these tests. No paid model calls were made. A bounded independent static review covered the new strategy helper and Host preflight contract; integration and final source verification were performed locally.

## Executable coverage

- Definition/YAML validation, deterministic inheritance and revision identity, cycle/error isolation, schema 1/2 transitions and array/output overrides.
- Context arithmetic, unknown output/window handling, native compaction mechanics and total-input ceilings.
- Candidate pools, Session authorization, output precedence and preservation of selected parameters across cold continuation.
- Real native AgentLoop, private ToolExecutionPipeline delegation, policy/capacity denial, accepted-start reconciliation, completion, cancellation and Agent Teams coexistence.
- Tool masking, exact caller ownership, pinned helper checks, complete instructions/skills, storage durability and serialized save/reset validation.
- Client request planning, cancellation/deadlines, stale-reply fencing, draft preservation, provider/model options and revision-matched readiness display.
- BrowserSkill readiness/configured CLI path, exact child session receipts, normal/cancel/disposal cleanup, including cancellation after successful tool-body execution.

Native harnesses use a deterministic local model adapter. They do not send paid provider requests or establish model-answer quality. PTC pipeline tests verify private lookup with the real parent actor. The additional full-program fixture reports a diagnostic and verifies no child acceptance if the OS returns `sandbox-unavailable`; that branch does not prove a successful PTC program run. Inspect its log before claiming full PTC execution acceptance.

## Historical local native prerequisite and archive validation

The continuation implementation uses native cooperation when the host exposes the required public contract. The optional preparation scripts support compatibility investigation in task-owned native source checkouts. Native-adapted results remain distinct from unmodified-host results and do not change the normal npm installation path.

`prepare-native-prerequisites.mjs` creates private local archives for the six cooperating packages: Agent contracts, AgentLoop, subagents, delegation tools, filesystem contracts and filesystem tools. It keeps the selected published version's dependencies and exports, records source/artifact digests and original registry metadata, and explicitly labels the result as adapted. Sharing an RC.2–RC.5 build requires an exact Git comparison of all six original package source trees. RC.1 and Alpha.2 require separate implementations. The script does not build a native checkout, publish a package or modify an installed host.

```sh
node scripts/prepare-native-prerequisites.mjs \
  --source /absolute/task-owned-native-source \
  --versions 0.2.2-rc.2,0.2.2-rc.3,0.2.2-rc.4,0.2.2-rc.5 \
  --output /absolute/new-native-artifact-directory
```

`prepare-native-host.mjs` installs the original published CLI and a complete SDK with those private prerequisite archives into a new, empty install project. Standard npm dependency overrides select one native dependency closure; identity checks reject duplicate native/registry instances. It does not edit the CLI manifest, implementation files, an existing installation or an active profile. Its preparation receipt is not behavioral acceptance.

```sh
node scripts/prepare-native-host.mjs \
  --prerequisites /absolute/native-artifact-directory/native-prerequisites.json \
  --version 0.2.2-rc.5 --output /absolute/new-isolated-host
```

`verify-native-cli.mjs` runs the 22 real CLI boundaries against one SHA-256-bound AgentDeck archive and freshly prepared installed hosts. It covers the finite budget, meaningful committed writes versus whitespace/no-op writes, manual input, uncertain receipts/effects, final acknowledgement, restart and TypeScript/Python owner shutdown. Matching Python SDK references are exported from each exact official Git tag, not taken from another host version. Select all six frozen versions for full CLI coverage; a `--versions` subset is explicitly partial and cannot finish the six-host behavior gate. Ordinary regressions, recorded replay and GUI acceptance remain separate gates; the retained round-5 evidence covers all three. `--keep-hosts` retains the owned closures for those later checks; otherwise successful host closures are released after verification.

For a single prepared host, `verify-native-profile.mjs RECEIPT ARCHIVE NEW_OUTPUT` additionally uses the original native plugin-management command to install the archive and cold-boots its real profile. The profile probe verifies the loaded native module provenance, subagent/filesystem capabilities and actual loop identity after the runtime's normal profile bridge has resolved dependencies. No private resolver or prototype patch is used.

Installed-host CLI fixtures require `AGENTDECK_NATIVE_HOST_ROOT`, `AGENTDECK_NATIVE_HOST_RECEIPT`, `AGENTDECK_ARCHIVE` and `AGENTDECK_ARCHIVE_SHA256`. Python cases also require `AGENTDECK_PYTHON_SOURCE_ROOT` matching that host. A live installation without the owned preparation receipt is rejected. Source-build fixtures remain available through `AGENTDECK_NATIVE_SOURCE_ROOT`, but their results alone do not prove distributable archive compatibility.

### Installed six-host baseline and upgrade gates

The historical 0.3.2 runner accepted the same verified prerequisite descriptors. Run this archived command from the 0.3.2 source checkout. The current runner supports the stock 0.3.0-rc.3 through rc.5 and 0.4.0-alpha.1 matrix described above.

```sh
node scripts/verify-compatibility.mjs \
  --archive /absolute/path/to/dsh-agentdeck-0.3.2.tgz \
  --root /absolute/path/to/new-matrix-root \
  --native-prerequisites /absolute/path/to/rc1/native-prerequisites.json,/absolute/path/to/rc2-rc5/native-prerequisites.json,/absolute/path/to/alpha2/native-prerequisites.json
```

The adapted mode prepares independent normal npm projects, retains original CLI integrity, and binds linking, entry checks and profile boot to that project's hoisted module closure. A module hint cannot redirect a peer that the selected CLI actually resolves elsewhere. The runner keeps all ordinary tests, native capability checks, profile checks, RC.1 → RC.5 persisted continuation and RC.5 → Alpha.2 inherited/moved workspace checks. Its results explicitly distinguish native-adapted and unmodified hosts. It releases only its marked rebuildable host directories after success.

The recorded-session harness may be separate from the receipt-bound installed backend. Set `AGENTDECK_SNAPSHOT_HARNESS_ROOT` to the task-owned native checkout supplying Vitest and normalization helpers, plus the installed-host variables listed above, then run `node scripts/verify-recorded-continuation.mjs`. Do not set `AGENTDECK_NATIVE_SOURCE_ROOT` in installed-backend mode. Verification is read-only for existing recording generations; `--record` remains a separate explicit action. A harness checkout does not change which CLI or SDK profile executes.

## Child model display acceptance fixture

The opt-in display fixture requires an explicitly selected task-owned native source build, or the receipt-bound installed host and archive variables above, with the continuation prerequisites. It launches the real built CLI and public SDK against a local model endpoint, creates one parent and two child Sessions, and derives their `modelSelection` values through that exact native closure's public projection. Missing recorded selections or mismatched child identities fail before readiness; adapter-default effort remains omitted rather than becoming an invented fixed value.

```sh
AGENTDECK_NATIVE_SOURCE_ROOT=/absolute/path/to/task-owned-native-checkout \
AGENTDECK_UI_EVIDENCE_ONLY=1 node scripts/serve-child-model-fixture.mjs
```

For Web mode on an installed host, `AGENTDECK_UI_PICKER_OVERLAY` may select the absolute existing exact-version `apps/web/tests/pin-browse-picker.overlay.yml` from the task-owned official source reference. It pins only the supported in-browser directory picker; the backend still runs the selected installed CLI. Never replace authentication, alter request-source headers or reuse the active GUI as evidence for a different artifact.

Evidence-only mode emits `AGENTDECK_UI_EVIDENCE`, starts no Web server or browser, and awaits fixture cleanup. Without that mode the fixture starts an isolated Web page and emits `AGENTDECK_UI_READY` with the same per-Session projection evidence. The recorded Web acceptance used the installed Alpha.2 receipt and immutable AgentDeck archive in BrowserSkill instance `9893fd79`; both children rendered `deepseek-v4-flash` and `high`, child switching remained on the same identities, the values were static noninteractive spans, 500px layout had no horizontal overflow, and dark theme was checked before light was restored. Neither mode changes the active profile or installed runtime. This evidence establishes the tested fixture's rendering and interaction restrictions only; it does not establish unmodified published-native compatibility.

## Observed live checks

The installed plugin was checked in the existing authenticated Harness Web UI: all 16 roles, model/reasoning controls, three independent candidates and their output caps, default selection and candidate limit, task/result views, diagnostics, and light/dark themes. Temporary drafts were discarded and the original theme restored.

The final UI acceptance used one owned BrowserSkill Agent Window and the installed Alpha.2 fixture. It searched the generated parent session, opened both original child sessions in turn, observed their actual model/effort values, checked the static DOM properties, resized to the browser's supported 500px minimum viewport, checked dark theme and restored light theme. The exported main-frame capture records two child switches, one request, zero errors and no active traffic rules. It used one deterministic local model response and zero paid model calls.

Console inspection after the page was loaded returned no captured console messages. This is not a browser-wide assurance and does not cover workers or unrelated extensions/pages. Raw captures and local Session histories are deliberately excluded from this repository and distributable packages.

## Reproduce

Follow the source setup in the README, then run:

```sh
npm run typecheck
npm test
npm run check:pack
```

When the public BrowserSkill package is available in an isolated prefix or a DSH profile, include its fixture tests:

```sh
AGENTDECK_BROWSER_MODULE_BASE=/path/to/browser-package-prefix npm test
```

The base is a directory containing package.json and resolvable node_modules, not the BrowserSkill module file. Without it, optional BrowserSkill fixtures explicitly skip; other integration checks still run.

The live browser probe is separate from the default suite. Run it only when you intend to open a task-owned Agent Window and the existing Harness page is available at http://127.0.0.1:3080/:

```sh
AGENTDECK_BROWSER_MODULE_BASE=/path/to/browser-package-prefix \
AGENTDECK_BSK_PATH=/path/to/bsk \
node scripts/probe-browser-live.mjs
```

It requires an existing compatible verified connection. It does not start a daemon, pair a device or change trust settings. Normal CI uses fixture runners and does not require a browser, API key or live profile.

## Limits

Static capability availability is distinct from live service connectivity. Parameter validation is distinct from actual prompt assembly. A declared model window is distinct from upstream admission. No matched quality, token-cost or latency advantage over a strong native baseline has been measured or claimed. Model/provider calls and third-party service behavior require their own authorized verification.
