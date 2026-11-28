import { z } from "zod";

export interface ScrubPaths {
  /** The temporary folder that the recorded turn ran in. */
  readonly folder: string;
  /** The home folder of the user who recorded it. */
  readonly home: string;
}

const inputChunk = z.looseObject({
  event: z.looseObject({
    type: z.literal("content_block_delta"),
    index: z.number(),
    delta: z.looseObject({
      type: z.literal("input_json_delta"),
      partial_json: z.string(),
    }),
  }),
  api_message_id: z.string().optional(),
});

const socketPath = "/tmp/cc-socks/0.sock";

/**
 * Cleans the SDK messages that the recorder wrote, one JSON line each.
 *
 * The model streams tool input in `input_json_delta` chunks, and a path can
 * break across chunks. So for each content block the chunks are joined,
 * cleaned, and written back: the whole text goes into the block's first chunk
 * and the rest become empty. The line count stays the same.
 */
export function scrubMessages(
  lines: readonly string[],
  { folder, home }: ScrubPaths,
): string[] {
  const clean = (text: string) =>
    text.replaceAll(folder, "/work").replaceAll(home, "/home/bot");

  const blocks = new Map<string, number[]>();
  const parsed = lines.map((line, at) => {
    const chunk = inputChunk.safeParse(JSON.parse(line));
    if (chunk.success) {
      const key = `${chunk.data.api_message_id ?? ""}:${String(chunk.data.event.index)}`;
      blocks.set(key, [...(blocks.get(key) ?? []), at]);
    }
    return chunk.success ? chunk.data : undefined;
  });

  const joined = new Map<number, string>();
  for (const at of blocks.values()) {
    const text = at
      .map((i) => parsed[i]?.event.delta.partial_json ?? "")
      .join("");
    at.forEach((i, n) => joined.set(i, n === 0 ? clean(text) : ""));
  }

  return lines.map((line, at) => {
    const message = JSON.parse(line) as {
      type?: unknown;
      subtype?: unknown;
      messaging_socket_path?: unknown;
    };
    const chunk = parsed[at];
    if (chunk) {
      chunk.event.delta.partial_json = joined.get(at) ?? "";
      return clean(JSON.stringify({ ...message, ...chunk }));
    }
    if (
      message.type === "system" &&
      message.subtype === "init" &&
      "messaging_socket_path" in message
    ) {
      message.messaging_socket_path = socketPath;
    }
    return clean(JSON.stringify(message));
  });
}
