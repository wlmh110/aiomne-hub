import type { AiAnswerArgs, AiPendingQuestion, AiQuestion } from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import { asArray, asRecord, parseJsonLine, str } from './util.js';

/** Both JSON-RPC questions and rollout projections use the same UI model.
 * The async format identifies a question by tool name, message id and index. */
export function codexQuestions(value: unknown, asyncItemId?: string): AiQuestion[] {
  const rows = asArray(value);
  if (!rows.length || rows.length > 64) return [];
  const questions: AiQuestion[] = [];
  const ids = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const q = asRecord(row);
    if (!q) return [];
    const id = asyncItemId ? JSON.stringify(['request_user_input_async', asyncItemId, index]) : str(q.id);
    const question = str(asyncItemId ? q.title : q.question);
    if (!id || ids.has(id) || !question?.trim()) return [];
    ids.add(id);
    const options: NonNullable<AiQuestion['options']> = [];
    for (const raw of asArray(q.options)) {
      const label = str(raw) ?? str(asRecord(raw)?.label);
      if (!label?.trim()) return [];
      options.push({ label, description: str(asRecord(raw)?.description) });
    }
    questions.push({
      id, question, header: str(q.header), ...(options.length ? { options } : {}),
      isOther: !!asyncItemId || !options.length || q.isOther === true || q.is_other === true,
      isSecret: q.isSecret === true || q.is_secret === true,
    });
  }
  return questions;
}

function replyRows(text: string) {
  const match = /^\s*<send_user_message_question_reply>([\s\S]*?)<\/send_user_message_question_reply>\s*$/.exec(text);
  return match ? asArray(parseJsonLine(match[1] ?? '')) : [];
}

export function visibleUserText(text: string): string {
  return replyRows(text).map((row) => str(asRecord(row)?.answer)).filter(Boolean).join('\n') || text;
}

/** Apply only the supplied ids. Desktop can answer one question at a time. */
export function applyQuestionReply(pending: Map<string, AiPendingQuestion>, text: string): void {
  if (!pending.size) return;
  const ids = new Set(replyRows(text).flatMap((row) => {
    const r = asRecord(row);
    return r && str(r.answer)?.trim() && str(r.questionItemId) ? [r.questionItemId] : [];
  }));
  if (!ids.size) return;
  for (const [itemId, request] of pending) {
    if (request.mode === 'desktop') continue;
    const questions = request.questions.filter((q) => !ids.has(q.id));
    if (!questions.length) pending.delete(itemId);
    else if (questions.length !== request.questions.length) pending.set(itemId, { ...request, questions });
  }
}

/** Never take the question text, order or allowed choices from the client. */
export function checkedReplies(request: AiPendingQuestion, args: AiAnswerArgs) {
  if (request.mode !== args.mode || request.mode === 'desktop') {
    throw new AgentError('BUSY', '问题的提交方式已变化，请刷新会话后确认');
  }
  const values = new Map(args.answers.map(({ questionId, answer }) => [questionId, answer]));
  if (values.size !== args.answers.length || values.size !== request.questions.length) {
    throw new AgentError('BAD_REQUEST', '请逐一回答所有待答问题');
  }
  return request.questions.map((q) => {
    const answer = values.get(q.id);
    if (!answer?.trim() || (!q.isOther && q.options?.length && !q.options.some((o) => o.label === answer))) {
      throw new AgentError('BAD_REQUEST', '回答为空、问题已变更或选项不匹配');
    }
    return { questionItemId: q.id, question: q.question, answer };
  });
}

export function asyncReplyText(request: AiPendingQuestion, args: AiAnswerArgs): string {
  const json = JSON.stringify(checkedReplies(request, args)).replace(/</g, '\\u003c');
  return '<send_user_message_question_reply>\n' + json + '\n</send_user_message_question_reply>';
}

/** The tool's native no-answer response is an empty map. No option is selected. */
export function directReply(request: AiPendingQuestion, args: AiAnswerArgs) {
  if (args.mode !== 'direct' || request.mode !== 'direct' || args.provider !== 'codex' ||
      request.requestId !== args.requestId || !Array.isArray(args.answers) ||
      (args.skip !== undefined && typeof args.skip !== 'boolean')) {
    throw new AgentError('BAD_REQUEST', '无效的提问请求');
  }
  if (args.skip === true) {
    if (!request.canSkip || args.answers.length) throw new AgentError('BAD_REQUEST', '此请求不能跳过或包含答案');
    return { answers: {} };
  }
  const entries = checkedReplies(request, args).map(r => [r.questionItemId, { answers: [r.answer] }]);
  return { answers: Object.fromEntries(entries) };
}
