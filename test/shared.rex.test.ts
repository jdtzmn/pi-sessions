import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecResult } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeRexWorker,
  closeRexWorkers,
  createRexWorker,
  isRexWorkerFocused,
  listRexWorkers,
  type RexExecutor,
  type RexSession,
  resolveRexSession,
} from "../extensions/shared/rex.ts";
import { createRexWorkerRuntime } from "../extensions/subagents/worker-runtime.ts";

const OWNER = "owner-session";
const OWNER_BLOCK = "block:owner";
const WINDOW = "window:1";

const result = (code: number, stdout = "", stderr = ""): ExecResult => ({
  stdout,
  stderr,
  code,
  killed: false,
  truncated: false,
});

/** A small in-memory Rex server: blocks live in one window until closed. */
class FakeRex implements RexExecutor {
  readonly calls: string[][] = [];
  readonly blocks = new Map<string, string>([[OWNER_BLOCK, WINDOW]]);
  focused = OWNER_BLOCK;
  private nextBlock = 1;

  async exec(command: string, args: string[]): Promise<ExecResult> {
    expect(command).toBe("rex");
    this.calls.push(args);
    const [verb, sub, target] = args;
    if (verb === "split") {
      const anchor = args[args.indexOf("-b") + 1] as string;
      const window = this.blocks.get(anchor);
      if (!window) return result(3, "", `block target ${anchor} not found`);
      const id = `block:w${this.nextBlock++}`;
      this.blocks.set(id, window);
      return result(0, JSON.stringify({ anchor_id: anchor, block_ids: [id], split_ids: [] }));
    }
    if (verb === "block" && sub === "ls") {
      const blocks = [...this.blocks].map(([block_id, window_id]) => ({ block_id, window_id }));
      return result(0, JSON.stringify({ blocks }));
    }
    if (verb === "block" && (sub === "inspect" || sub === "close")) {
      if (!this.blocks.has(target as string)) {
        return result(3, "", `block target ${target} not found`);
      }
      if (sub === "close") this.blocks.delete(target as string);
      return result(0, "{}");
    }
    if (verb === "window" && sub === "inspect") {
      return result(0, JSON.stringify({ focused_block_id: this.focused }));
    }
    throw new Error(`unexpected rex ${args.join(" ")}`);
  }

  splits(): string[][] {
    return this.calls
      .filter(([verb]) => verb === "split")
      .map((args) => [
        args[args.indexOf("-b") + 1] as string,
        args[args.indexOf("--split") + 1] as string,
      ]);
  }
}

const worker = (piSessionId: string) => ({
  ownerSessionId: OWNER,
  name: `Worker ${piSessionId}`,
  cwd: "/repo",
  command: `pi --session ${piSessionId}`,
  piSessionId,
});

describe("Rex substrate", () => {
  let rex: FakeRex;
  let session: RexSession;
  let registryDir: string;

  beforeEach(async () => {
    rex = new FakeRex();
    registryDir = await mkdtemp(join(tmpdir(), "pi-sessions-rex-test-"));
    session = { executor: rex, blockId: OWNER_BLOCK, registryDir };
  });

  afterEach(async () => {
    await rm(registryDir, { recursive: true, force: true });
  });

  it("resolves only inside a live Rex block", async () => {
    expect(await resolveRexSession(rex, {}, registryDir)).toBeUndefined();
    expect(await resolveRexSession(rex, { REX_BLOCK: "block:gone" }, registryDir)).toBeUndefined();
    expect(await resolveRexSession(rex, { REX_BLOCK: OWNER_BLOCK }, registryDir)).toEqual(session);
  });

  it("stacks workers in a column to the right of the owner", async () => {
    await createRexWorker(session, worker("child-1"));
    await createRexWorker(session, worker("child-2"));
    await createRexWorker(session, worker("child-3"));

    expect(rex.splits()).toEqual([
      [OWNER_BLOCK, "right"],
      ["block:w1", "below"],
      ["block:w2", "below"],
    ]);
    const split = rex.calls.find(([verb]) => verb === "split") as string[];
    expect(split).toEqual(expect.arrayContaining(["--focus=false", "--label", "Worker child-1"]));
    expect(split.slice(split.indexOf("--"))).toEqual(["--", "sh", "-c", "pi --session child-1"]);
    expect(await listRexWorkers(session, OWNER)).toEqual([
      { piSessionId: "child-1", blockId: "block:w1", windowId: WINDOW },
      { piSessionId: "child-2", blockId: "block:w2", windowId: WINDOW },
      { piSessionId: "child-3", blockId: "block:w3", windowId: WINDOW },
    ]);
  });

  it("creates one block per child even when creations race", async () => {
    await Promise.all([
      createRexWorker(session, worker("child-1")),
      createRexWorker(session, worker("child-1")),
    ]);
    expect(rex.splits()).toHaveLength(1);
  });

  it("forgets blocks the user closed and anchors new workers on live ones", async () => {
    await createRexWorker(session, worker("child-1"));
    await createRexWorker(session, worker("child-2"));
    rex.blocks.delete("block:w2");

    expect((await listRexWorkers(session, OWNER)).map((w) => w.piSessionId)).toEqual(["child-1"]);
    await createRexWorker(session, worker("child-3"));
    expect(rex.splits().at(-1)).toEqual(["block:w1", "below"]);
  });

  it("closes one worker or all of them and clears the registry", async () => {
    await createRexWorker(session, worker("child-1"));
    await createRexWorker(session, worker("child-2"));

    expect(await closeRexWorker(session, OWNER, "child-1")).toBe(true);
    expect(rex.blocks.has("block:w1")).toBe(false);
    expect(JSON.parse(await readFile(join(registryDir, `${OWNER}.json`), "utf8"))).toEqual([
      { piSessionId: "child-2", blockId: "block:w2" },
    ]);

    expect(await closeRexWorkers(session, OWNER)).toBe(true);
    expect([...rex.blocks.keys()]).toEqual([OWNER_BLOCK]);
    await expect(readFile(join(registryDir, `${OWNER}.json`))).rejects.toThrow("ENOENT");
  });

  it("is watched only while the worker's block is focused", async () => {
    await createRexWorker(session, worker("child-1"));
    expect(await isRexWorkerFocused(session, OWNER, "child-1")).toBe(false);
    rex.focused = "block:w1";
    expect(await isRexWorkerFocused(session, OWNER, "child-1")).toBe(true);
    expect(await isRexWorkerFocused(session, OWNER, "child-2")).toBe(false);
  });

  it("surfaces split failures", async () => {
    session = { ...session, blockId: "block:gone" };
    await expect(createRexWorker(session, worker("child-1"))).rejects.toThrow(
      "rex failed to split block: block target block:gone not found",
    );
  });

  it("observes a worker by focusing its block", async () => {
    const runtime = createRexWorkerRuntime(session);
    await runtime.create(OWNER, worker("child-1"));
    expect(await runtime.list(OWNER)).toEqual([
      { piSessionId: "child-1", observeCommand: "rex focus 'block:w1'" },
    ]);
  });
});
