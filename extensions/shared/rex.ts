import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecOptions, ExecResult } from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import { parseTypeBoxValue, safeParseTypeBoxValue } from "./typebox.ts";

const REX_COMMAND = "rex";
const REX_TIMEOUT_MS = 15_000;
/** `rex` exits with this code when a target block or window does not exist. */
const NOT_FOUND_EXIT_CODE = 3;

const BLOCK_LIST_SCHEMA = Type.Object({
  blocks: Type.Array(Type.Object({ block_id: Type.String(), window_id: Type.String() })),
});
const SPLIT_SCHEMA = Type.Object({ block_ids: Type.Array(Type.String(), { minItems: 1 }) });
const WINDOW_SCHEMA = Type.Object({
  focused_block_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});
const REGISTRY_SCHEMA = Type.Array(
  Type.Object({ piSessionId: Type.String(), blockId: Type.String() }),
);

export interface RexExecutor {
  exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
}

/** The Rex block this process runs in. */
export interface RexSession {
  executor: RexExecutor;
  blockId: string;
  /** Where each owner's worker blocks are recorded; Rex labels stay free for display. */
  registryDir: string;
}

export interface RexWorkerBlock {
  blockId: string;
  windowId: string;
  piSessionId: string;
}

export interface CreateRexWorkerOptions {
  ownerSessionId: string;
  name: string;
  cwd: string;
  command: string;
  piSessionId: string;
}

/** Resolves only when Rex still knows this process's block. */
export async function resolveRexSession(
  executor: RexExecutor,
  env: NodeJS.ProcessEnv = process.env,
  registryDir = join(tmpdir(), "pi-sessions-rex"),
): Promise<RexSession | undefined> {
  const blockId = env.REX_BLOCK;
  if (!blockId) {
    return undefined;
  }
  try {
    const result = await rex(executor, ["block", "inspect", blockId, "--json"]);
    return result.code === 0 ? { executor, blockId, registryDir } : undefined;
  } catch {
    return undefined;
  }
}

export async function listRexWorkers(
  session: RexSession,
  ownerSessionId: string,
): Promise<RexWorkerBlock[]> {
  const registry = await readRegistry(session, ownerSessionId);
  if (registry.length === 0) {
    return [];
  }
  const result = await rex(session.executor, ["block", "ls", "-A", "--json", "--short=false"]);
  if (result.code !== 0) {
    throw rexError("list blocks", result);
  }
  const live = new Map(
    parseJson(BLOCK_LIST_SCHEMA, result.stdout, "block ls").blocks.map((block) => [
      block.block_id,
      block.window_id,
    ]),
  );
  return registry.flatMap((entry) => {
    const windowId = live.get(entry.blockId);
    return windowId ? [{ ...entry, windowId }] : [];
  });
}

const pendingCreations = new Map<string, Promise<unknown>>();

// Creating a worker is check-then-act, and a wake can race a reconcile restoring the same child.
// Only the owner's process creates its workers, so serializing here keeps one block per child.
export async function createRexWorker(
  session: RexSession,
  options: CreateRexWorkerOptions,
): Promise<void> {
  const preceding = pendingCreations.get(options.ownerSessionId) ?? Promise.resolve();
  const creation = preceding.catch(() => {}).then(() => createWorker(session, options));
  pendingCreations.set(options.ownerSessionId, creation);
  try {
    await creation;
  } finally {
    if (pendingCreations.get(options.ownerSessionId) === creation) {
      pendingCreations.delete(options.ownerSessionId);
    }
  }
}

/**
 * Workers form a column beside the owner: the first splits the owner's block to the right, and
 * each later one splits the newest live worker downward.
 */
