import { readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { sessionImportTitle } from "@codexhost/harness-adapter/session-import";
import { z } from "zod";

// Local Desktop IDs and CLI UUIDs belong to different namespaces. Never match
// them by stripping the "local_" prefix or by comparing display titles.
const desktopSchema = z.object({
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
  cwd: z.string().nullish(),
  title: z.string().nullish(),
  isArchived: z.boolean().optional(),
  // Malformed optional timestamps should not discard otherwise valid lineage.
  lastTurnEdgeAt: z.unknown().optional(),
  lastFocusedAt: z.unknown().optional(),
});
type DesktopRecord = z.infer<typeof desktopSchema>;

export interface ClaudeDesktopSession {
  cwd: string | null;
  title: string | null;
  parentNativeSessionId?: string;
  parentTitle?: string;
  importedUnread?: true;
  inherited: string[];
}

async function directories(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(root, entry.name));
}

async function profileSessions(directory: string, signal: AbortSignal) {
  const sessions = new Map<string, DesktopRecord>();
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const file of entries) {
    signal.throwIfAborted();
    if (!file.isFile() || !/^local_[\w-]+\.json$/u.test(file.name)) continue;
    try {
      const data = await readFile(path.join(directory, file.name), { encoding: "utf8", signal });
      const row = desktopSchema.safeParse(JSON.parse(data));
      if (row.success && file.name === `${row.data.sessionId}.json`) {
        sessions.set(row.data.sessionId, row.data);
      }
    } catch {
      // A missing or partially written Desktop record cannot authorize a foreign prefix.
      signal.throwIfAborted();
    }
  }
  return sessions;
}

function visible(row: DesktopRecord) {
  return !row.isArchived && !row.spawnedFrom?.btw;
}

/** Desktop omits lastFocusedAt for a never-opened conversation. */
function hasUnreadTurn({ lastTurnEdgeAt: edge, lastFocusedAt: focus }: DesktopRecord): boolean {
  if (typeof edge !== "number" || !Number.isSafeInteger(edge) || edge <= 0 || edge > Date.now())
    return false;
  return (
    focus === undefined ||
    (typeof focus === "number" && Number.isSafeInteger(focus) && focus > 0 && focus < edge)
  );
}

function relation(
  row: DesktopRecord,
  profile: Map<string, DesktopRecord>,
  available: Set<string>,
): ClaudeDesktopSession {
  const session: ClaudeDesktopSession = {
    cwd: row.cwd && path.isAbsolute(row.cwd) ? row.cwd : null,
    title: sessionImportTitle(row.title, 120),
    ...(hasUnreadTurn(row) ? { importedUnread: true } : {}),
    inherited: [],
  };
  // Only an explicit fork permits copied history, including superseded CLI IDs
  // of the source conversation. A regular side session does not.
  const seen = new Set([row.sessionId]);
  let fork = row.forkedFromSessionId;
  while (fork && !seen.has(fork)) {
    seen.add(fork);
    const source = profile.get(fork);
    if (!source) break;
    session.inherited.push(source.cliSessionId, ...(source.priorCliSessionIds ?? []));
    fork = source.forkedFromSessionId;
  }
  seen.clear();
  let current = row;
  while (!seen.has(current.sessionId)) {
    seen.add(current.sessionId);
    const id = current.spawnedFrom
      ? current.spawnedFrom.sideSession && current.spawnedFrom.sessionId
      : current.forkedFromSessionId;
    const parent = id && profile.get(id);
    if (!parent || seen.has(parent.sessionId)) break;
    if (visible(parent) && available.has(parent.cliSessionId)) {
      session.parentNativeSessionId = parent.cliSessionId;
      const title = sessionImportTitle(parent.title, 120);
      if (title) session.parentTitle = title;
      break;
    }
    current = parent;
  }
  return session;
}

/** A null entry is an archived, temporary, ambiguous, or superseded identity. */
export async function claudeDesktopSessions(
  environment: NodeJS.ProcessEnv,
  files: readonly string[],
  signal: AbortSignal,
): Promise<Map<string, ClaudeDesktopSession | null>> {
  const result = new Map<string, ClaudeDesktopSession | null>();
  const home = environment.HOME || os.homedir();
  if (
    environment.CLAUDE_CONFIG_DIR &&
    path.resolve(environment.CLAUDE_CONFIG_DIR) !== path.join(home, ".claude")
  )
    return result;
  const available = new Set<string>();
  const duplicates = new Set<string>();
  for (const file of files) {
    const id = path.basename(file, ".jsonl");
    if (available.has(id)) duplicates.add(id);
    available.add(id);
  }
  for (const id of duplicates) available.delete(id);
  const root = path.join(home, "Library/Application Support/Claude/claude-code-sessions");
  for (const account of await directories(root)) {
    for (const directory of await directories(account)) {
      const profile = await profileSessions(directory, signal);
      for (const row of profile.values()) {
        for (const old of row.priorCliSessionIds ?? []) {
          if (old !== row.cliSessionId) result.set(old, null);
        }
        result.set(
          row.cliSessionId,
          !visible(row) || result.has(row.cliSessionId) ? null : relation(row, profile, available),
        );
      }
    }
  }
  return result;
}
