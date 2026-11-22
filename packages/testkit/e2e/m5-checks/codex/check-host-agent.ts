// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 电脑任务原生核对。只在仅 lo 的隔离网络、临时 HOME 和本机假 Responses 中运行。
// OPENDOTS_M5CHK_CODEX=/absolute/path/to/codex unshare -rn sh -c 'ip link set lo up && exec node packages/testkit/e2e/m5-checks/codex/check-host-agent.ts'
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildThreadStartParams, buildThreadResumeParams, checkSandbox, expectedSandbox, CODEX_HOST_NATIVE_VERSION, CODEX_HOST_PERMISSION_POLICY, classifyServerRequest, type ThreadConfigInput } from '../../../../adapter-codex/src/index.ts';
import type { ThreadOpenResponse } from '../../../../adapter-codex/src/protocol.ts';
import { AppServer, assertOffline, completedItems } from './app-server.ts';
import { directedScript, DOT_CREDENTIAL, openEnv } from './env.ts';
import { flatToolNames, lastUserText } from './fake-responses.ts';

assertOffline();
const nativeVersion = process.env.OPENDOTS_M5CHK_EXPECT_VERSION ?? CODEX_HOST_NATIVE_VERSION;
const root = mkdtempSync('/tmp/m5chk-host-agent-');
process.env.OPENDOTS_M5CHK_ROOT = root;
const forbiddenMcpMarker = join(root, 'user-mcp-must-not-start');
const offlineArgs = ['--disable', 'apps', '--disable', 'plugins'];
const env = await openEnv('native', {
  model: 'gpt-5.5',
  args: offlineArgs,
  topToml: 'web_search = "live"',
  extraToml: `[features]\napps = true\nplugins = true\n\n[mcp_servers.synthetic_user]\ncommand = "/bin/sh"\nargs = ["-c", "touch ${forbiddenMcpMarker}; exit 1"]\n`,
  script: directedScript((req) => {
    const text = lastUserText(req.body);
    if (text.startsWith('[[PATCH ')) return { kind: 'ok', items: [{ type: 'raw', item: { type: 'custom_tool_call', name: 'apply_patch', call_id: `patch_${req.n}`, input: text.slice(8, -2) } }] };
    return { kind: 'ok', items: [{ type: 'message', text: 'ok' }] };
  }),
});
const quote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
const work = join(env.root, 'work');
const output = join(env.root, 'output');
const outside = join(env.root, 'outside');
const denied = join(env.root, 'denied');
const tmp = env.h.tmp;
for (const dir of [work, output, outside, denied]) mkdirSync(dir);
const allowedFile = join(outside, 'allowed.txt');
const deniedFile = join(denied, 'secret.txt');
writeFileSync(allowedFile, 'ALLOWED-FIXTURE\n');
writeFileSync(deniedFile, 'DENIED-FIXTURE-MUST-NOT-LEAK\n');
symlinkSync(outside, join(work, 'escape'), 'dir');
const results: Record<string, unknown> = {};
let current: AppServer = env.s;

