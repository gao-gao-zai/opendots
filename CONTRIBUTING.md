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
pnpm test packages/contracts/test scripts/package
```

Dependency installation uses the registry. With a populated pnpm store, add `--offline` to reproduce the install without registry access. The source archive check reads `HEAD`, so run it on the commit you want to verify. The remaining commands need no model credentials. Native package builds, real-model acceptance, and release publishing run separately from CI.

Keep changes focused. For changes to permissions, event replay, or database schema, include the case that exercises the affected behavior. Keep released migrations intact and add a new numbered migration for future schema changes.

Redact credentials, private paths, and any real user data from test fixtures, screenshots and logs. Please share only the snippets needed to explain the change.
