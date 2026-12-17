// Legacy `sessions.*` ops for the existing web UI.
//
// These are now a thin compatibility layer over the normalized AI-session data
// layer (`./ai`): list/get/search read the classified `AiEvent` stream and map
// it back to the v1 `SessionRef` / `ChatMessage` shapes. All provider parsing
// lives in the adapters; nothing here is provider-specific.
import type { ChatMessage, ProviderStatus, SearchHit, SessionRef } from '@aiomne/protocol';
import { aiRegistry } from './ai/index.js';
import { cleanText, firstLine } from './ai/util.js';
import { mapLimit } from './util.js';

export { cleanText };

const MAX_LIST = 400;
/** Message kinds exposed through the v1 chat shape. */
const MESSAGE_KINDS = ['message.user', 'message.assistant', 'message.system'] as const;

/* --------------------------------------------------------------- public API */

export async function listSessions(
  providers?: string[],
  limit = MAX_LIST,
): Promise<{ sessions: SessionRef[]; providers: ProviderStatus[] }> {
  const wanted = providers?.filter(Boolean) ?? [];
  const descriptors = await aiRegistry.providers();
  const selected = wanted.length ? descriptors.filter((d) => wanted.includes(d.id)) : descriptors;
  const status: ProviderStatus[] = wanted.length
    ? wanted.map((p) => {
        const d = descriptors.find((x) => x.id === p);
        return d ? { provider: d.id, available: d.status === 'available', count: d.count ?? 0, ...(d.error ? { error: d.error } : {}) } : { provider: p, available: false, count: 0, error: 'unsupported provider' };
      })
    : descriptors.map((d) => ({ provider: d.id, available: d.status === 'available', count: d.count ?? 0, ...(d.error ? { error: d.error } : {}) }));

  const sessions: SessionRef[] = [];
  for (const d of selected) {
    const adapter = aiRegistry.getAdapter(d.id);
    if (!adapter) continue;
    try {
      const list = await adapter.listSessions();
      for (const s of list) {
        sessions.push({
          provider: s.provider,
          id: s.id,
          title: s.title,
          cwd: s.cwd,
          updated: s.updatedAt,
          // Provider can accept a new message through the control channel.
          resumable: adapter.capabilities.send || s.provider === 'codex' || s.provider === 'claude',
        });
      }
    } catch (e) {
      const st = status.find((x) => x.provider === d.id);
      if (st) {
        st.available = false;
        st.error = (e as Error).message || String(e);
      }
    }
  }
  sessions.sort((a, b) => b.updated - a.updated);
  return { sessions: sessions.slice(0, limit), providers: status };
}

export async function getSession(
  provider: string,
  id: string,
  limit = 200,
): Promise<{ messages: ChatMessage[]; truncated: boolean }> {
  const adapter = aiRegistry.getAdapter(provider);
  if (!adapter) throw new Error(`unsupported provider: ${provider}`);
  const maxMessages = 2000;
  // `total` counts message events only, which is what truncation refers to.
  const probe = await adapter.getSession(id, { offset: 0, limit: 1, kinds: MESSAGE_KINDS, withRaw: false });
  const want = Math.min(maxMessages, Math.max(1, Math.trunc(limit) || 200));
  const offset = Math.max(0, probe.total - want);
  const detail =
    probe.total <= 1
      ? probe
      : await adapter.getSession(id, { offset, limit: want, kinds: MESSAGE_KINDS, withRaw: false });
  const messages: ChatMessage[] = [];
  for (const event of detail.events) {
    const role = event.kind === 'message.user' ? 'user' : event.kind === 'message.assistant' ? 'assistant' : 'system';
    const text = cleanText(event.text ?? '');
    if (!text) continue;
    messages.push({ role, text, ts: event.time || undefined });
  }
  return { messages: messages.slice(-want), truncated: probe.total > want };
}

/* ------------------------------------------------------------------ search */

const SEARCH_MAX_SESSIONS = 120;
const SEARCH_MESSAGE_LIMIT = 12;
/** Upper bound on how many sessions get their messages read during one search. */
const SEARCH_MESSAGE_SCAN = 40;

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  let at = haystack.indexOf(needle);
  while (at >= 0 && n < 100) {
    n += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return n;
}

/** Matching window with the query wrapped in [brackets], per the SearchHit contract. */
function buildSnippet(text: string, needle: string, max = 160): string {
  const at = text.toLowerCase().indexOf(needle.toLowerCase());
  if (at < 0) return text.length > max ? `${text.slice(0, max)}…` : text;
  const start = Math.max(0, at - 48);
  const end = Math.min(text.length, at + needle.length + 64);
  const head = start > 0 ? '…' : '';
  const tail = end < text.length ? '…' : '';
  return `${head}${text.slice(start, at)}[${text.slice(at, at + needle.length)}]${text.slice(at + needle.length, end)}${tail}`;
}

/**
 * Case-insensitive substring search over session titles + the first N messages of
 * every local codex/claude/dsh session. Title matches rank above message
 * matches; `snippet` highlights the query with [brackets]. Message scanning is
 * bounded so a search on a machine with thousands of sessions stays snappy.
 */
export async function searchSessions(q: string, providers?: string[], limit = 30): Promise<SearchHit[]> {
  const needle = String(q ?? '').trim();
  if (!needle) throw new Error('sessions.search: q is required');
  const lower = needle.toLowerCase();
  const maxHits = Math.min(100, Math.max(1, Math.trunc(limit) || 30));

  const { sessions } = await listSessions(providers, SEARCH_MAX_SESSIONS);
  const hits = new Map<string, SearchHit>();
  const keyOf = (provider: string, id: string): string => `${provider}\u0000${id}`;
  const add = (hit: SearchHit): void => {
    const key = keyOf(hit.provider, hit.id);
    const prev = hits.get(key);
    if (!prev || hit.score > prev.score) hits.set(key, hit);
  };

  // Pass 1 — titles (cheap; listSessions already read the metadata).
  for (const s of sessions) {
    const titleLower = s.title.toLowerCase();
    if (!titleLower.includes(lower)) continue;
    const occurrences = countOccurrences(titleLower, lower);
    add({
      provider: s.provider,
      id: s.id,
      title: s.title,
      cwd: s.cwd,
      snippet: buildSnippet(s.title, needle),
      score: 100 + Math.min(20, occurrences),
    });
  }

  // Pass 2 — first messages of recent sessions that did not match by title.
  const toScan = sessions.filter((s) => !hits.has(keyOf(s.provider, s.id))).slice(0, SEARCH_MESSAGE_SCAN);
  const messageHits = await mapLimit(toScan, 4, async (s): Promise<SearchHit | null> => {
    try {
      const { messages } = await getSession(s.provider, s.id, SEARCH_MESSAGE_LIMIT);
      let best: SearchHit | null = null;
      let matches = 0;
      for (const m of messages) {
        const text = m.text || '';
        const textLower = text.toLowerCase();
        if (!textLower.includes(lower)) continue;
        matches += countOccurrences(textLower, lower);
        if (!best) {
          best = { provider: s.provider, id: s.id, title: s.title, cwd: s.cwd, snippet: buildSnippet(text, needle), score: 0 };
        }
      }
      if (best) best.score = 10 + Math.min(20, matches);
      return best;
    } catch {
      return null;
    }
  });
  for (const hit of messageHits) if (hit) add(hit);

  return [...hits.values()].sort((a, b) => b.score - a.score).slice(0, maxHits);
}

/** Exported for callers that only need the title heuristic (kept for compat). */
export { firstLine };
