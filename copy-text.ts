#!/usr/bin/env bun

export const MAX_CLIPBOARD_CHARS = 10_000;
export const MAX_CLIPBOARD_FRAME_BYTES = 64 * 1024;
export const CLIPBOARD_INPUT_TIMEOUT_MS = 5000;
export const CLIPBOARD_COPY_TIMEOUT_MS = 3000;

export function decodeClipboardFrame(frame: Uint8Array): string | null {
  if (frame.byteLength === 0 || frame.byteLength > MAX_CLIPBOARD_FRAME_BYTES) return null;
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame));
    return typeof value === "string" && value.length > 0 && value.length <= MAX_CLIPBOARD_CHARS && !/\0/.test(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

export async function readClipboardFrame(stream: ReadableStream<Uint8Array>): Promise<string | null> {
  const reader = stream.getReader();
  const bytes: number[] = [];
  try {
    while (bytes.length <= MAX_CLIPBOARD_FRAME_BYTES) {
      const { done, value } = await reader.read();
      if (done) return bytes.length > 0 ? decodeClipboardFrame(Uint8Array.from(bytes)) : null;
      for (const byte of value) {
        if (byte === 0x0a) return decodeClipboardFrame(Uint8Array.from(bytes));
        bytes.push(byte);
        if (bytes.length > MAX_CLIPBOARD_FRAME_BYTES) return null;
      }
    }
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function runClipboardCopy(text: string, timeoutMs = CLIPBOARD_COPY_TIMEOUT_MS): Promise<number> {
  const proc = Bun.spawn(["wl-copy"], { stdin: new Blob([text]), stdout: "ignore", stderr: "ignore" });
  let timer: ReturnType<typeof setTimeout> | null = null;
  const outcome = await Promise.race([
    proc.exited,
    new Promise<"timeout">(resolve => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (outcome === "timeout") {
    try { proc.kill("SIGTERM"); } catch {}
    await Promise.race([proc.exited, new Promise(resolve => setTimeout(resolve, 250))]);
    if (proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill("SIGKILL"); } catch {}
      await Promise.race([proc.exited, new Promise(resolve => setTimeout(resolve, 250))]);
    }
    return 1;
  }
  return outcome;
}

if (import.meta.main) {
  if (!Bun.which("wl-copy")) process.exit(2);
  let inputTimer: ReturnType<typeof setTimeout> | null = null;
  const text = await Promise.race([
    readClipboardFrame(Bun.stdin.stream()),
    new Promise<"timeout">(resolve => {
      inputTimer = setTimeout(() => resolve("timeout"), CLIPBOARD_INPUT_TIMEOUT_MS);
    }),
  ]);
  if (inputTimer) clearTimeout(inputTimer);
  if (text === "timeout") process.exit(1);
  if (!text) process.exit(2);
  process.exit(await runClipboardCopy(text));
}