async function createWorker(session: RexSession, options: CreateRexWorkerOptions): Promise<void> {
  const workers = await listRexWorkers(session, options.ownerSessionId);
  if (workers.some((worker) => worker.piSessionId === options.piSessionId)) {
    return;
  }

  const newest = workers.at(-1);
  const result = await rex(session.executor, [
    "split",
    "-b",
    newest?.blockId ?? session.blockId,
    "--split",
    newest ? "below" : "right",
    "--focus=false",
    "--json",
    "--label",
    options.name,
    "-c",
    options.cwd,
    "--",
    "sh",
    "-c",
    options.command,
  ]);
  if (result.code !== 0) {
    throw rexError("split block", result);
  }
  const blockId = parseJson(SPLIT_SCHEMA, result.stdout, "split").block_ids[0] as string;
  try {
    // Re-read so entries pruned by a concurrent close are not resurrected.
    const registry = await readRegistry(session, options.ownerSessionId);
    await writeRegistry(session, options.ownerSessionId, [
      ...registry,
      { piSessionId: options.piSessionId, blockId },
    ]);
  } catch (error) {
    await closeBlock(session, blockId).catch(() => {});
    throw error;
  }
}

export async function closeRexWorker(
  session: RexSession,
  ownerSessionId: string,
  piSessionId: string,
): Promise<boolean> {
  for (const worker of await listRexWorkers(session, ownerSessionId)) {
    if (worker.piSessionId === piSessionId) {
      await closeBlock(session, worker.blockId);
    }
  }
  const remaining = await listRexWorkers(session, ownerSessionId);
  await writeRegistry(session, ownerSessionId, remaining);
  return !remaining.some((worker) => worker.piSessionId === piSessionId);
}

export async function closeRexWorkers(
  session: RexSession,
  ownerSessionId: string,
): Promise<boolean> {
  for (const worker of await listRexWorkers(session, ownerSessionId)) {
    await closeBlock(session, worker.blockId);
  }
  const remaining = await listRexWorkers(session, ownerSessionId);
  await writeRegistry(session, ownerSessionId, remaining);
  return remaining.length === 0;
}

/** Whether the worker's block is the focused block of its window. */
export async function isRexWorkerFocused(
  session: RexSession,
  ownerSessionId: string,
  piSessionId: string,
): Promise<boolean> {
  const worker = (await listRexWorkers(session, ownerSessionId)).find(
    (candidate) => candidate.piSessionId === piSessionId,
  );
  if (!worker) {
    return false;
  }
  const result = await rex(session.executor, ["window", "inspect", worker.windowId, "--json"]);
  if (result.code !== 0) {
    return false;
  }
  return (
    parseJson(WINDOW_SCHEMA, result.stdout, "window inspect").focused_block_id === worker.blockId
  );
}

// The block's command can exit between listing and closing it.
async function closeBlock(session: RexSession, blockId: string): Promise<void> {
  const result = await rex(session.executor, ["block", "close", blockId]);
  if (result.code !== 0 && result.code !== NOT_FOUND_EXIT_CODE) {
    throw rexError("close block", result);
  }
}

function registryPath(session: RexSession, ownerSessionId: string): string {
  return join(session.registryDir, `${ownerSessionId}.json`);
}

async function readRegistry(session: RexSession, ownerSessionId: string) {
  let text: string;
  try {
    text = await readFile(registryPath(session, ownerSessionId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  try {
    return safeParseTypeBoxValue(REGISTRY_SCHEMA, JSON.parse(text)) ?? [];
  } catch {
    return [];
  }
}

async function writeRegistry(
  session: RexSession,
  ownerSessionId: string,
  entries: readonly { piSessionId: string; blockId: string }[],
): Promise<void> {
  const path = registryPath(session, ownerSessionId);
  if (entries.length === 0) {
    await rm(path, { force: true });
    return;
  }
  await mkdir(session.registryDir, { recursive: true });
  const plain = entries.map(({ piSessionId, blockId }) => ({ piSessionId, blockId }));
  await writeFile(path, `${JSON.stringify(plain)}\n`);
}

function rex(executor: RexExecutor, args: string[]): Promise<ExecResult> {
  return executor.exec(REX_COMMAND, args, { timeout: REX_TIMEOUT_MS });
}

function parseJson<T extends TSchema>(schema: T, stdout: string, command: string) {
  return parseTypeBoxValue(schema, JSON.parse(stdout), `Invalid rex ${command} output`);
}

function rexError(action: string, result: ExecResult): Error {
  const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
  return new Error(`rex failed to ${action}: ${detail}`);
}
