import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

// Desktop local IDs are profile-scoped. They need not contain the CLI UUID.
const desktopSession = z.object({
  sessionId: z.string().startsWith("local_"),
  cliSessionId: z.uuid(),
  priorCliSessionIds: z.array(z.uuid()).nullish(),
  spawnedFrom: z
    .object({
      sessionId: z.string(),
      sideSession: z.boolean().optional(),
      btw: z.boolean().optional(),
    })
    .nullish(),
  forkedFromSessionId: z.string().nullish(),
  title: z.string().nullish(),
  cwd: z.string().nullish(),
  isArchived: z.boolean().optional(),
});
type Session = z.infer<typeof desktopSession>;

export interface ClaudeDesktopSession {
  cwd: string | null;
  title: string | null;
  parentNativeSessionId?: string;
  inherited: string[];
}

async function directories(root: string) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(root, entry.name));
}

async function readProfile(directory: string, signal: AbortSignal) {
  const sessions = new Map<string, Session>();
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const file of entries) {
    signal.throwIfAborted();
    if (!file.isFile() || !/^local_[\w-]+\.json$/u.test(file.name)) continue;
    try {
      const text = await readFile(path.join(directory, file.name), { encoding: "utf8", signal });
      const row = desktopSession.safeParse(JSON.parse(text));
      if (row.success && file.name === `${row.data.sessionId}.json`) {
        sessions.set(row.data.sessionId, row.data);
      }
    } catch {
      // Optional Desktop metadata must not prevent discovering unrelated CLI sessions.
      signal.throwIfAborted();
    }
  }
  return sessions;
}

function visible(row: Session) {
  return !row.isArchived && !row.spawnedFrom?.btw;
}

// A side session has a parent but only an explicit fork may copy prior history.
function forkSources(row: Session, profile: ReadonlyMap<string, Session>): string[] {
  const inherited: string[] = [];
  const seen = new Set([row.sessionId]);
  let fork = row.forkedFromSessionId;
  while (fork) {
    if (seen.has(fork)) return [];
    seen.add(fork);
    const source = profile.get(fork);
    if (!source) break;
    inherited.push(source.cliSessionId, ...(source.priorCliSessionIds ?? []));
    fork = source.forkedFromSessionId;
  }
  return inherited;
}

function parentSession(
  row: Session,
  profile: ReadonlyMap<string, Session>,
  files: ReadonlyMap<string, string | null>,
): string | undefined {
  const seen = new Set<string>();
  let current: Session | undefined = row;
  let parent: string | undefined;
  while (current) {
    if (seen.has(current.sessionId)) return undefined;
    seen.add(current.sessionId);
    const id: string | null | undefined = current.spawnedFrom
      ? current.spawnedFrom.sideSession
        ? current.spawnedFrom.sessionId
        : undefined
      : current.forkedFromSessionId;
    current = id ? profile.get(id) : undefined;
    // Skip temporary side chats and parents whose transcripts are no longer available.
    if (!parent && current && visible(current) && files.get(current.cliSessionId)) {
      parent = current.cliSessionId;
    }
  }
  return parent;
}

/** Null excludes archived, temporary, superseded or ambiguous Desktop identities. */
export async function claudeDesktopSessions(
  home: string | undefined,
  files: ReadonlyMap<string, string | null>,
  signal: AbortSignal,
): Promise<Map<string, ClaudeDesktopSession | null>> {
  const result = new Map<string, ClaudeDesktopSession | null>();
  if (!home || !files.size) return result;
  const root = path.join(home, "Library/Application Support/Claude/claude-code-sessions");
  for (const account of await directories(root)) {
    for (const directory of await directories(account)) {
      const profile = await readProfile(directory, signal);
      for (const row of profile.values()) {
        for (const old of row.priorCliSessionIds ?? []) {
          if (old !== row.cliSessionId) result.set(old, null);
        }
        if (!visible(row) || result.has(row.cliSessionId)) {
          result.set(row.cliSessionId, null);
          continue;
        }
        const parentNativeSessionId = parentSession(row, profile, files);
        result.set(row.cliSessionId, {
          cwd: row.cwd && path.isAbsolute(row.cwd) && !row.cwd.includes("\0") ? row.cwd : null,
          title: row.title ?? null,
          inherited: forkSources(row, profile),
          ...(parentNativeSessionId ? { parentNativeSessionId } : {}),
        });
      }
    }
  }
  return result;
}
