import type {
  SessionImportCandidate,
  SessionImportHostAdapter,
  SessionImportSessionRequest,
} from "./session-import-host-adapter.ts";

type WorkspaceSource = Omit<SessionImportSessionRequest, "nativeSessionId">;

export type ImportWorkspaces = Map<string, SessionImportCandidate[]>;

/** Snapshot all pages before committing anything: successful imports disappear from the list. */
export async function listImportWorkspaces(
  adapter: Pick<SessionImportHostAdapter, "listCandidates">,
  source: WorkspaceSource,
): Promise<ImportWorkspaces> {
  const workspaces: ImportWorkspaces = new Map();
  const seen = new Set<string>();
  for (let offset = 0; ;) {
    source.signal.throwIfAborted();
    const { candidates, total } = await adapter.listCandidates({ ...source, offset, limit: 500 });
    source.signal.throwIfAborted();
    for (const candidate of candidates) {
      if (seen.has(candidate.nativeSessionId) || candidate.running === true) continue;
      seen.add(candidate.nativeSessionId);
      const sessions = workspaces.get(candidate.cwd) ?? [];
      sessions.push(candidate);
      workspaces.set(candidate.cwd, sessions);
    }
    offset += candidates.length;
    if (offset >= total) return workspaces;
    if (candidates.length === 0) throw new Error("Incomplete session list");
  }
}

/** Host omits already imported rows, so a family can start at an absent parent. */
export function groupImportFamilies(rows: readonly SessionImportCandidate[]) {
  const byId = new Map(rows.map((row) => [row.nativeSessionId, row]));
  const families = new Map<string, { title: string; sessions: SessionImportCandidate[] }>();
  for (const row of rows) {
    let cursor = row;
    const seen = new Set<string>();
    while (cursor.parentNativeSessionId && !seen.has(cursor.nativeSessionId)) {
      seen.add(cursor.nativeSessionId);
      const parent = byId.get(cursor.parentNativeSessionId);
      if (!parent) break;
      cursor = parent;
    }
    const id = cursor.parentNativeSessionId ?? cursor.nativeSessionId;
    if (seen.has(id)) continue;
    const title = cursor.parentNativeSessionId ? cursor.parentTitle : cursor.title;
    const family = families.get(id) ?? { title: title || id, sessions: [] };
    family.sessions.push(row);
    families.set(id, family);
  }
  for (const [id, family] of families) {
    if (!family.sessions.some((row) => row.parentNativeSessionId)) families.delete(id);
  }
  return families;
}

export interface WorkspaceImportProgress {
  readonly imported: number;
  readonly failed: readonly SessionImportCandidate[];
}

/** Commit one native mapping at a time, leaving history loading and navigation to the user. */
export async function importWorkspace(
  adapter: Pick<SessionImportHostAdapter, "importSession">,
  source: WorkspaceSource,
  sessions: readonly SessionImportCandidate[],
  onProgress: (progress: WorkspaceImportProgress) => void,
): Promise<void> {
  let imported = 0;
  const failed: SessionImportCandidate[] = [];
  // Host discovery returns most recent first. Register older sessions first for sidebar order.
  for (const session of [...sessions].reverse()) {
    if (source.signal.aborted) break;
    try {
      await adapter.importSession({ ...source, nativeSessionId: session.nativeSessionId });
      imported++;
    } catch {
      if (source.signal.aborted) break;
      failed.push(session);
    }
    if (!source.signal.aborted) onProgress({ imported, failed: [...failed] });
  }
}
