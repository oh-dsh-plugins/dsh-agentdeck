# Contributing

Bug reports, focused fixes and documentation improvements are welcome. Open an issue for substantial behavior changes before implementing them. Include the AgentDeck, DSH and Node versions, the expected result, a minimal reproduction and relevant redacted diagnostics. Do not post credentials, private paths or conversation contents.

## Development

CI runs the strict four-host matrix on Linux and a separate macOS workspace check on DSH `0.4.0-alpha.1`. To repeat the latter after building with that SDK, run `node --test test/compatibility-contract.test.mjs test/migration-preflight.test.mjs`.

Use a POSIX development environment with official DSH `0.3.0-rc.3` (build baseline), `0.3.0-rc.4`, `0.3.0-rc.5` or `0.4.0-alpha.1` and Node.js `>=24.22.3`, also satisfying DSH's own engine range. Earlier Session formats are supported for migration checks. See the [migration guide](docs/migration.md).

```sh
npm ci --ignore-scripts
npm run dev:link-host
npm run typecheck
npm test
npm run check:pack
```

The host-link script reuses one installed DSH dependency closure (the host and its resolved packages). Set `AGENTDECK_DSH_ROOT` to the exact intended host's `@deepseek-ai/dsh` package directory when automatic CLI discovery is unavailable or selects another installation; do not point it at a profile or the parent `node_modules` directory. The script changes only this checkout's `node_modules` and refuses to replace a different existing dependency. Its JSON output identifies `hostRoot`, the host `version` and `linked` packages; verify that it selected the intended host.

After pulling changes that add native peer imports, rerun `npm run dev:link-host` before typechecking, testing or building. Do not install a second independent DSH SDK dependency closure to resolve missing imports. If linking reports a different existing dependency, inspect the conflicting checkout dependency and chosen host rather than replacing or upgrading packages in the active profile.

Optional BrowserSkill fixtures need its public package, not a running browser:

```sh
npm install --prefix .ci-browser --ignore-scripts --no-audit --no-fund @wxg-prc-cpg/browser-skill-dsh-plugin@0.5.0
AGENTDECK_BROWSER_MODULE_BASE="$PWD/.ci-browser" npm test
```

The live browser probe is explicitly opt-in; see [verification scope](docs/validation.md). Do not run it against another person's sessions or change their profile, pairing or model policy to make a check pass.

## Change requirements

- Keep English and Chinese README content and visible locale keys aligned.
- Preserve native authorization, exact caller identity, cancellation and completion delivery. Use public DSH exports and its execution pipeline.
- Do not turn configured model metadata into an authorization grant or replace unknown resource values with invented defaults.
- Keep role revisions and running snapshots stable. Document schema or compatibility changes.
- Add focused regression coverage for observable failures. Reuse existing checks for documentation-only changes.
- Keep machine-local instructions, raw browser captures, Session history, build outputs and dependencies out of Git and distributable packages.
- Do not claim quality, cost or speed improvements without a matched native baseline.

Use a Conventional Commit subject such as `fix(browser): retain session ownership during cancellation`. Pull requests should explain the concrete behavior change and relevant validation. Pull requests and pushes to `main` run checks. A matching version tag starts the separate Release workflow, which requires those checks before npm publication and GitHub Release creation. See [releasing](docs/releasing.md) for the one-time npm trusted publisher setup, version/tag procedure and safe reruns.

Changes to README text and package metadata do not update an installed runtime. Use the native plugin manager for local application testing and follow any required restart instruction.

## License

Contributions are provided under the project's [MIT license](LICENSE). Include applicable attribution when adding third-party material.
