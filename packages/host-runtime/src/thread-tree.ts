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

export function cyclicParentChildren(
  parents: ReadonlyMap<string, string>,
  starts: Iterable<string>,
): Set<string> {
  const checked = new Set<string>();
  const cyclic = new Set<string>();
  for (const start of starts) {
    if (checked.has(start)) continue;
    const chain: string[] = [];
    const positions = new Map<string, number>();
    let current: string | undefined = start;
    while (current !== undefined && !checked.has(current)) {
      const position = positions.get(current);
      if (position !== undefined) {
        for (const child of chain.slice(position)) cyclic.add(child);
        break;
      }
      positions.set(current, chain.length);
      chain.push(current);
      current = parents.get(current);
    }
    for (const child of chain) checked.add(child);
  }
  return cyclic;
}

/** Join independent Sessions in either import order. Archived edges allow group unarchive. */
function importedSessionParents(
  records: readonly StoredThreadSummaryV1[],
  delegated: ReadonlySet<string>,
): Map<string, string> {
  const parents = new Map<string, string>();
  if (!records.some((record) => record.importedParentNativeSessionId)) return parents;
  const key = (harness: string, id: string) => JSON.stringify([harness, id]);
  const identities = new Map<string, string | null>();
  const pending = new Map<string, string>();
  for (const record of records) {
    // Keep both endpoints outside delegation (including peer and client origins) and Side Chats.
    if (
      record.state !== "ready" ||
      record.ephemeral ||
      record.showInSidebar === false ||
      record.subagent ||
      record.attachedToThreadId ||
      delegated.has(record.hostThreadId)
    )
      continue;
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
    if (importedParentNativeSessionId)
      pending.set(hostThreadId, key(harnessId, importedParentNativeSessionId));
  }
  for (const [child, identity] of pending) {
    const parent = identities.get(identity);
    if (parent && parent !== child) parents.set(child, parent);
  }
  for (const id of cyclicParentChildren(parents, parents.keys())) parents.delete(id);
  return parents;
}

/** Sidebar links do not confer delegation authority or native Subagent ownership. */
export class ThreadTree {
  constructor(
    private readonly repository: Pick<
      ExternalThreadRepository,
      "listDelegations" | "listThreadHandoffs" | "listSummaries"
    >,
    private readonly pinnedThreadIds: () => Promise<readonly string[]>,
  ) {}

  async readWithDelegations(summaries = this.repository.listSummaries()): Promise<ThreadTreeRead> {
    const [allDelegations, records] = await Promise.all([
      this.repository.listDelegations(),
      summaries,
    ]);
    const imported = importedSessionParents(
      records,
      new Set(allDelegations.map((entry) => entry.childHostThreadId)),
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
    return { parents: Object.fromEntries(parents), delegations: Object.fromEntries(metadata) };
  }

  async read(): Promise<ClientThreadTree> {
    const { parents } = await this.readWithDelegations();
    return { parents };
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
