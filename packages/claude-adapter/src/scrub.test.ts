import { describe, expect, it } from "vitest";
import { scrubMessages } from "./scrub.ts";

const folder = "/tmp/aphelion-claude-GD2YFq";
const home = "/home/owner";

const chunk = (partial: string, index = 0, message = "msg_1") =>
  JSON.stringify({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index,
      delta: { type: "input_json_delta", partial_json: partial },
    },
    api_message_id: message,
  });

const partials = (lines: readonly string[]) =>
  lines.map(
    (line) =>
      (
        JSON.parse(line) as {
          event: { delta: { partial_json: string } };
        }
      ).event.delta.partial_json,
  );

describe("scrubMessages", () => {
  it("scrubs a folder path that the model streamed in pieces", () => {
    const lines = [
      chunk(""),
      chunk('{"file_path": "/tmp'),
      chunk("/aphelion-claude"),
      chunk("-GD2YFq/"),
      chunk('hello.txt"}'),
    ];
    const out = scrubMessages(lines, { folder, home });
    expect(out).toHaveLength(lines.length);
    expect(out.join("\n")).not.toMatch(/aphelion-claude|GD2YFq/);
    const [first, ...rest] = partials(out);
    expect(JSON.parse(first ?? "")).toEqual({ file_path: "/work/hello.txt" });
    expect(rest).toEqual(["", "", "", ""]);
  });

  it("keeps blocks apart", () => {
    const lines = [
      chunk('{"a":"', 0),
      chunk(`${home}/x"}`, 0),
      chunk('{"b":1}', 1),
    ];
    const out = partials(scrubMessages(lines, { folder, home }));
    expect(out).toEqual(['{"a":"/home/bot/x"}', "", '{"b":1}']);
  });

  it("scrubs paths in other messages and fixes the socket path", () => {
    const init = JSON.stringify({
      type: "system",
      subtype: "init",
      cwd: folder,
      messaging_socket_path: "/tmp/cc-socks/11779.sock",
    });
    const [out] = scrubMessages([init], { folder, home });
    expect(JSON.parse(out ?? "")).toEqual({
      type: "system",
      subtype: "init",
      cwd: "/work",
      messaging_socket_path: "/tmp/cc-socks/0.sock",
    });
  });
});
