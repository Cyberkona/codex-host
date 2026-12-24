import type { HarnessId, HostThreadId } from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";
import {
  groupImportFamilies,
  importWorkspace,
  listImportWorkspaces,
  type WorkspaceImportProgress,
} from "../src/client/workspace-import.ts";

const source = {
  hostId: "remote-peer:dev",
  harnessId: "claude-code" as HarnessId,
  signal: new AbortController().signal,
};
const session = (nativeSessionId: string, cwd = "/project") => ({
  nativeSessionId,
  cwd,
  title: null,
  updatedAt: 1,
  running: null,
});

describe("workspace session import", () => {
  it("groups exact working directories across pages and skips running and overlapping rows", async () => {
    const rows = [
      session("new"),
      session("nested", "/project/lib"),
      session("new"),
      { ...session("busy"), running: true },
      session("old"),
    ];
    const groups = await listImportWorkspaces(
      {
        async listCandidates({ offset = 0, hostId, harnessId }) {
          expect([hostId, harnessId]).toEqual([source.hostId, source.harnessId]);
          return { candidates: rows.slice(offset, offset + 2), total: rows.length };
        },
      },
      source,
    );
    expect(groups.get("/project")).toEqual([session("new"), session("old")]);
    expect(groups.get("/project/lib")).toEqual([session("nested", "/project/lib")]);
  });

  it("selects the same branch set before or after its parent has been imported", () => {
    const a = { ...session("first"), parentNativeSessionId: "root", parentTitle: "Main" };
    const b = { ...session("second"), parentNativeSessionId: "first" };
    const root = { ...session("root"), title: "Main" };
    const other = session("other");
    expect(groupImportFamilies([b, other, root, a])).toEqual(
      new Map([["root", { title: "Main", sessions: [b, root, a] }]]),
    );
    expect(groupImportFamilies([a, other, b])).toEqual(
      new Map([["root", { title: "Main", sessions: [a, b] }]]),
    );
  });

  it("keeps partial results and stops scheduling sessions on dismissal", async () => {
    const controller = new AbortController();
    const committed: string[] = [];
    let progress: WorkspaceImportProgress | undefined;
    await importWorkspace(
      {
        async importSession({ nativeSessionId, hostId, harnessId }) {
          if (nativeSessionId === "failed") throw new Error("Unavailable");
          committed.push([hostId, harnessId, nativeSessionId].join("/"));
          return { threadId: nativeSessionId as HostThreadId };
        },
      },
      { ...source, signal: controller.signal },
      [session("skip"), session("new"), session("failed"), session("old")],
      (next) => {
        progress = next;
        if (next.imported === 2) controller.abort();
      },
    );
    expect(progress).toEqual({ imported: 2, failed: [session("failed")] });
    expect(committed).toEqual([
      "remote-peer:dev/claude-code/old",
      "remote-peer:dev/claude-code/new",
    ]);
  });
});
