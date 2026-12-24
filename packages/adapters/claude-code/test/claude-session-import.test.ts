import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ClaudeCodeAdapter } from "../src/claude-code-adapter.js";
import { ClaudeSessionImportIndex, claudeProjectsDirectory } from "../src/claude-session-import.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "codexhost-claude-import-")));
  roots.push(root);
  const config = path.join(root, ".claude");
  const projects = path.join(config, "projects");
  const projectStore = path.join(projects, "-encoded-project");
  const cwd = path.join(root, "project");
  await mkdir(projectStore, { recursive: true });
  await mkdir(cwd);
  const environment = { CLAUDE_CONFIG_DIR: config };
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const entries = (id = sessionId, entrypoint = "sdk-ts") => [
    {
      type: "user",
      uuid: "22222222-2222-4222-8222-222222222222",
      parentUuid: null,
      isSidechain: false,
      message: { role: "user", content: "First prompt" },
      sessionId: id,
      cwd,
      entrypoint,
      timestamp: "2026-09-16T00:00:00.000Z",
    },
    {
      type: "assistant",
      uuid: "33333333-3333-4333-8333-333333333333",
      parentUuid: "22222222-2222-4222-8222-222222222222",
      isSidechain: false,
      message: { role: "assistant", content: [{ type: "text", text: "Answer" }] },
      sessionId: id,
      cwd,
      entrypoint,
      timestamp: "2026-09-16T00:00:01.000Z",
    },
  ];
  const save = async (values: unknown[] = entries(), id = sessionId, directory = projectStore) => {
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `${id}.jsonl`);
    await writeFile(file, values.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return file;
  };
  const index = () => new ClaudeSessionImportIndex(environment);
  const signal = () => new AbortController().signal;
  return {
    root,
    config,
    projects,
    projectStore,
    cwd,
    environment,
    sessionId,
    entries,
    save,
    index,
    signal,
  };
}