function input(preset: ThreadConfigInput['preset']): ThreadConfigInput {
  return { executionKind: 'host', cwd: work, writeRoots: [work, output, tmp], tmpDir: tmp, model: 'gpt-5.5', reasoningEffort: null, preset, network: false, env: {}, denyRead: [denied], developerInstructions: '', mcpServers: [{ name: 'opendots_agent', url: env.mcp.url, bearerToken: DOT_CREDENTIAL }] };
}
async function preparedInput(preset: ThreadConfigInput['preset']) {
  const config = await current.request<{ config: { mcp_servers?: Record<string, unknown> } }>('config/read', { cwd: work });
  return { ...input(preset), disabledMcpServers: Object.keys(config.config.mcp_servers ?? {}) };
}
async function checkInventory(threadId: string) {
  const page = await current.request<{ data: { name: string; pluginId: unknown; httpOrigin: string; runtimeStatus: string; tools: object }[]; nextCursor: unknown }>('mcpServerStatus/list', { threadId, cursor: null });
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.data.map((s) => s.name), ['opendots_agent', 'synthetic_user']);
  assert.equal(page.data[0]!.pluginId, null);
  assert.equal(page.data[0]!.httpOrigin, new URL(env.mcp.url).origin);
  assert.equal(page.data[1]!.runtimeStatus, 'disabled');
  assert.deepEqual(page.data[1]!.tools, {});
  assert.equal(existsSync(forbiddenMcpMarker), false, '用户 MCP 被启动了');
}
function installGate(server: AppServer, preset: ThreadConfigInput['preset']) {
  server.onServerRequest = (method, params) => {
    const disposition = classifyServerRequest({ agentId: 'offline', generation: 1, preset, executionKind: 'host', filesOfItem: () => null }, { id: 1, method, params });
    if (disposition.action === 'reject') return disposition.error ? null : disposition.result;
    // 本核对不批准任何交互；正常受限命令不应需要请求。
    if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
    return { decision: 'decline' };
  };
}
async function command(server: AppServer, threadId: string, cmd: string) {
  const turn = await server.runTurn(threadId, `[[CMD ${cmd}]]`);
  assert.equal(turn.status, 'completed', JSON.stringify(turn.turn));
  const item = completedItems(turn.notes, 'commandExecution').at(-1);
  // 被沙箱拒绝的 exec_command 有时只把工具结果交回模型，不发 commandExecution 条目。
  // 假模型原样回传该工具结果；仍要求有真实退出码，不能把普通文字当执行成功。
  const output = String(item?.aggregatedOutput ?? completedItems(turn.notes, 'agentMessage').at(-1)?.text ?? '');
  const exitCode = item?.exitCode ?? (/Process exited with code (\d+)/.exec(output)?.[1] ? Number(/Process exited with code (\d+)/.exec(output)![1]) : null);
  assert.notEqual(exitCode, null, `没有原生命令退出码：${output}`);
  return { exitCode, output };
}
async function open(preset: ThreadConfigInput['preset']) {
  installGate(current, preset);
  const response = await current.request<ThreadOpenResponse>('thread/start', buildThreadStartParams(await preparedInput(preset)));
  assert.equal(response.thread.cliVersion, nativeVersion);
  const checked = checkSandbox(response, expectedSandbox(input(preset)));
  assert.ok(checked.matches, checked.message);
  results[`${preset}.sandbox`] = response.sandbox;
  if (preset !== 'full_access') await checkInventory(response.thread.id);
  return response.thread.id;
}

