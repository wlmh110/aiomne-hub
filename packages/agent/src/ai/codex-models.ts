import type { AiModelOption } from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import type { CodexAppServer } from './codex-appserver.js';
import { asArray, asRecord, str } from './util.js';

export const CODEX_MODEL_ID = /^(?!-)[A-Za-z0-9._:@/-]{1,128}$/;
export const CODEX_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

function modelOption(value: unknown): AiModelOption | undefined {
  const row = asRecord(value);
  if (!row || (row.hidden !== undefined && row.hidden !== false)) return;
  // Codex's catalog id may differ from the actual thread/start and turn/start value.
  const id = str(row.model ?? row.id)?.trim();
  if (!id || !CODEX_MODEL_ID.test(id)) return;
  const name = str(row.displayName)?.trim().slice(0, 160) || id;
  const efforts: string[] = [];
  for (const item of asArray(row.supportedReasoningEfforts)) {
    const effort = str(asRecord(item)?.reasoningEffort ?? item);
    if (effort && CODEX_EFFORTS.includes(effort) && !efforts.includes(effort)) efforts.push(effort);
  }
  const preferred = str(row.defaultReasoningEffort);
  return {
    id, name,
    ...(row.isDefault === true && { isDefault: true }),
    ...(efforts.length && { efforts }),
    ...(preferred && efforts.includes(preferred) && { defaultEffort: preferred }),
  };
}

/** Read only the default provider's visible picker, never a thread or its settings. */
export async function codexModels(server: Pick<CodexAppServer, 'request'>): Promise<AiModelOption[]> {
  const models = new Map<string, AiModelOption>();
  const cursors = new Set<string>();
  const deadline = Date.now() + 15_000;
  let cursor: string | undefined;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new AgentError('TIMEOUT', '获取 Codex 模型列表超时。', true);
    const page = asRecord(await server.request('model/list', {
      limit: 100, includeHidden: false, ...(cursor && { cursor }),
    }, remaining));
    if (!Array.isArray(page?.data)) throw new AgentError('UNSUPPORTED', 'Codex 未返回有效的模型列表。');
    for (const item of page.data) {
      const model = modelOption(item);
      if (model && !models.has(model.id)) models.set(model.id, model);
      if (models.size > 1000) throw new AgentError('INTERNAL', 'Codex 模型列表过大。');
    }
    const next = page.nextCursor;
    if (next == null || next === '') return [...models.values()];
    if (typeof next !== 'string' || next.length > 4096 || cursors.has(next) || cursors.size >= 9) {
      throw new AgentError('INTERNAL', 'Codex 模型列表分页异常。', true);
    }
    cursors.add(next);
    cursor = next;
  }
}
