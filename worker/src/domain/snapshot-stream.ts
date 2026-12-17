export const MAX_IMPORT_BYTES = 32 * 1024 * 1024;
const MAX_FRAME_LENGTH = 2 * 1024 * 1024;
const MAX_ROWS = 250_000;
const MAX_TABLES = 14;
const DECODE_BYTES = 64 * 1024;

export async function readSnapshotEnvelope(body: ReadableStream<Uint8Array>): Promise<unknown> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const tables: unknown[][] = [];
  let table: unknown[] | null = null;
  let header = "";
  let frame = "";
  let quoted = false;
  let escaped = false;
  let inRow = false;
  let bytes = 0;
  let rows = 0;

  function checkFrame(length: number): void {
    if (length > MAX_FRAME_LENGTH) throw new RangeError("Snapshot frame too large");
  }

  function consume(text: string): void {
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') quoted = false;
        continue;
      }
      if (c === '"') {
        quoted = true;
        continue;
      }
      if (c === "[") {
        if (table !== null) throw new SyntaxError("Nested snapshot array");
        if (tables.length >= MAX_TABLES) throw new SyntaxError("Too many snapshot tables");
        table = [];
        header += frame + text.slice(start, i) + `[${tables.length}]`;
        checkFrame(header.length);
        tables.push(table);
      } else if (table !== null && c === "{") {
        if (inRow) throw new SyntaxError("Nested snapshot row");
        inRow = true;
        continue;
      } else if (table !== null && c === "}") {
        if (!inRow) throw new SyntaxError("Unexpected object end");
        inRow = false;
        continue;
      } else if (table !== null && !inRow && (c === "," || c === "]")) {
        const row = frame + text.slice(start, i);
        checkFrame(row.length);
        if (c !== "]" || table.length || /[^\t\n\r ]/u.test(row)) {
          if (++rows > MAX_ROWS) throw new RangeError("Too many snapshot rows");
          const parsed = JSON.parse(row);
          if (parsed === null || typeof parsed !== "object" || !Number.isSafeInteger(parsed.id)) {
            throw new SyntaxError("Invalid snapshot row");
          }
          table.push(parsed);
        }
        if (c === "]") table = null;
      } else {
        continue;
      }
      frame = "";
      start = i + 1;
    }
    frame += text.slice(start);
    checkFrame(frame.length);
  }

  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_IMPORT_BYTES) throw new RangeError("Snapshot too large");
      for (let offset = 0; offset < value.length; offset += DECODE_BYTES) {
        consume(decoder.decode(value.subarray(offset, offset + DECODE_BYTES), { stream: true }));
      }
    }
  } catch (error) {
    await reader.cancel();
    throw error;
  } finally {
    reader.releaseLock();
  }
  consume(decoder.decode());
  if (table !== null) throw new SyntaxError("Incomplete snapshot");
  checkFrame(header.length + frame.length);
  const envelope = JSON.parse(header + frame);
  const snapshot = envelope?.snapshot;
  if (snapshot === null || typeof snapshot !== "object") throw new SyntaxError("Missing snapshot");
  for (const [key, value] of Object.entries(snapshot)) {
    if (Array.isArray(value)) snapshot[key] = tables[value[0]];
  }
  return envelope;
}
