import { createHash } from 'node:crypto';
import type { AiQueuedItem, AiQueueGroup, AiUpdateQueueArgs } from '@aiomne/protocol';
import { AgentError } from '../errors.js';

export function queueChanged(): AgentError {
  return new AgentError('BUSY', '队列已变化或消息已开始发送，请刷新后核对。');
}

/** Exclude clock/steering hints: RPC and local reads can describe the same
 * queue without the same timestamps. IDs distinguish even identical messages. */
export function queueGroupItems(group: AiQueueGroup, rows: AiQueuedItem[]): AiQueuedItem[] {
  if (!rows.length || rows.some(row => !row.id) || new Set(rows.map(row => row.id)).size !== rows.length) return rows;
  const hash = createHash('sha256').update(group);
  for (const row of rows) hash.update(JSON.stringify([row.id, row.text, row.images ?? 0]));
  const queueVersion = hash.digest('base64url');
  return rows.map(row => ({ ...row, queueGroup: group, queueVersion }));
}

export type QueueChange = { from: number; to: number } | { from: number; text: string };

export function planQueueChange(rows: AiQueuedItem[], args: AiUpdateQueueArgs): QueueChange {
  const from = rows.findIndex(row => row.id === args.queueId);
  const item = rows[from];
  if (!item || !args.queueId || !args.queueVersion || rows.some(row => row.status !== 'queued' ||
      row.queueGroup !== args.queueGroup || row.queueVersion !== args.queueVersion)) throw queueChanged();
  if (args.text !== undefined) {
    if (item.canEditText === false) throw new AgentError('UNSUPPORTED', '这条消息含有结构化内容，请在原客户端编辑。');
    if (args.move !== undefined || typeof args.text !== 'string' || args.text.length > 256 * 1024 || args.text.includes('\0') ||
        (!args.text.trim() && !item.images)) {
      throw new AgentError('BAD_REQUEST', '排队消息需要文字或图片，文字不能超过 262144 个字符。');
    }
    return { from, text: args.text.trim() ? args.text : '' };
  }
  const to = args.move === 'up' ? from - 1 : args.move === 'down' ? from + 1 :
    args.move === 'top' ? 0 : args.move === 'bottom' ? rows.length - 1 : -1;
  if (to < 0 || to >= rows.length || from === to) throw new AgentError('BAD_REQUEST', '消息已在队列边界，无法继续移动。');
  return { from, to };
}

/** Keep IDs, attachments, overrides and original completion callbacks together. */
export function applyQueueChange<T extends { text: string }>(queue: T[], change: QueueChange): void {
  if ('text' in change) queue[change.from]!.text = change.text;
  else queue.splice(change.to, 0, ...queue.splice(change.from, 1));
}
