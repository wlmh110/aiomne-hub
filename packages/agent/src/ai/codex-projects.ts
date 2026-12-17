import { normalizeProjectCwd } from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import { asRecord, str } from './util.js';

type ProjectRpc = (method: 'project/list' | 'project/read' | 'project/update', params: Record<string, unknown>) => Promise<unknown>;
type Project = { id: string; name: string; roots: string[] };

function directoryKey(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\x00-\x1f]/.test(value)) return;
  const { key } = normalizeProjectCwd(value);
  // Accept only absolute POSIX, drive and UNC paths (including the share).
  return /^(?:\/|[a-z]:\\|\\\\[^\\]+\\[^\\]+)/i.test(key) ? key : undefined;
}

function projectOf(value: unknown): Project | undefined {
  const row = asRecord(value);
  const id = str(row?.id);
  const name = str(row?.name);
  if (!id || id.trim() !== id || !name?.trim() || !Array.isArray(row?.roots) || !row.roots.length) return;
  const roots: string[] = [];
  for (const root of row.roots) {
    const key = directoryKey(asRecord(root)?.path);
    if (!key) return;
    roots.push(key);
  }
  return { id, name, roots };
}

/** AIOmne groups sessions by directory. One directory may be listed by
 * several native projects, including projects spanning multiple roots. */
export async function renameCodexProject(cwd: string, name: string, rpc: ProjectRpc): Promise<void> {
  const key = directoryKey(cwd);
  if (!key || !name.trim() || name.length > 200 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new AgentError('BAD_REQUEST', '项目目录或名称无效');
  }
  const incomplete = () => new AgentError('UNSUPPORTED', 'Codex 返回的项目列表不完整，无法安全同步名称');
  const cursors = new Set<string>();
  const seen = new Set<string>();
  let cursor: string | null = null;
  let match: Project | undefined;
  for (;;) {
    const page = asRecord(await rpc('project/list', { cursor, limit: 100 }));
    if (!Array.isArray(page?.data)) throw incomplete();
    for (const row of page.data) {
      const project = projectOf(row);
      if (!project || seen.has(project.id)) throw incomplete();
      seen.add(project.id);
      if (!project.roots.includes(key)) continue;
      if (match || project.roots.length !== 1) {
        throw new AgentError('BAD_REQUEST', '该目录属于多个项目或多目录项目，请在 Codex 中改名');
      }
      match = project;
    }
    if (page.hasMore !== undefined && page.hasMore !== (page.nextCursor !== null)) throw incomplete();
    if (page.nextCursor === null) break;
    const next = str(page.nextCursor);
    if (!next?.trim() || cursors.has(next) || !page.data.length) throw incomplete();
    cursors.add(next);
    cursor = next;
  }
  if (!match) throw new AgentError('NOT_FOUND', '未找到与该目录匹配的 Codex 项目');

  // The selected project might have changed while listing the remaining pages.
  const projectId = match.id;
  const current = projectOf(asRecord(await rpc('project/read', { projectId }))?.project);
  if (current?.id !== projectId || current.roots.length !== 1 || current.roots[0] !== key || current.name !== match.name) {
    throw new AgentError('BUSY', '无法确认 Codex 项目的最新状态，请刷新后重试');
  }
  if (current.name === name) return;
  // Send only the name. Replaying stale roots or metadata could undo other edits.
  const updated = projectOf(asRecord(await rpc('project/update', { projectId, name }))?.project);
  if (updated?.id !== projectId || updated.name !== name || updated.roots.length !== 1 || updated.roots[0] !== key) {
    throw new AgentError('INTERNAL', 'Codex 未确认项目名称，请在 Codex 中核对后再操作');
  }
}
