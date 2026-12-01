// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { buildThreadStartParams, buildThreadResumeParams, checkSandbox, expectedSandbox, hostConfigProblem, appServerArgs, type ThreadConfigInput } from './config.ts';
import type { ThreadOpenResponse } from './protocol.ts';

const host: ThreadConfigInput = { permissionProfile: 'opendots', executionKind: 'host', cwd: '/host/work', writeRoots: ['/host/work', '/host/output', '/private/tmp'], tmpDir: '/private/tmp', model: null, reasoningEffort: null, preset: 'workspace_write', network: false, env: {}, denyRead: ['/secrets'], developerInstructions: '', mcpServers: [], disabledMcpServers: ['external'] };
function response(): ThreadOpenResponse {
  return { thread: { id: 'native', cwd: host.cwd, environments: [{ environmentId: 'local', cwd: host.cwd, runtimeWorkspaceRoots: [host.cwd] }] }, cwd: host.cwd, runtimeWorkspaceRoots: [host.cwd], sandbox: { type: 'workspaceWrite', writableRoots: ['/host/output', '/private/tmp'], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true }, approvalPolicy: 'never', approvalsReviewer: 'user', activePermissionProfile: { id: 'opendots', extends: ':read-only' } } as ThreadOpenResponse;
}

describe('电脑任务权限', () => {
  it('仅从只读策略逐个开放明确写入根；恢复完整重发并禁用原生升级', () => {
    const params = buildThreadStartParams(host);
    expect(params.approvalPolicy).toBe('never');
    expect(params.config?.permissions).toEqual({ opendots: { extends: ':read-only', filesystem: { '/secrets': 'deny', ':slash_tmp': 'read', ':tmpdir': 'read', '/host/work': 'write', '/host/output': 'write', '/private/tmp': 'write' }, network: { enabled: false } } });
    expect(buildThreadResumeParams(host, 'native')).toEqual({ threadId: 'native', ...params, excludeTurns: true });
    expect(checkSandbox(response(), expectedSandbox(host)).matches).toBe(true);
  });

  it('关闭用户网络工具，保留本机汇报 MCP；项目任务配置不变', () => {
    const local = { name: 'opendots_agent', url: 'http://127.0.0.1:4777/mcp', bearerToken: 'fake' };
    const params = buildThreadStartParams({ ...host, mcpServers: [local] });
    expect(params.config).toMatchObject({ web_search: 'disabled', features: { apps: false, plugins: false }, mcp_servers: { external: { enabled: false }, opendots_agent: { enabled: true, url: local.url } } });
    expect(appServerArgs('linux', null, true)).toEqual(['app-server', '--disable', 'apps', '--disable', 'plugins']);
    expect(hostConfigProblem({ ...host, mcpServers: [{ ...local, url: 'https://external.invalid/mcp' }] })).toContain('本机汇报 MCP');
    expect(hostConfigProblem({ ...host, mcpServers: [{ ...local, name: 'other' }] })).toContain('本机汇报 MCP');
    expect(hostConfigProblem({ ...host, preset: 'read_only', cwd: 'C:\\host\\work', writeRoots: undefined, tmpDir: null })).toBeNull();
    for (const over of [{ executionKind: 'workspace' as const }, { network: true }, { preset: 'full_access' as const }]) {
      expect(buildThreadStartParams({ ...host, ...over }).config).not.toHaveProperty('web_search');
    }
  });

  it.each([
    { tmpDir: undefined }, { writeRoots: undefined }, { cwd: 'relative' },
    { writeRoots: ['/host/work', '/private/tmp', '/'] },
    { writeRoots: ['/host/work', '/private/tmp', '/host'] },
    { writeRoots: ['/host/work', '/private/tmp', '/host/../outside'] },
    { writeRoots: ['/host/work', '/private/tmp', '/host/work'] },
    { writeRoots: ['/host/output', '/private/tmp'] },
  ])('拒绝未明确限制的可写范围：%j', (over) => {
    expect(hostConfigProblem({ ...host, ...over })).not.toBeNull();
    expect(() => buildThreadStartParams({ ...host, ...over })).toThrow();
  });

  it('核对扩大的显式/隐含根、TMPDIR、配置身份和恢复目录', () => {
    const expectSandbox = expectedSandbox(host);
    for (const change of [
      (r: ThreadOpenResponse) => { if (r.sandbox.type === 'workspaceWrite') r.sandbox.writableRoots.push('/outside'); },
      (r: ThreadOpenResponse) => { if (r.sandbox.type === 'workspaceWrite') r.sandbox.excludeTmpdirEnvVar = false; },
      (r: ThreadOpenResponse) => { if (r.sandbox.type === 'workspaceWrite') r.sandbox.excludeSlashTmp = false; },
      (r: ThreadOpenResponse) => { r.runtimeWorkspaceRoots!.push('/outside'); },
      (r: ThreadOpenResponse) => { delete r.runtimeWorkspaceRoots; },
      (r: ThreadOpenResponse) => { delete r.thread.environments; },
      (r: ThreadOpenResponse) => { r.thread.environments![0]!.runtimeWorkspaceRoots!.push('/outside'); },
      (r: ThreadOpenResponse) => { r.cwd = '/different-generation/work'; },
      (r: ThreadOpenResponse) => { r.thread.cwd = '/old-location/work'; },
      (r: ThreadOpenResponse) => { delete r.activePermissionProfile; },
      (r: ThreadOpenResponse) => { r.activePermissionProfile = { id: 'opendots', extends: ':workspace' }; },
      (r: ThreadOpenResponse) => { r.approvalPolicy = 'on-request'; },
    ]) {
      const r = response(); change(r);
      expect(checkSandbox(r, expectSandbox).matches).toBe(false);
    }
  });

  it('只读和 ask 均保留 DenyRead、never 审批及只读实际沙箱', () => {
    for (const preset of ['read_only', 'ask'] as const) {
      const input = { ...host, preset };
      const params = buildThreadStartParams(input);
      expect(params.config?.permissions).toEqual({ opendots: { extends: ':read-only', filesystem: { '/secrets': 'deny' }, network: { enabled: false } } });
      expect(params.approvalPolicy).toBe('never');
      expect(expectedSandbox(input).policyType).toBe('readOnly');
    }
  });
});
