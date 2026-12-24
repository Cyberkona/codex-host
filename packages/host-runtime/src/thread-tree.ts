import type { StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import type { JsonObject, JsonRpcRequest } from "@codexhost/protocol-core";
import {
  clientThreadTreeReadParamsSchema,
  type ClientThreadTree,
  type ThreadTreeDelegation,
} from "@codexhost/shared-contracts";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import { rpcEnvelope, errorMessage } from "./desktop-rpc.js";
import { isSyntheticOrigin } from "./external-client-origin.js";
import { runInCachedPinRead } from "./external-thread-pins.js";

interface ThreadTreeRead extends ClientThreadTree {
  delegations: Record<string, ThreadTreeDelegation>;
}

function parseDelegationCreatedAtMs(value: string): number | undefined {
  const parsed = Date.parse(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function independentThread(record: StoredThreadSummaryV1): boolean {
  return (
    record.state === "ready" &&
    !record.ephemeral &&
    record.showInSidebar !== false &&
    !record.subagent &&
    !record.attachedToThreadId
  );
}

/** Join independent imports in either order. Keep archived links for group unarchive. */
function importedSessionParents(
  summaries: readonly StoredThreadSummaryV1[],
  delegated: ReadonlyMap<string, string>,
): Map<string, string> {
  const imported = new Map<string, string>();
  if (!summaries.some((record) => record.importedParentNativeSessionId)) return imported;
  const key = (harness: string, id: string) => JSON.stringify([harness, id]);
  const identities = new Map<string, string | null>();
  const pending = new Map<string, string>();
  for (const record of summaries) {
    if (!independentThread(record)) continue;
    const { hostThreadId, harnessId, importedParentNativeSessionId } = record;
    for (const ref of [record.nativeSessionRef, record.importSourceRef]) {
      if (!ref) continue;
      const identity = key(harnessId, ref.nativeSessionId);
      const previous = identities.get(identity);
      identities.set(
        identity,
        previous === undefined || previous === hostThreadId ? hostThreadId : null,
      );
    }
    if (importedParentNativeSessionId && !delegated.has(hostThreadId)) {
      pending.set(hostThreadId, key(harnessId, importedParentNativeSessionId));
    }
  }
  for (const [child, identity] of pending) {
    const parent = identities.get(identity);
    if (parent && parent !== child) imported.set(child, parent);
  }

  // Drop imported edges in malformed cycles, preserving the authoritative delegation graph.
  const checked = new Set<string>();
  for (const child of imported.keys()) {
    const path = new Set<string>();
    let cursor: string | undefined = child;
    while (cursor && !checked.has(cursor)) {
      if (path.has(cursor)) {
        let inCycle = false;
        for (const node of path) {
          if (node === cursor) inCycle = true;
          if (inCycle) imported.delete(node);
        }
        break;
      }
      path.add(cursor);
      cursor = delegated.get(cursor) ?? imported.get(cursor);
    }
    for (const node of path) checked.add(node);
  }
  return imported;
}

/** Sidebar links do not confer delegation authority or native Subagent ownership. */
export class ThreadTree {
  constructor(
    private readonly repository: Pick<
      ExternalThreadRepository,
      "listDelegations" | "listThreadHandoffs"
    > &
      Partial<Pick<ExternalThreadRepository, "listSummaries">>,
    private readonly pinnedThreadIds: () => Promise<readonly string[]>,
  ) {}

  async readWithDelegations(): Promise<ThreadTreeRead> {
    const [allDelegations, summaries] = await Promise.all([
      this.repository.listDelegations(),
      this.repository.listSummaries?.() ?? [],
    ]);
    const imported = importedSessionParents(
      summaries,
      new Map(allDelegations.map((entry) => [entry.childHostThreadId, entry.parentHostThreadId])),
    );
    const delegations = allDelegations.filter(
      (entry) => !isSyntheticOrigin(entry.parentHostThreadId),
    );
    const pinned = new Set(
      delegations.length || imported.size
        ? await runInCachedPinRead(() => this.pinnedThreadIds())
        : [],
    );
    const parents: Array<[string, string]> = [];
    const metadata: Array<[string, ThreadTreeDelegation]> = [];
    for (const entry of delegations) {
      if (pinned.has(entry.childHostThreadId)) {
        continue;
      }
      parents.push([entry.childHostThreadId, entry.parentHostThreadId]);
      const createdAtMs = parseDelegationCreatedAtMs(entry.createdAt);
      if (createdAtMs !== undefined) {
        metadata.push([entry.childHostThreadId, { createdAtMs }]);
      }
    }
    for (const [child, parent] of imported) {
      if (!pinned.has(child)) parents.push([child, parent]);
    }
    const importedUnread = summaries
      .filter((record) => record.importedUnread === true && independentThread(record))
      .map((record) => record.hostThreadId);
    return {
      parents: Object.fromEntries(parents),
      delegations: Object.fromEntries(metadata),
      ...(importedUnread.length ? { importedUnread } : {}),
    };
  }

  async read(): Promise<ClientThreadTree> {
    const { parents, importedUnread } = await this.readWithDelegations();
    return { parents, ...(importedUnread ? { importedUnread } : {}) };
  }

  async handle(request: JsonRpcRequest): Promise<JsonObject> {
    const parsed = clientThreadTreeReadParamsSchema.safeParse(request.params ?? {});
    if (!parsed.success)
      return rpcEnvelope(request, {
        error: {
          code: -32602,
          message: "Invalid Thread tree parameters.",
          data: { code: "INVALID_ARGUMENT" },
        },
      });
    try {
      const result = await this.read();
      if (parsed.data.includeHandoffs) {
        const entries = (await this.repository.listThreadHandoffs?.()) ?? [];
        result.handoffs = Object.fromEntries(
          entries.map(({ targetThreadId, handoff }) => [
            targetThreadId,
            { sourceThreadId: handoff.sourceThreadId, createdAtMs: handoff.createdAtMs },
          ]),
        );
      }
      return rpcEnvelope(request, {
        result: {
          parents: result.parents,
          ...(result.importedUnread ? { importedUnread: result.importedUnread } : {}),
          ...(result.handoffs === undefined ? {} : { handoffs: result.handoffs }),
        },
      });
    } catch (error) {
      return rpcEnvelope(request, {
        error: {
          code: -32603,
          message: errorMessage(error),
          data: { code: "INTERNAL_ERROR" },
        },
      });
    }
  }
}
