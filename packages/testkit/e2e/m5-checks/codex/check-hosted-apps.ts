// SPDX-License-Identifier: GPL-3.0-or-later
// 内置 codex_apps 登录态回归：合成 auth.json，只写临时目录，必须在只有 lo 的断网命名空间中运行。
// 例：OPENDOTS_M5CHK_CODEX=/path/to/codex unshare -rn sh -c 'ip link set lo up && exec node packages/testkit/e2e/m5-checks/codex/check-hosted-apps.ts'
// 基线复现自动注入，再核对线程关闭、进程+线程关闭、冷恢复、摘要。持久化测试记录时只调用已确认的本机假提供方。
// 2026-11-22 用官方 Codex 0.171.0-alpha.13 验过；不读真实登录、配置，不调用外部模型。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildDotThreadStartParams, buildDotThreadResumeParams, buildSummaryThreadParams, dotAppServerArgs, type DotThreadInput } from '@opendots/adapter-codex';
import { openEnv, DOT_CREDENTIAL } from './env.ts';
import { assertOffline } from './app-server.ts';

type ThreadResponse = { thread: { id: string }; sandbox: { type: string; networkAccess: boolean }; modelProvider?: string };
type McpStatusResponse = { data: { name: string; runtimeStatus: string | null; tools: Record<string, unknown> }[] };
type FeatureConfig = { features: Record<string, boolean>; model_provider?: string };

assertOffline();
const root = mkdtempSync('/tmp/m5chk-apps-probe-');
process.env.OPENDOTS_M5CHK_ROOT = root;
const now = Math.floor(Date.now() / 1000);
const jwt = [
  Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify({
    sub: 'offline-test-user', email: 'offline@example.invalid', iat: now, exp: now + 86400,
    'https://api.openai.com/auth': { chatgpt_account_id: 'offline-test-account', chatgpt_user_id: 'offline-test-user', chatgpt_plan_type: 'plus' },
  })).toString('base64url'), 'offline-signature',
].join('.');
try {
  for (const mode of ['baseline', 'thread_only', 'process_and_thread']) {
    const e = await openEnv(`apps-${mode}`, {
      model: 'gpt-6.1-sol',
      topToml: 'cli_auth_credentials_store = "file"\nchatgpt_base_url = "http://127.0.0.1:1"',
      extraToml: '[features]\napps = true\n',
    });
    try {
      const configFile = join(e.h.codexHome, 'config.toml');
      writeFileSync(configFile, readFileSync(configFile, 'utf8').replace('model_provider = "opendots_fake"', 'model_provider = "openai"'));
      writeFileSync(join(e.h.codexHome, 'auth.json'), JSON.stringify({
        auth_mode: 'chatgpt', OPENAI_API_KEY: null,
        tokens: { id_token: jwt, access_token: jwt, refresh_token: 'offline-test-refresh' },
        last_refresh: new Date().toISOString(),
      }), { mode: 0o600 });
      const args = mode === 'process_and_thread' ? dotAppServerArgs('linux', null).slice(1) : ['--disable', 'plugins'];
      const s = await e.restart({ args });
      const account = await s.request<{ account: { type: string } | null }>('account/read', {});
      assert.equal(account.account?.type, 'chatgpt', JSON.stringify(account));
      const input: DotThreadInput = {
        cwd: e.h.home, developerInstructions: 'OpenDots offline Apps regression', model: 'gpt-6.1-sol', effort: null,
        mcp: { url: e.mcp.url, token: DOT_CREDENTIAL }, toolTimeoutSec: 30, userMcpServers: [],
        modelCatalogJson: null, autoCompactTokenLimit: null, tmpDir: e.h.tmp,
      };
      const params = buildDotThreadStartParams(input);
      const config = params.config as FeatureConfig;
      if (mode === 'baseline') delete config.features.apps;
      else config.features.apps = false;
      const started = await s.request<ThreadResponse>('thread/start', params);
      const status = await s.request<McpStatusResponse>('mcpServerStatus/list', { threadId: started.thread.id });
      const statuses = status.data.map(row => ({ name: row.name, state: row.runtimeStatus, tools: Object.keys(row.tools) }));
      if (mode === 'baseline') assert(statuses.some(row => row.name === 'codex_apps' && row.state !== 'disabled'));
      else assert(statuses.every(row => row.name === 'opendots_dot' || row.state === 'disabled'));
      assert.equal(started.sandbox.type, 'readOnly');
      assert.equal(started.sandbox.networkAccess, false);
      console.log(JSON.stringify({ mode, accountType: account.account?.type, statuses, externalModelCalls: 0 }));
      await s.tryRequest('thread/unsubscribe', { threadId: started.thread.id });
      if (mode === 'process_and_thread') {
        const seedParams = buildDotThreadStartParams(input);
        (seedParams.config as FeatureConfig).model_provider = 'opendots_fake';
        const seed = await s.request<ThreadResponse>('thread/start', seedParams);
        assert.equal(seed.modelProvider, 'opendots_fake');
        const seedTurn = await s.runTurn(seed.thread.id, 'offline persistence check');
        assert.equal(seedTurn.status, 'completed');
        await s.tryRequest('thread/unsubscribe', { threadId: seed.thread.id });
        await s.stop();
        const cold = await e.restart({ args });
        const resumed = await cold.request<ThreadResponse>('thread/resume', buildDotThreadResumeParams(input, seed.thread.id));
        const resumedStatus = await cold.request<McpStatusResponse>('mcpServerStatus/list', { threadId: resumed.thread.id });
        assert(resumedStatus.data.every(row => row.name === 'opendots_dot' || row.runtimeStatus === 'disabled'));
        assert.equal(resumed.sandbox.type, 'readOnly');
        assert.equal(resumed.sandbox.networkAccess, false);
        console.log(JSON.stringify({ mode: 'cold_resume', statuses: resumedStatus.data.map(row => ({ name: row.name, state: row.runtimeStatus })), externalModelCalls: 0 }));
        await cold.tryRequest('thread/unsubscribe', { threadId: resumed.thread.id });
        const { mcp: _mcp, ...summaryInput } = input;
        const summary = await cold.request<ThreadResponse>('thread/start', buildSummaryThreadParams(summaryInput));
        const summaryStatus = await cold.request<McpStatusResponse>('mcpServerStatus/list', { threadId: summary.thread.id });
        assert(summaryStatus.data.every(row => row.runtimeStatus === 'disabled'));
        assert.equal(summary.sandbox.type, 'readOnly');
        assert.equal(summary.sandbox.networkAccess, false);
        console.log(JSON.stringify({ mode: 'summary', statuses: summaryStatus.data.map(row => ({ name: row.name, state: row.runtimeStatus })), externalModelCalls: 0 }));
        await cold.tryRequest('thread/unsubscribe', { threadId: summary.thread.id });
      }
    } finally { await e.close(); }
  }
} finally { rmSync(root, { recursive: true, force: true }); }
