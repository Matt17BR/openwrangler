import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { PythonBridge } from "../extension/pythonBridge";
import {
  BoundedPythonStdoutLineFramer,
  PYTHON_STDOUT_MAX_FRAME_BYTES,
  PythonStdoutLineFramingError
} from "../extension/pythonStdoutLineFramer";

function createHarness(): {
  readonly framer: BoundedPythonStdoutLineFramer;
  readonly lines: string[];
  readonly failures: PythonStdoutLineFramingError[];
} {
  const lines: string[] = [];
  const failures: PythonStdoutLineFramingError[] = [];
  return {
    framer: new BoundedPythonStdoutLineFramer({
      onLine: (line) => lines.push(line),
      onFailure: (error) => failures.push(error)
    }),
    lines,
    failures
  };
}

class FramingChildProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();

  constructor(readonly stdin = new PassThrough()) {
    super();
  }
}

function createBridgeFramingHarness(firstStdin = new PassThrough()) {
  const bridge = Object.create(PythonBridge.prototype) as PythonBridge;
  const first = new FramingChildProcess(firstStdin);
  const second = new FramingChildProcess();
  const spawnProcess = vi
    .fn<() => ChildProcessWithoutNullStreams>()
    .mockReturnValueOnce(first as unknown as ChildProcessWithoutNullStreams)
    .mockReturnValueOnce(second as unknown as ChildProcessWithoutNullStreams);
  const output = { append: vi.fn(), appendLine: vi.fn() };
  const handleLine = vi.fn();
  const runtime = {
    process: undefined as ChildProcessWithoutNullStreams | undefined,
    processSelection: undefined as unknown,
    processStart: undefined,
    processStartSelection: undefined,
    processStop: undefined,
    runtimeExitError: undefined,
    runtimeEpoch: 0,
    stderrBuffer: ""
  };
  const selection = { key: "test-scope" };
  const environment = { executable: "/env/python", version: "3.12.4", source: "configuration" };
  let rejectPending: ((error: Error) => void) | undefined;
  const pending = new Promise<never>((_resolve, reject) => {
    rejectPending = reject;
  });
  const restartRuntime = vi.fn((_runtime: unknown, reason: string) => {
    runtime.process = undefined;
    runtime.processSelection = undefined;
    runtime.runtimeEpoch += 1;
    rejectPending?.(new Error(reason));
  });
  const internals = bridge as unknown as {
    startProcessRetained(
      owner: typeof runtime,
      epoch: number,
      processSelection: { selection: typeof selection; environment: typeof environment }
    ): Promise<ChildProcessWithoutNullStreams>;
  };
  Object.assign(bridge as object, {
    context: { extensionPath: "/extension" },
    disposed: false,
    generation: 0,
    output,
    spawnProcess,
    runtimeTransport: { handleLine },
    assertDependencyEnvironmentAvailable: vi.fn(),
    isCurrentEnvironmentSelection: vi.fn(() => true),
    restartRuntime,
    handleProcessFailure: vi.fn()
  });

  return {
    first,
    second,
    output,
    handleLine,
    pending,
    restartRuntime,
    runtime,
    spawnProcess,
    start: (epoch: number) => internals.startProcessRetained(runtime, epoch, { selection, environment }),
    cleanup: () => {
      runtime.process = undefined;
      for (const process of [first, second]) {
        process.stdout.end();
        process.stderr.end();
        process.stdin.end();
      }
    }
  };
}

