import { mkdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AiNewArgs } from '@aiomne/protocol';
import { AgentError } from '../errors.js';

type Project = NonNullable<AiNewArgs['createProject']>;

function absolute(value: string): boolean {
  // A drive-relative Windows path such as \work depends on the agent cwd.
  return !value.includes('\0') && path.isAbsolute(value) &&
    (process.platform !== 'win32' || /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/?\.]+[\\/][^\\/]+)/i.test(value));
}

export function projectRoot(): string {
  const configured = process.env.AIOMNE_PROJECTS_ROOT?.trim();
  if (configured && absolute(configured)) return path.normalize(configured);
  const parent = path.dirname(process.cwd());
  return path.basename(parent).toLowerCase() === 'projects' ? parent : path.join(homedir(), 'Projects');
}

/** Validate even for non-Web callers. An invalid project must never become an implicit cwd. */
export function parseProject(raw: unknown, cwd: unknown): Project | undefined {
  if (raw === undefined) return;
  if (cwd !== undefined || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AgentError('BAD_REQUEST', '请选择新建项目或已有目录。');
  }
  const { name, parent } = raw as Record<string, unknown>;
  if (typeof name !== 'string' || !name || name.length > 255 || name.trim() !== name ||
      /^\.\.?$|[\\/\x00-\x1f]/.test(name) || (process.platform === 'win32' &&
      (/[<>:"|?*]|\.$/.test(name) || /^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name)))) {
    throw new AgentError('BAD_REQUEST', '项目名称必须是有效的单个文件夹名称。');
  }
  if (parent === undefined) return { name };
  if (typeof parent !== 'string' || parent.length > 4096 || parent.trim() !== parent || !absolute(parent)) {
    throw new AgentError('BAD_REQUEST', '项目父目录必须是绝对路径。');
  }
  return { name, parent };
}

export async function createProjectDirectory(project: Project): Promise<string> {
  const root = project.parent ?? projectRoot();
  if (!project.parent) await mkdir(root, { recursive: true });
  const parent = await realpath(root);
  if (!(await stat(parent)).isDirectory()) throw new AgentError('BAD_REQUEST', '项目父目录不是文件夹。');
  const target = path.join(parent, project.name);
  if (path.dirname(target) !== parent) throw new AgentError('BAD_REQUEST', '项目必须在所选父目录下。');
  try {
    // This exclusive mkdir also prevents a retry from opening another session.
    await mkdir(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new AgentError('BAD_REQUEST', '同名目录已存在。请换一个项目名，或选择「已有目录」。');
    }
    throw error;
  }
  return target;
}
