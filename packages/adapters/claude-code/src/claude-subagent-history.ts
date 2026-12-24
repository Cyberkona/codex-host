import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import type { HostSubagentDelegationItem, HostThreadSnapshot } from "@codexhost/harness-adapter";
import type { HostItemId } from "@codexhost/shared-contracts";

import { findClaudeTranscript } from "./claude-transcript.js";

interface ClaudeChild {
  id: string;
  callId?: string;
  parentId?: string;
  description?: string;
  role?: string;
  model?: string;
  finished?: boolean;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function metadata(id: string, value: unknown): ClaudeChild | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const parentId = stringField(record.parentAgentId);
  if (record.parentAgentId != null && (!parentId || parentId === id)) return null;
  const callId = stringField(record.toolUseId);
  const role = stringField(record.agentType)?.slice(0, 1_024);
  const description = stringField(record.description)?.slice(0, 4_096);
  const model = stringField(record.model);
  return {
    id,
    ...(callId ? { callId } : {}),
    ...(parentId ? { parentId } : {}),
    ...(role ? { role } : {}),
    ...(description ? { description } : {}),
    ...(model ? { model } : {}),
    ...(typeof record.finished === "boolean" ? { finished: record.finished } : {}),
  };
}

/** Only index transcripts the native SDK can open. Child contents stay lazy. */
export async function readClaudeSubagentFiles(input: {
  cwd: string;
  sessionId: string;
  environment: NodeJS.ProcessEnv;
}): Promise<ClaudeChild[]> {
  const transcript = await findClaudeTranscript(input);
  if (!transcript) return [];
  const dir = path.join(path.dirname(transcript), input.sessionId, "subagents");
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
  const children: ClaudeChild[] = [];
  for (const file of files) {
    const id = /^agent-([A-Za-z0-9_-]+)\.jsonl$/u.exec(file)?.[1];
    if (!id) continue;
    const sidecar = `agent-${id}.meta.json`;
    if (!files.has(sidecar)) {
      // Older Claude versions only give the child ID in the parent tool result.
      children.push({ id });
      continue;
    }
    try {
      const child = metadata(id, JSON.parse(await readFile(path.join(dir, sidecar), "utf8")));
      if (child) children.push(child);
    } catch {
      // An incomplete sidecar must not prevent reading other agents or the main history.
    }
  }
  return children;
}

export type ClaudeSubagentFiles = Awaited<ReturnType<typeof readClaudeSubagentFiles>>;

export function nestedClaudeSubagents(
  files: ClaudeSubagentFiles,
): NonNullable<HostThreadSnapshot["nestedSubagents"]> {
  const available = new Set(files.map(({ id }) => id));
  return files.flatMap((child) =>
    child.parentId && available.has(child.parentId)
      ? [
          {
            nativeSubagentId: child.id,
            parentNativeSubagentId: child.parentId,
            description: child.description ?? child.role ?? "Agent",
            ...(child.role ? { role: child.role } : {}),
          },
        ]
      : [],
  );
}

/** A sidecar links a spawn even when the SDK omits the original toolUseResult. */
export function historicalClaudeDelegation(
  files: ClaudeSubagentFiles,
  parentId: string | undefined,
  itemId: HostItemId,
  block: Record<string, unknown>,
  resultId: string | undefined,
  output: string | undefined,
): HostSubagentDelegationItem | undefined {
  if (block.name !== "Agent" && block.name !== "Task") return;
  const matches = files.filter(
    (child) =>
      child.parentId === parentId &&
      (child.callId ? child.callId === block.id : child.id === resultId),
  );
  const child = matches[0];
  if (!child || matches.length !== 1 || (resultId && child.id !== resultId)) return;
  const input = (block.input ?? {}) as Record<string, unknown>;
  const prompt = stringField(input.prompt);
  const role = child.role ?? stringField(input.subagent_type)?.slice(0, 1_024);
  const background = input.run_in_background === true || input.run_in_background === "true";
  return {
    type: "subagentDelegation",
    itemId,
    operation: "spawn",
    ...(prompt ? { prompt } : {}),
    subagents: [
      {
        subagentId: child.id,
        nativeSubagentId: child.id,
        description:
          child.description ??
          stringField(input.description)?.slice(0, 4_096) ??
          role ??
          block.name,
        ...(role ? { role } : {}),
        ...(child.model ? { model: child.model } : {}),
        background,
        status:
          child.finished === false || (background && !child.finished) ? "running" : "completed",
        ...(output ? { resultSummary: output.slice(0, 2_000) } : {}),
      },
    ],
  };
}