describe("Claude Code native Session import discovery", () => {
  it("imports only unread Desktop turns and refreshes the hint independently of the transcript", async () => {
    const f = await fixture();
    await f.save();
    const profile = path.join(
      f.root,
      "Library/Application Support/Claude/claude-code-sessions/a/b",
    );
    await mkdir(profile, { recursive: true });
    const index = new ClaudeSessionImportIndex({ HOME: f.root, USERPROFILE: f.root });
    const edge = Date.now() - 10_000;
    for (const [times, unread] of [
      [{ lastTurnEdgeAt: edge }, true],
      [{ lastTurnEdgeAt: edge, lastFocusedAt: edge }, false],
      [{ lastTurnEdgeAt: edge, lastFocusedAt: edge - 1 }, true],
      [{ lastTurnEdgeAt: edge, lastFocusedAt: edge + 1 }, false],
      [{ lastTurnEdgeAt: edge, lastFocusedAt: null }, false],
      [{ lastTurnEdgeAt: edge, lastFocusedAt: "invalid" }, false],
      [{ lastTurnEdgeAt: edge, lastFocusedAt: -1 }, false],
      [{ lastTurnEdgeAt: 0 }, false],
      [{ lastTurnEdgeAt: Date.now() + 86_400_000 }, false],
      [{}, false],
    ] as const) {
      await writeFile(
        path.join(profile, "local_example.json"),
        JSON.stringify({
          sessionId: "local_example",
          cliSessionId: f.sessionId,
          title: "Desktop",
          postTurnSummary: { status_category: "blocked" },
          ...times,
        }),
      );
      const [source] = await index.list(f.signal());
      expect(source?.candidate.title).toBe("Desktop");
      if (unread) expect(source?.candidate).toHaveProperty("importedUnread", true);
      else expect(source?.candidate).not.toHaveProperty("importedUnread");
      expect(await index.resolve(f.sessionId, f.signal())).toEqual(source);
    }
  });

  it("restores Desktop fork ancestry and skips temporary, archived and superseded transcripts", async () => {
    const f = await fixture();
    const profile = path.join(
      f.root,
      "Library/Application Support/Claude/claude-code-sessions/a/b",
    );
    await mkdir(profile, { recursive: true });
    const save = (id: string, data: object) =>
      writeFile(
        path.join(profile, `local_${id}.json`),
        JSON.stringify({ sessionId: `local_${id}`, cwd: f.cwd, ...data }),
      );
    const root = f.sessionId;
    const prior = "44444444-4444-4444-8444-444444444444";
    const btw = "55555555-5555-4555-8555-555555555555";
    const child = "66666666-6666-4666-8666-666666666666";
    const archived = "77777777-7777-4777-8777-777777777777";
    const unrelated = "88888888-8888-4888-8888-888888888888";
    const parentLocal = "99999999-9999-4999-8999-999999999999";
    await save(parentLocal, { cliSessionId: root, priorCliSessionIds: [prior], title: "Root" });
    await save(btw, {
      cliSessionId: btw,
      spawnedFrom: { sessionId: `local_${parentLocal}`, sideSession: true, btw: true },
      forkedFromSessionId: `local_${parentLocal}`,
    });
    await save(child, { cliSessionId: child, forkedFromSessionId: `local_${btw}`, title: "Fork" });
    await save(archived, { cliSessionId: archived, isArchived: true });
    await save(unrelated, { cliSessionId: unrelated, forkedFromSessionId: `local_${parentLocal}` });
    for (const id of [root, prior, archived]) await f.save(f.entries(id), id);
    await f.save([...f.entries(archived), ...f.entries(unrelated)], unrelated);
    const fork = f.entries(child).map((row) => ({ ...row, cwd: path.join(f.cwd, "gone") }));
    await f.save([...f.entries(prior), ...f.entries(btw), ...fork], child);
    const index = new ClaudeSessionImportIndex({ HOME: f.root, USERPROFILE: f.root });
    const listed = await index.list(f.signal());
    expect(listed.map(({ candidate }) => candidate.nativeSessionId).sort()).toEqual([root, child]);
    const source = listed.find(({ candidate }) => candidate.nativeSessionId === child);
    expect(source?.candidate).toMatchObject({
      cwd: f.cwd,
      title: "Fork",
      parentNativeSessionId: root,
      parentTitle: "Root",
    });
    expect(await index.resolve(child, f.signal())).toEqual(source);
    await save(parentLocal, { cliSessionId: root, priorCliSessionIds: [prior], title: "Renamed" });
    expect(
      (await index.list(f.signal())).find(({ candidate }) => candidate.nativeSessionId === child)
        ?.candidate.parentTitle,
    ).toBe("Renamed");
    await f.save([...fork, ...f.entries(prior)], child);
    expect(await index.resolve(child, f.signal())).toBeNull();
    expect(await index.resolve(archived, f.signal())).toBeNull();
  });

  it("restores local Agent and nested Task links without importing sidechains as Sessions", async () => {
    const f = await fixture();
    const directory = path.join(f.projectStore, f.sessionId, "subagents");
    const [user, assistant] = f.entries();
    const calls = ["direct", "missing", "legacy"];
    const file = await f.save([
      user,
      {
        ...assistant,
        message: {
          role: "assistant",
          content: calls.map((id) => ({
            type: "tool_use",
            name: id === "legacy" ? "Task" : "Agent",
            id,
            input: { description: id, prompt: "Inspect", run_in_background: id === "direct" },
          })),
        },
      },
      ...calls.map((id) => ({
        ...user,
        uuid: `result-${id}`,
        toolUseResult: { agentId: id },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
        },
      })),
    ]);
    for (const id of ["nested", "legacy"]) {
      await f.save([{ ...user, isSidechain: true, agentId: id }], `agent-${id}`, directory);
    }
    const sidechain = { isSidechain: true, agentId: "direct" };
    await f.save(
      [
        { ...user, ...sidechain },
        {
          ...assistant,
          ...sidechain,
          message: {
            role: "assistant",
            content: [{ type: "tool_use", name: "Agent", id: "nested-call", input: {} }],
          },
        },
        {
          ...user,
          ...sidechain,
          uuid: "nested-result",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "nested-call", content: "spawned" }],
          },
        },
        { ...assistant, ...sidechain, uuid: "other-branch" },
      ],
      "agent-direct",
      directory,
    );
    await writeFile(
      path.join(directory, "agent-direct.meta.json"),
      JSON.stringify({ toolUseId: "direct", finished: true, agentType: "Explore" }),
    );
    await writeFile(
      path.join(directory, "agent-nested.meta.json"),
      JSON.stringify({
        toolUseId: "nested-call",
        parentAgentId: "direct",
        description: "Follow-up",
        finished: true,
      }),
    );
    const before = await readFile(file, "utf8");
    const [source] = await f.index().list(f.signal());
    const adapter = new ClaudeCodeAdapter({ environment: f.environment });
    try {
      expect(await adapter.sessionImport.listCandidates()).toMatchObject({
        ok: true,
        value: [{ nativeSessionId: f.sessionId }],
      });
      const input = { cwd: f.cwd, nativeRef: source!.nativeRef };
      const snapshot = await adapter.readSnapshot(input);
      expect(snapshot).toMatchObject({
        ok: true,
        value: {
          turns: [
            {
              items: [
                {
                  item: {
                    type: "subagentDelegation",
                    operation: "spawn",
                    subagents: [
                      { nativeSubagentId: "direct", role: "Explore", status: "completed" },
                    ],
                  },
                },
                { item: { type: "toolExecution", toolName: "Agent" } },
                {
                  item: { type: "subagentDelegation", subagents: [{ nativeSubagentId: "legacy" }] },
                },
              ],
            },
          ],
          nestedSubagents: [
            {
              parentNativeSubagentId: "direct",
              nativeSubagentId: "nested",
              description: "Follow-up",
            },
          ],
        },
      });
      expect(await adapter.readSnapshot(input)).toEqual(snapshot);
      const child = await adapter.subagents.readSnapshot({
        parent: input.nativeRef,
        nativeSubagentId: "direct",
        cwd: f.cwd,
        availableOnly: true,
      });
      expect(child).toMatchObject({
        ok: true,
        value: {
          turns: [
            {
              items: [
                {
                  item: { type: "subagentDelegation", subagents: [{ nativeSubagentId: "nested" }] },
                },
                { item: { type: "agentMessage", text: "Answer" } },
              ],
            },
          ],
        },
      });
      expect(await readFile(file, "utf8")).toBe(before);
    } finally {
      await adapter.close();
    }
  });

  it("honors CLAUDE_CONFIG_DIR and the platform home fallback", () => {
    const home = path.resolve("synthetic-home");
    expect(claudeProjectsDirectory({ HOME: home, USERPROFILE: home })).toBe(
      path.join(home, ".claude", "projects"),
    );
    expect(claudeProjectsDirectory({ CLAUDE_CONFIG_DIR: path.join(home, "custom") })).toBe(
      path.join(home, "custom", "projects"),
    );
  });

  it.each(["sdk-ts", "codexhost-sdk"])(
    "discovers %s Sessions and resolves the same resumable native identity",
    async (entrypoint) => {
      const f = await fixture();
      const file = await f.save([
        ...f.entries(f.sessionId, entrypoint),
        { type: "ai-title", aiTitle: "Generated title", sessionId: f.sessionId },
        { type: "custom-title", customTitle: "Renamed title", sessionId: f.sessionId },
      ]);
      const before = await readFile(file, "utf8");
      const index = f.index();
      const listed = await index.list(f.signal());
      expect(listed).toMatchObject([
        {
          candidate: {
            nativeSessionId: f.sessionId,
            cwd: f.cwd,
            title: "Renamed title",
            running: null,
          },
          nativeRef: {
            harnessId: "claude-code",
            nativeSessionId: f.sessionId,
            formatVersion: 1,
          },
        },
      ]);
      expect(listed[0]?.nativeRef).not.toHaveProperty("locator");
      expect(await index.resolve(f.sessionId, f.signal())).toEqual(listed[0]);
      expect(await readFile(file, "utf8")).toBe(before);
    },
  );

  it("uses native title precedence and only extracts text from the first user prompt", async () => {
    const f = await fixture();
    const [user, assistant] = f.entries();
    await f.save([
      {
        ...user,
        message: {
          role: "user",
          content: [
            { type: "tool_result", content: "private tool output" },
            { type: "text", text: "Visible" },
            { type: "text", text: "prompt" },
          ],
        },
      },
      assistant,
    ]);
    expect(await f.index().list(f.signal())).toMatchObject([
      { candidate: { title: "Visible prompt" } },
    ]);
  });

  it("does not use Claude local-command metadata as a fallback title", async () => {
    const f = await fixture();
    const [user, assistant] = f.entries();
    await f.save([
      {
        ...user,
        message: {
          role: "user",
          content:
            "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>",
        },
      },
      {
        ...user,
        uuid: "99999999-9999-4999-8999-999999999999",
        message: {
          role: "user",
          content:
            "<command-name>/login</command-name><command-message>login</command-message><command-args></command-args>",
        },
      },
      assistant,
    ]);
    const [source] = await f.index().list(f.signal());
    expect(source?.candidate.title).toBeNull();
  });

  it("normalizes and bounds a prompt used as the fallback title", async () => {
    const f = await fixture();
    const [user, assistant] = f.entries();
    await f.save([
      {
        ...user,
        message: { role: "user", content: `  Real\n prompt   ${"x".repeat(200)}` },
      },
      assistant,
    ]);
    const [source] = await f.index().list(f.signal());
    expect(source?.candidate.title).toMatch(/^Real prompt x+…$/u);
    expect(source?.candidate.title).toHaveLength(120);
  });

  it("skips non-main, invalid, empty, nested and unavailable Sessions", async () => {
    const f = await fixture();
    const ids = {
      valid: f.sessionId,
      wrongIdentity: "44444444-4444-4444-8444-444444444444",
      sidechain: "55555555-5555-4555-8555-555555555555",
      empty: "66666666-6666-4666-8666-666666666666",
      missingCwd: "77777777-7777-4777-8777-777777777777",
      nested: "88888888-8888-4888-8888-888888888888",
    };
    await f.save();
    await f.save(f.entries(f.sessionId), ids.wrongIdentity);
    await f.save(
      f.entries(ids.sidechain).map((entry) => ({ ...entry, isSidechain: true })),
      ids.sidechain,
    );
    await f.save(
      [{ type: "ai-title", aiTitle: "No conversation", sessionId: ids.empty }],
      ids.empty,
    );
    await f.save(
      f.entries(ids.missingCwd).map((entry) => ({
        ...entry,
        cwd: path.join(f.root, "missing"),
      })),
      ids.missingCwd,
    );
    await f.save(
      f.entries(ids.nested),
      ids.nested,
      path.join(f.projectStore, f.sessionId, "subagents"),
    );
    expect(
      (await f.index().list(f.signal())).map(({ candidate }) => candidate.nativeSessionId),
    ).toEqual([ids.valid]);
  });

  it("revalidates at import, rejects duplicate identities and stops after Adapter close", async () => {
    const f = await fixture();
    const selected = await f.save();
    const index = f.index();
    expect(await index.list(f.signal())).toHaveLength(1);
    await writeFile(selected, "{not-json}\n");
    expect(await index.resolve(f.sessionId, f.signal())).toBeNull();

    await f.save();
    await f.save(f.entries(), f.sessionId, path.join(f.projects, "-other-project"));
    expect(await index.list(f.signal())).toEqual([]);
    await expect(index.resolve(f.sessionId, f.signal())).rejects.toThrow("ambiguous");

    const adapter = new ClaudeCodeAdapter({ environment: f.environment });
    await adapter.close();
    expect(await adapter.sessionImport.listCandidates()).toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
  });

  it("keeps unrelated Sessions importable across duplicate discovery, refresh and removal", async () => {
    const f = await fixture();
    const original = await f.save();
    const originalText = await readFile(original, "utf8");
    const uniqueId = "99999999-9999-4999-8999-999999999999";
    await f.save(f.entries(uniqueId), uniqueId);
    const adapter = new ClaudeCodeAdapter({ environment: f.environment });
    try {
      expect(await adapter.sessionImport.listCandidates()).toMatchObject({
        ok: true,
        value: expect.arrayContaining([
          expect.objectContaining({ nativeSessionId: f.sessionId }),
          expect.objectContaining({ nativeSessionId: uniqueId }),
        ]),
      });
      const duplicates = await Promise.all(
        ["-other-project", "-third-project"].map((directory) =>
          f.save(f.entries(), f.sessionId, path.join(f.projects, directory)),
        ),
      );
      // Both fresh and cached scans must hide every copy, including the first one seen.
      for (let refresh = 0; refresh < 2; refresh++) {
        const listed = await adapter.sessionImport.listCandidates();
        expect(listed).toMatchObject({ ok: true, value: [{ nativeSessionId: uniqueId }] });
        expect(listed.ok && listed.value).toHaveLength(1);
      }
      expect(await adapter.sessionImport.resolveCandidate(f.sessionId)).toMatchObject({
        ok: false,
        error: { code: "unavailable" },
      });
      expect(await adapter.sessionImport.resolveCandidate(uniqueId)).toMatchObject({
        ok: true,
        value: { nativeRef: { nativeSessionId: uniqueId } },
      });
      await Promise.all(duplicates.map((file) => rm(file)));
      const restored = await adapter.sessionImport.listCandidates();
      expect(restored.ok && restored.value).toHaveLength(2);
      expect(await adapter.sessionImport.resolveCandidate(f.sessionId)).toMatchObject({
        ok: true,
        value: { nativeRef: { nativeSessionId: f.sessionId } },
      });
      expect(await readFile(original, "utf8")).toBe(originalText);
    } finally {
      await adapter.close();
    }
  });

  it("does not list an identity that resolve would reject because of an invalid duplicate", async () => {
    const f = await fixture();
    await f.save();
    await f.save([], f.sessionId, path.join(f.projects, "-invalid-copy"));
    const uniqueId = "99999999-9999-4999-8999-999999999999";
    await f.save(f.entries(uniqueId), uniqueId);
    const index = f.index();
    expect(await index.list(f.signal())).toMatchObject([
      { candidate: { nativeSessionId: uniqueId } },
    ]);
    await expect(index.resolve(f.sessionId, f.signal())).rejects.toThrow("ambiguous");
  });

  it("exposes only browser metadata and reports a removed Session as not found", async () => {
    const f = await fixture();
    const file = await f.save();
    const adapter = new ClaudeCodeAdapter({ environment: f.environment });
    const listed = await adapter.sessionImport.listCandidates();
    expect(listed).toMatchObject({
      ok: true,
      value: [{ nativeSessionId: f.sessionId, title: "First prompt", cwd: f.cwd }],
    });
    expect(JSON.stringify(listed)).not.toContain(file);
    await rm(file);
    expect(await adapter.sessionImport.resolveCandidate(f.sessionId)).toMatchObject({
      ok: false,
      error: { code: "sessionNotFound" },
    });
    await adapter.close();
  });
});
