import type { AiQueuedItem } from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import { visibleUserText } from './codex-questions.js';
import { asRecord } from './util.js';

export type QueueInput = { type: string; text?: string; [key: string]: unknown };
export type Submission = { id: string; clientUserMessageId: string; input: QueueInput[]; canEditText?: boolean };

export function plainQueueInput(input: unknown[]): boolean {
  let textParts = 0;
  return input.length > 0 && input.every(raw => {
    const part = asRecord(raw);
    if (!part) return false;
    if (part.type === 'image' || part.type === 'localImage' || part.type === 'local_image') return true;
    if (part.type !== 'text' || typeof part.text !== 'string' || ++textParts > 1) return false;
    // Rich text ranges and async question envelopes are not a plain caption.
    const ranges = part.text_elements ?? part.textElements;
    return (ranges == null || (Array.isArray(ranges) && !ranges.length)) && visibleUserText(part.text) === part.text;
  });
}

export function queuePreviewOf(row: Submission): AiQueuedItem {
  const images = row.input.filter(part => ['image', 'localImage', 'local_image'].includes(part.type)).length;
  return {
    id: row.id, target: 'next-turn', status: 'queued',
    ...(images && { images }), ...(row.canEditText === false && { canEditText: false }),
    text: row.input.filter(part => part.type === 'text').map(part => part.text).join('\n'),
  };
}

/** The update RPC replaces the entire input. Only use images read directly
 * from the same Codex submission. Never accept a browser-provided file path. */
export function replaceCaption(input: QueueInput[], text: string): QueueInput[] {
  if (!plainQueueInput(input)) throw new AgentError('UNSUPPORTED', '请在 Codex 中编辑这条包含结构化内容的消息。');
  const index = input.findIndex(part => part.type === 'text');
  if (index === -1) return text ? [{ type: 'text', text, text_elements: [] }, ...input] : input;
  if (!text) return input.filter((_, i) => i !== index);
  return input.map((part, i) => i === index ? { ...part, text } : part);
}