describe("BoundedPythonStdoutLineFramer", () => {
  it("preserves split multibyte UTF-8 and readline-compatible line boundaries", () => {
    const harness = createHarness();
    const encoded = Buffer.from("alpha 🙂 omega\x1e\x1ethird\x1efourth\x1e", "utf8");
    const scalar = encoded.indexOf(Buffer.from("🙂", "utf8"));

    harness.framer.accept(encoded.subarray(0, scalar + 1));
    harness.framer.accept(encoded.subarray(scalar + 1, scalar + 3));
    harness.framer.accept(encoded.subarray(scalar + 3));
    harness.framer.end();

    expect(harness.lines).toEqual(["alpha 🙂 omega", "", "third", "fourth"]);
    expect(harness.failures).toEqual([]);
  });

  it("accepts a frame delivered as many tiny chunks without retaining chunk metadata", () => {
    const harness = createHarness();
    const expected = `${"a".repeat(64 * 1_024)}🙂many-small-chunks`;
    const encoded = Buffer.from(`${expected}\x1e`, "utf8");
    for (let offset = 0; offset < encoded.length; offset += 1) {
      harness.framer.accept(encoded.subarray(offset, offset + 1));
    }
    harness.framer.end();

    expect(harness.lines).toEqual([expected]);
    expect(harness.failures).toEqual([]);
  });

  it("accepts an exact-cap frame with its RS included", () => {
    const harness = createHarness();
    const payload = Buffer.alloc(PYTHON_STDOUT_MAX_FRAME_BYTES - 1, 0x61);

    harness.framer.accept(payload);
    harness.framer.accept(Buffer.from("\x1e"));
    harness.framer.end();

    expect(harness.lines).toHaveLength(1);
    expect(Buffer.byteLength(harness.lines[0]!, "utf8") + 1).toBe(PYTHON_STDOUT_MAX_FRAME_BYTES);
    expect(harness.failures).toEqual([]);
  });

  it("rejects an over-cap no-separator frame before decoding and redacts its bytes", () => {
    const onLine = vi.fn();
    const onFailure = vi.fn();
    const framer = new BoundedPythonStdoutLineFramer({ onLine, onFailure });
    const secret = "credential=do-not-log";

    framer.accept(Buffer.alloc(PYTHON_STDOUT_MAX_FRAME_BYTES - 1, 0x61));
    framer.accept(Buffer.from(secret));
    framer.accept(Buffer.from("ignored\x1e"));
    framer.end();
    framer.streamError();

    expect(onLine).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledOnce();
    const failure = onFailure.mock.calls[0]![0] as PythonStdoutLineFramingError;
    expect(failure).toMatchObject({ code: "frame_too_large" });
    expect(failure.message).toContain(`${PYTHON_STDOUT_MAX_FRAME_BYTES} bytes including RS`);
    expect(failure.message).not.toContain(secret);
    expect(Buffer.byteLength(failure.message, "utf8")).toBeLessThan(256);
  });

  it("makes invalid UTF-8 and unsupported chunks terminal exactly once", () => {
    const invalid = createHarness();
    invalid.framer.accept(Buffer.from([0x66, 0x80, 0x1e]));
    invalid.framer.accept(Buffer.from("valid\x1e"));
    invalid.framer.end();
    expect(invalid.lines).toEqual([]);
    expect(invalid.failures).toMatchObject([{ code: "invalid_utf8" }]);

    const unsupported = createHarness();
    unsupported.framer.accept("payload\x1e");
    unsupported.framer.accept(Buffer.from("valid\x1e"));
    unsupported.framer.streamError();
    expect(unsupported.lines).toEqual([]);
    expect(unsupported.failures).toMatchObject([{ code: "unsupported_chunk" }]);
  });

  it("distinguishes a clean EOF from one partial frame", () => {
    const clean = createHarness();
    clean.framer.accept(Buffer.from("complete\x1e"));
    clean.framer.end();
    clean.framer.accept(Buffer.from("ignored\x1e"));
    expect(clean.lines).toEqual(["complete"]);
    expect(clean.failures).toEqual([]);

    const partial = createHarness();
    partial.framer.accept(Buffer.from("secret-partial"));
    partial.framer.end();
    partial.framer.end();
    expect(partial.lines).toEqual([]);
    expect(partial.failures).toMatchObject([{ code: "partial_frame" }]);
    expect(partial.failures[0]!.message).not.toContain("secret-partial");
  });

  it("lets the owner reject pending work once and recover with a fresh framer", async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    const pending = new Promise<never>((_resolve, reject) => {
      rejectPending = reject;
    });
    const restart = vi.fn((error: PythonStdoutLineFramingError) => rejectPending?.(error));
    const failed = new BoundedPythonStdoutLineFramer({ onLine: vi.fn(), onFailure: restart });

    failed.streamError();
    failed.streamError();
    await expect(pending).rejects.toMatchObject({ code: "stream_error" });
    expect(restart).toHaveBeenCalledOnce();

    const replacement = createHarness();
    replacement.framer.accept(new Uint8Array(Buffer.from('{"below":"cap"}\x1e')));
    replacement.framer.end();
    expect(replacement.lines).toEqual(['{"below":"cap"}']);
    expect(replacement.failures).toEqual([]);
  });

  it("routes a terminal frame failure through the bridge restart boundary before a replacement starts", async () => {
    const harness = createBridgeFramingHarness();
    const pendingRejection = expect(harness.pending).rejects.toThrow("including RS");

    await harness.start(0);
    harness.first.stdout.write(Buffer.alloc(PYTHON_STDOUT_MAX_FRAME_BYTES, 0x61));
    await pendingRejection;

    expect(harness.restartRuntime).toHaveBeenCalledOnce();
    expect(harness.handleLine).not.toHaveBeenCalled();
    await harness.start(1);
    harness.second.stdout.write(Buffer.from('{"kind":"below-cap"}\x1e'));
    expect(harness.handleLine).toHaveBeenCalledWith(harness.runtime, harness.second, '{"kind":"below-cap"}');
    expect(harness.spawnProcess).toHaveBeenCalledTimes(2);
    harness.cleanup();
  });

  it("restarts a still-current process whose stdout ends after a complete frame", async () => {
    const harness = createBridgeFramingHarness();
    const pendingRejection = expect(harness.pending).rejects.toThrow("stdout ended unexpectedly");

    await harness.start(0);
    harness.first.stdout.write(Buffer.from('{"kind":"complete"}\x1e'));
    harness.first.stdout.end();
    await pendingRejection;

    expect(harness.handleLine).toHaveBeenCalledWith(harness.runtime, harness.first, '{"kind":"complete"}');
    expect(harness.restartRuntime).toHaveBeenCalledOnce();
    expect(harness.runtime.process).toBeUndefined();
    harness.cleanup();
  });

  it("keeps retired stderr history without changing the replacement diagnostic buffer", async () => {
    const harness = createBridgeFramingHarness();
    const pendingRejection = expect(harness.pending).rejects.toThrow("controlled replacement");
    try {
      await harness.start(0);
      harness.restartRuntime(harness.runtime, "controlled replacement");
      await pendingRejection;
      harness.first.emit("exit", 0, null);
      await harness.start(1);

      harness.first.stderr.write(Buffer.from("retired child diagnostic\n"));
      harness.second.stderr.write(Buffer.from("current child diagnostic\n"));

      expect(harness.runtime.stderrBuffer).toBe("current child diagnostic\n");
      expect(harness.output.append.mock.calls).toEqual([
        ["retired child diagnostic\n"],
        ["current child diagnostic\n"]
      ]);
      await expect(harness.start(1)).resolves.toBe(harness.second);
      expect(harness.spawnProcess).toHaveBeenCalledTimes(2);
    } finally {
      harness.cleanup();
    }
  });

  it("handles a stdin stream error while allowing the current stdout response to arrive", async () => {
    const harness = createBridgeFramingHarness();
    const error = new Error("synthetic closed stdin");
    const emitted = vi.spyOn(harness.first.stdin, "emit");
    try {
      await harness.start(0);
      harness.first.stdin.destroy(error);
      await new Promise<void>((resolve) => setImmediate(resolve));

      const errorIndex = emitted.mock.calls.findIndex(([event]) => event === "error");
      expect(emitted.mock.calls[errorIndex]).toEqual(["error", error]);
      expect(emitted.mock.results[errorIndex]).toEqual({ type: "return", value: true });
      expect(harness.restartRuntime).not.toHaveBeenCalled();
      expect(harness.runtime.process).toBe(harness.first);
      harness.first.stdout.write(Buffer.from('{"kind":"authoritative-response"}\x1e'));
      expect(harness.handleLine).toHaveBeenCalledWith(
        harness.runtime,
        harness.first,
        '{"kind":"authoritative-response"}'
      );
    } finally {
      harness.cleanup();
    }
  });

  it("keeps a queued stdin error handled after its process exits and a replacement starts", async () => {
    let finishDestroy: (() => void) | undefined;
    const stdin = new PassThrough({
      destroy(error, callback) {
        finishDestroy = () => callback(error);
      }
    });
    const harness = createBridgeFramingHarness(stdin);
    const error = new Error("synthetic retired stdin");
    const emitted = vi.spyOn(stdin, "emit");
    const pendingRejection = expect(harness.pending).rejects.toThrow("controlled replacement");
    try {
      await harness.start(0);
      stdin.destroy(error);
      expect(finishDestroy).toBeTypeOf("function");
      harness.restartRuntime(harness.runtime, "controlled replacement");
      harness.first.emit("exit", 0, null);
      await pendingRejection;
      await harness.start(1);
      finishDestroy!();
      await new Promise<void>((resolve) => setImmediate(resolve));

      const errorIndex = emitted.mock.calls.findIndex(([event]) => event === "error");
      expect(emitted.mock.calls[errorIndex]).toEqual(["error", error]);
      expect(emitted.mock.results[errorIndex]).toEqual({ type: "return", value: true });
      expect(harness.restartRuntime).toHaveBeenCalledOnce();
      harness.second.stdout.write(Buffer.from('{"kind":"replacement-response"}\x1e'));
      expect(harness.handleLine).toHaveBeenCalledWith(
        harness.runtime,
        harness.second,
        '{"kind":"replacement-response"}'
      );
      await expect(harness.start(1)).resolves.toBe(harness.second);
      expect(harness.spawnProcess).toHaveBeenCalledTimes(2);
    } finally {
      harness.cleanup();
    }
  });

  it("suppresses all callbacks after disposal", () => {
    const harness = createHarness();
    harness.framer.accept(Buffer.from("partial"));
    harness.framer.dispose();
    harness.framer.accept(Buffer.from("\x1enext\x1e"));
    harness.framer.end();
    harness.framer.streamError();

    expect(harness.lines).toEqual([]);
    expect(harness.failures).toEqual([]);
  });
});
