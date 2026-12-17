// Codex server → client approvals. Only operate on the original, still
// pending RPC payload. A UI cannot provide or amend permissions or policies.
import type { AiApprovalKind, AiApproveScope } from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import { asRecord, str } from './util.js';

type Params = Record<string, unknown>;

export function codexApprovalKind(method: string): AiApprovalKind | null {
  switch (method) {
    case 'item/commandExecution/requestApproval': return 'command';
    case 'item/fileChange/requestApproval': return 'file-change';
    case 'item/permissions/requestApproval': return 'permissions';
    case 'execCommandApproval': return 'exec-command';
    case 'applyPatchApproval': return 'apply-patch';
    default: return null;
  }
}

/** RequestPermissionProfile permits null fields. GrantedPermissionProfile
 * uses optional fields instead. Never copy arbitrary top-level RPC fields. */
function requestedPermissions(params: Params): Params | undefined {
  const p = asRecord(params.permissions);
  if (!p || Object.keys(p).some(k => k !== 'network' && k !== 'fileSystem')) return;
  const network = asRecord(p.network);
  const fileSystem = asRecord(p.fileSystem);
  if ((p.network != null && !network) || (p.fileSystem != null && !fileSystem) || (!network && !fileSystem)) return;
  return { ...(network ? { network } : {}), ...(fileSystem ? { fileSystem } : {}) };
}

/** The UI must only offer choices the exact server request permits. In
 * particular, cancel stops a turn, and policy amendments can persist. Neither
 * is interchangeable with a one-time refusal or a session grant. */
export function codexApprovalCapabilities(kind: AiApprovalKind, params: Params) {
  const choices = params.availableDecisions;
  const permits = (decision: string) => choices == null || (Array.isArray(choices) && choices.includes(decision));
  const known = kind !== 'other';
  const human = params.kind === 'humanCommand';
  const network = asRecord(params.networkApprovalContext);
  const hasCommand = !!str(params.command)?.trim() || (!human && kind === 'exec-command' &&
    Array.isArray(params.command) && params.command.every(arg => typeof arg === 'string') && !!params.command[0]?.trim());
  const networkOnly = !human && !!str(network?.host)?.trim() && !!str(network?.protocol)?.trim();
  const grantable = known && (kind !== 'permissions' || !!requestedPermissions(params)) &&
    (kind !== 'command' && kind !== 'exec-command' || hasCommand || networkOnly);
  const canAllow = grantable && permits('accept');
  const canAllowSession = grantable && !human && permits('acceptForSession');
  const canDeny = known && permits('decline');
  return { canRespond: canAllow || canAllowSession || canDeny, canAllow, canAllowSession, canDeny };
}

export function codexApprovalDetails(kind: AiApprovalKind, params: Params): string | undefined {
  const lines: string[] = [];
  if (params.kind === 'humanCommand') lines.push('Codex 要求人工确认，仅限本次操作。');
  if (params.kind === 'writeStdin') lines.push('向现有终端写入输入');
  if (str(params.environmentId)) lines.push('目标环境 · ' + params.environmentId);
  const network = asRecord(params.networkApprovalContext);
  if (network && str(network.host)) lines.push('网络访问 · ' + (str(network.protocol) ?? '') + ' ' + network.host);
  if (str(params.grantRoot)) lines.push('请求本会话的目录写入权限 · ' + params.grantRoot);
  const files = asRecord(params.fileChanges);
  if (files) lines.push(...Object.keys(files).map(path => '文件修改 · ' + path));
  const profile = kind === 'permissions' ? requestedPermissions(params) : asRecord(params.additionalPermissions);
  if (profile) {
    if (profile.network != null) lines.push('网络权限 · ' + JSON.stringify(profile.network));
    if (profile.fileSystem != null) lines.push('文件系统权限\n' + JSON.stringify(profile.fileSystem, null, 2));
  } else if (kind === 'permissions') {
    lines.push('无法核对请求的权限范围，仅可拒绝。');
  }
  const choices = codexApprovalCapabilities(kind, params);
  if (!choices.canRespond) lines.push('Codex 未提供可在此处使用的审批选项。');
  else if ((kind === 'command' || kind === 'exec-command') && !choices.canAllow && !choices.canAllowSession) {
    lines.push('无法核对命令或 Codex 未提供允许选项，仅可拒绝。');
  }
  return lines.join('\n') || undefined;
}

/** Match the v2 command, file and permissions response shapes, as well as
 * the legacy ReviewDecision responses. */
export function codexApprovalResponse(
  kind: AiApprovalKind, params: Params, decision: 'allow' | 'deny', scope: AiApproveScope,
): Record<string, unknown> {
  const options = codexApprovalCapabilities(kind, params);
  if (!(decision === 'deny' ? scope === 'once' && options.canDeny : scope === 'session' ? options.canAllowSession : options.canAllow)) {
    throw new AgentError('BAD_REQUEST', 'Codex 未提供该审批选项，请刷新后选择可用的操作。');
  }
  if (kind === 'permissions') {
    if (decision === 'deny') return { permissions: {}, scope: 'turn' };
    return { permissions: requestedPermissions(params), scope: scope === 'session' ? 'session' : 'turn' };
  }
  if (kind === 'exec-command' || kind === 'apply-patch') {
    if (decision === 'deny') return { decision: { denied: { rejection: 'denied by AIOmne operator' } } };
    return { decision: scope === 'session' ? 'approved_for_session' : 'approved' };
  }
  if (decision === 'deny') return { decision: 'decline' };
  return { decision: scope === 'session' ? 'acceptForSession' : 'accept' };
}
