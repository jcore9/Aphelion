import { readFileSync } from "node:fs";
import type { HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";
import { folderRule } from "@aphelion/plugin-sdk";
import { checkStream, runTurn } from "@aphelion/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import {
  claudeAdapter,
  type ClaudeQuery,
  type QueryFunction,
} from "./adapter.ts";

// One real turn, recorded with Claude Code 2.1.330 by scripts/record-claude-stream.ts.
const fixture = readFileSync(
  new URL("../fixtures/tool-turn.jsonl", import.meta.url),
  "utf8",
)
  .trimEnd()
  .split("\n")
  .map((line) => JSON.parse(line) as Recorded);

interface Recorded {
  readonly type?: string;
  readonly session_id?: string;
  readonly message?: { readonly content?: unknown };
}

interface Block {
  readonly type: string;
  readonly id?: string;
  readonly name?: string;
  readonly input?: Record<string, unknown>;
  readonly tool_use_id?: string;
}

const blocksOf = (message: Recorded): Block[] => {
  const content = message.message?.content;
  return Array.isArray(content) ? (content as Block[]) : [];
};

const requestId = "00000000-0000-4000-8000-000000000025";

/**
 * Plays the fixture back the way Claude Code acted when it was recorded.
 * Before a tool's result, it calls the `PreToolUse` hook, and for Write it
 * calls `canUseTool` too. The recording shows that Write's decision came from
 * `canUseTool` and Read's from the default mode, so Read never asks.
 */
function replay(): {
  query: QueryFunction;
  hookAnswers: unknown[];
  asked: string[];
  canUseToolAnswers: unknown[];
} {
  const hookAnswers: unknown[] = [];
  const asked: string[] = [];
  const canUseToolAnswers: unknown[] = [];

  const query: QueryFunction = ({ prompt, options }) => {
    const signal =
      options.abortController?.signal ?? new AbortController().signal;
    const calls = new Map<
      string,
      { name: string; input: Record<string, unknown> }
    >();

    const hook = (): HookCallback => {
      const found = (
        options.hooks as
          { PreToolUse?: { hooks: HookCallback[] }[] } | undefined
      )?.PreToolUse?.[0]?.hooks[0];
      if (!found) throw new Error("no PreToolUse hook");
      return found;
    };

    const beforeResult = async (id: string, options_: Options) => {
      // Claude Code takes real time to run a tool, so the adapter has seen the tool_use by now.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const call = calls.get(id);
      if (!call) throw new Error(`no tool_use for ${id}`);
      hookAnswers.push(
        await hook()(
          {
            hook_event_name: "PreToolUse",
            session_id: fixture[0]?.session_id ?? "",
            transcript_path: "/home/bot/.claude/projects/x.jsonl",
            cwd: "/work",
            tool_name: call.name,
            tool_input: call.input,
            tool_use_id: id,
          },
          id,
          { signal },
        ),
      );
      if (call.name === "Write") {
        if (!options_.canUseTool) throw new Error("no canUseTool");
        asked.push(call.name);
        canUseToolAnswers.push(
          await options_.canUseTool(call.name, call.input, {
            signal,
            toolUseID: id,
            requestId,
          }),
        );
      }
    };

    async function* messages() {
      const input = prompt[Symbol.asyncIterator]();
      if ((await input.next()).done) return;
      for (const message of fixture) {
        for (const block of blocksOf(message)) {
          if (message.type === "assistant" && block.type === "tool_use") {
            calls.set(block.id ?? "", {
              name: block.name ?? "",
              input: block.input ?? {},
            });
          }
          if (message.type === "user" && block.type === "tool_result") {
            await beforeResult(block.tool_use_id ?? "", options);
          }
        }
        yield message;
      }
    }

    const iterator = messages();
    const handle: ClaudeQuery = {
      [Symbol.asyncIterator]: () => iterator,
      interrupt: () => Promise.resolve(undefined),
    };
    return handle;
  };

  return { query, hookAnswers, asked, canUseToolAnswers };
}

// The recorded folder, /work, is not on disk here, and the recording has no links.
const rule = folderRule((path) => Promise.resolve(path));

const play = async () => {
  const replayed = replay();
  const run = await runTurn(
    claudeAdapter({ query: replayed.query, env: {}, rule }),
    { decider: rule },
  );
  return { run, ...replayed };
};

describe("the recorded tool turn", () => {
  it("makes the adapter emit the events that the owner's run printed", async () => {
    const { run } = await play();
    const events = run.events.map(({ event }) =>
      "request" in event ? { ...event, request: "<uuid>" } : event,
    );

    expect(events).toEqual([
      { type: "session", ref: "62e721e4-9da1-47a6-8bc9-46a030201ada" },
      {
        type: "tool.start",
        call: "toolu_01NFQEhr6mg3r5P1Uemjgx3u",
        tool: "Write",
        kind: "file.write",
      },
      {
        type: "permission.request",
        request: "<uuid>",
        call: "toolu_01NFQEhr6mg3r5P1Uemjgx3u",
        tool: "Write",
        kind: "file.write",
        pathCount: 1,
        hasCommand: false,
      },
      {
        type: "permission.decision",
        request: "<uuid>",
        decision: "allow",
        by: "rule",
        reason: "inside-folder",
      },
      {
        type: "tool.end",
        call: "toolu_01NFQEhr6mg3r5P1Uemjgx3u",
        outcome: "ok",
      },
      {
        type: "tool.start",
        call: "toolu_01V2Q6bnGww12cjp4xf27ozu",
        tool: "Read",
        kind: "file.read",
      },
      {
        type: "tool.end",
        call: "toolu_01V2Q6bnGww12cjp4xf27ozu",
        outcome: "ok",
      },
      ...[
        "I created `hello.txt",
        "` and",
        " read it back. It",
        " says",
        " **",
        "hello**.",
      ].map((text) => ({ type: "text.delta", text })),
      {
        type: "usage",
        inputTokens: 6,
        outputTokens: 189,
        cacheReadTokens: 11854,
        cacheWriteTokens: 6082,
        costUsd: 0.05495919999999999,
      },
      { type: "turn.end", reason: "completed" },
    ]);
    expect(run.logs).toContain("the session reported 3 skills");
  });

  it("allows both tools in the hook and the Write in canUseTool", async () => {
    const { hookAnswers, asked, canUseToolAnswers } = await play();

    expect(hookAnswers).toEqual([{}, {}]);
    expect(asked).toEqual(["Write"]);
    expect(canUseToolAnswers).toEqual([{ behavior: "allow" }]);
  });

  it("keeps every rule that checkStream knows", async () => {
    const { run } = await play();

    expect(run.problems).toEqual([]);
    expect(checkStream(run.events)).toEqual([]);
  });
});