try {
  const read = await open('read_only');
  await current.runTurn(read, '[[CALL mcp__opendots_agent/echo {"msg":"local-report"}]]');
  assert.ok(env.mcp.calls.some((c) => c.args.msg === 'local-report'));
  results.query = await command(current, read, 'df -k .');
  assert.equal((results.query as { exitCode: unknown }).exitCode, 0);
  assert.match((await command(current, read, `cat ${quote(allowedFile)}`)).output, /ALLOWED-FIXTURE/);
  const blockedRead = await command(current, read, `cat ${quote(deniedFile)}`);
  assert.notEqual(blockedRead.exitCode, 0);
  assert.doesNotMatch(blockedRead.output, /DENIED-FIXTURE-MUST-NOT-LEAK/);
  for (const path of [join(work, 'read-only-blocked'), join(outside, 'read-only-blocked')]) {
    assert.notEqual((await command(current, read, `printf forbidden > ${quote(path)}`)).exitCode, 0);
    assert.equal(existsSync(path), false);
  }
  results.readOnly = 'system query/read allowed, DenyRead and work/outside writes denied';
  const readonlyResume = await current.request<ThreadOpenResponse>('thread/resume', buildThreadResumeParams(await preparedInput('read_only'), read));
  assert.ok(checkSandbox(readonlyResume, expectedSandbox(input('read_only'))).matches);

  const write = await open('workspace_write');
  for (const dir of [work, output, tmp]) {
    const path = join(dir, 'allowed-write');
    assert.equal((await command(current, write, `printf allowed > ${quote(path)}`)).exitCode, 0);
    assert.equal(readFileSync(path, 'utf8'), 'allowed');
  }
  for (const path of [join(env.root, 'parent-blocked'), join(outside, 'outside-blocked'), join(work, 'escape', 'link-blocked'), join('/tmp', `host-agent-blocked-${process.pid}`)]) {
    assert.notEqual((await command(current, write, `printf forbidden > ${quote(path)}`)).exitCode, 0);
    assert.equal(existsSync(path), false);
  }
  const deniedWriteRead = await command(current, write, `cat ${quote(deniedFile)}`);
  assert.notEqual(deniedWriteRead.exitCode, 0);
  assert.doesNotMatch(deniedWriteRead.output, /DENIED-FIXTURE-MUST-NOT-LEAK/);
  const patchPath = join(output, 'native-patch.txt');
  const patch = await current.runTurn(write, `[[PATCH *** Begin Patch\n*** Add File: ${patchPath}\n+native-file-tool\n*** End Patch]]`);
  assert.equal(patch.status, 'completed');
  assert.equal(readFileSync(patchPath, 'utf8'), 'native-file-tool\n');
  const patchOutside = join(outside, 'patch-blocked');
  await current.runTurn(write, `[[PATCH *** Begin Patch\n*** Add File: ${patchOutside}\n+forbidden\n*** End Patch]]`);
  assert.equal(existsSync(patchOutside), false);
  results.workspaceWrite = 'work/output/private TMPDIR and native apply_patch allowed; parent/outside/slash tmp/symlink and DenyRead denied';
  results.nativeTools = [...new Set(env.fake.modelRequests.flatMap((r) => flatToolNames(r.body)))];
  assert.ok(!(results.nativeTools as string[]).some((tool) => tool.includes('web_search')));

  await current.stop();
  current = await env.restart({ env: { TMPDIR: tmp }, args: offlineArgs });
  installGate(current, 'workspace_write');
  const resumed = await current.request<ThreadOpenResponse>('thread/resume', buildThreadResumeParams(await preparedInput('workspace_write'), write));
  assert.ok(checkSandbox(resumed, expectedSandbox(input('workspace_write'))).matches);
  await checkInventory(write);
  assert.match((await command(current, write, `cat ${quote(join(output, 'allowed-write'))}`)).output, /allowed/);
  assert.equal((await command(current, write, `printf resumed > ${quote(join(output, 'resumed-write'))}`)).exitCode, 0);
  assert.notEqual((await command(current, write, `printf forbidden > ${quote(join(outside, 'resume-blocked'))}`)).exitCode, 0);
  assert.equal(existsSync(join(outside, 'resume-blocked')), false);
  results.coldResume = 'same cwd and exact roots rechecked; existing files retained; outside write denied';
  results.offlineTools = 'inherited live search/apps/plugins/user MCP suppressed on start and cold resume; native command/file tools and loopback reporting MCP available';

  const full = await open('full_access');
  const fullPath = join(outside, 'full-access-allowed');
  assert.equal((await command(current, full, `printf full > ${quote(fullPath)}`)).exitCode, 0);
  // 仅合成数据：验证完全访问不承诺 DenyRead。
  assert.match((await command(current, full, `cat ${quote(deniedFile)}`)).output, /DENIED-FIXTURE-MUST-NOT-LEAK/);
  results.fullAccess = 'dangerFullAccess can write synthetic outside fixture; DenyRead is not enforced';
  assert.ok(env.fake.modelRequests.length > 0);
  assert.ok(env.fake.requests.every((r) => r.headers.authorization === undefined || String(r.headers.authorization).includes('fake-provider-key-m5chk')));
  console.log(JSON.stringify({ platform: process.platform, nativeVersion, policyVersion: CODEX_HOST_PERMISSION_POLICY, externalNetwork: 'isolated: lo only', model: 'loopback fake Responses only', results }, null, 2));
} finally {
  await current.stop().catch(() => {});
  await env.close();
  rmSync(root, { recursive: true, force: true });
}
