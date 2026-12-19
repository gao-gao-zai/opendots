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

Keep changes focused. For changes to permissions, event replay, or database schema, include the case that exercises the affected behavior. Keep released migrations intact and add a new numbered migration for future schema changes.

Redact credentials, private paths, and any real user data from test fixtures, screenshots and logs. Please share only the snippets needed to explain the change.
