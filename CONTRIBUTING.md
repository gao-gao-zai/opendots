# Contributing to OpenDots

Issues and pull requests are welcome in English or Chinese. Use the bug report form for a reproducible problem and the feature request form for a proposed change. Use the private reporting process for suspected vulnerabilities. [Security reporting](SECURITY.md)

## Development checks

Follow the [development setup](README.md#development) or the [Chinese instructions](README.zh-CN.md#开发). After installing dependencies, run the checks relevant to your changes.

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm --filter @opendots/web test
pnpm build:web
```

Use test fixtures and synthetic model responses. Some scenarios use the installed Codex CLI for sandbox checks. The separate real-model acceptance scripts can incur charges. Report the commands you ran, their results, and any checks you skipped. For packaging changes, include the target platform and whether you used a native run or Wine. See the [Windows packaging instructions](scripts/package/windows/README.md).

## GitHub Actions

[CI](.github/workflows/ci.yml) runs on pull requests and pushes to `main` using a GitHub-hosted Ubuntu runner. It uses the Node.js version bundled in releases and the pnpm version declared in `package.json`. Its repository token has read-only contents access, and checkout leaves no credentials for later steps.

Run the CI checks from the repository root with the same tool versions.

```sh
export CI=true
pnpm install --frozen-lockfile --ignore-scripts
node scripts/package/check-source.ts
pnpm lint
pnpm typecheck
pnpm build:web
pnpm --filter @opendots/web test
pnpm test:ci
```

Dependency installation uses the registry. With a populated pnpm store, add `--offline` to reproduce the install without registry access. The source archive check reads `HEAD`, so run it on the commit you want to verify. The remaining commands need no model credentials. Native package builds, real-model acceptance, and release publishing run separately from CI.

### Embedded Agent guide

The server embeds the four [Agent guide chapters](docs/agent-guide/README.md). The [configuration skill](skills/opendots-config/SKILL.md) uses the same chapters. Packaging puts a portable copy under `app/skills/opendots-config/`. When you change the skill, a chapter or the settings contracts, review the examples, defaults and permissions against the handlers and UI. From the repository root, compute the fingerprint of the reviewed content.

```sh
node --input-type=module -e "import {loadSource,fingerprint} from './packages/server/src/agent-guide/source.ts'; console.log(fingerprint(loadSource(process.cwd(),'source')))"
```

Update `expected` in [source.ts](packages/server/src/agent-guide/source.ts) and run `pnpm exec vitest run packages/server/src/agent-guide`. Keep development commands here so the packaged manual does not require source files. The complete offline package build also scans the embedded text.

### Offline coverage and skips

[`pnpm test:ci`](vitest.ci.config.ts) runs contracts, packaging checks, core decisions, driver adapters and selected server suites. Scenario tests exercise reported spend recovery, approvals, Codex status, work orders, memory, sensitive data removal after archival, token pairing, budget recovery after restart, computer tasks and cross-model workflows. They use temporary data and simulated drivers. Run `pnpm test` for the wider suite and check the Vitest report for conditional skips. A file outside the CI selection does not count as a skipped test.

| Coverage | When to run it |
| --- | --- |
| Windows helpers, process cleanup and MXC | Use Windows with the required native tools. Check the final installer, upgrades, login startup and tray interactions separately on a Windows desktop. |
| Linux isolation and project checks | Use Linux with the Codex CLI for native sandbox checks. Bubblewrap tests need a working isolation probe. Some process tests need systemd. |
| SSH preview | Loopback integration needs a usable local sshd. Test a separate Linux host independently. |
| Optional SDK and transcript checks | Some tests require an installed Claude SDK, an isolated environment or local capture logs. Public Codex fixtures still run without capture logs. Keep private captures and credentials out of the repository. |

Report the platform, revision, commands and reasons for any skips. Run the matching suite on a suitable host before claiming that coverage. Keep live model acceptance separate.

Keep changes focused. For changes to permissions, event replay, or database schema, include the case that exercises the affected behavior. Keep released migrations intact and add a new numbered migration for future schema changes.

Redact credentials, private paths, and any real user data from test fixtures, screenshots and logs. Please share only the snippets needed to explain the change.
