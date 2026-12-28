import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { OVERSIZED_EDITOR_DIAGNOSTIC } from "./editor-acceptance-harness-writers.mjs";

export const WINDOWS_TREE_KILL_TIMEOUT_MS = 5_000;
const EDITOR_PROCESS_TREE_UNVERIFIED_CODE = "EDITOR_PROCESS_TREE_UNVERIFIED";
const EDITOR_DEBUG_PORT_RELEASE_GRACE_MS = 100;

export function editorProcessTreeMayBeLive(error, seen = new Set()) {
  if (seen.size >= 256) return true;
  if ((typeof error !== "object" && typeof error !== "function") || error === null) return false;
  if (seen.has(error)) return false;
  seen.add(error);
  try {
    if (error.code === EDITOR_PROCESS_TREE_UNVERIFIED_CODE || error.details?.treeVerifiedStopped === false) {
      return true;
    }
    if (error instanceof AggregateError) {
      for (const nested of error.errors.slice(0, 256)) {
        if (editorProcessTreeMayBeLive(nested, seen)) return true;
      }
      if (error.errors.length > 256) return true;
    }
    if ("cause" in error && editorProcessTreeMayBeLive(error.cause, seen)) return true;
  } catch {
    return true;
  }
  return false;
}

export async function terminateEditorChild(child, exit, isRunning, ownsProcessGroup, gracefulExitMs, options) {
  try {
    return await terminateEditorChildWithOptions(child, exit, isRunning, ownsProcessGroup, gracefulExitMs, options);
  } catch (error) {
    if (editorProcessTreeMayBeLive(error)) throw error;
    const failure = new AggregateError([error], "The spawned editor process tree could not be verified as stopped.");
    failure.code = EDITOR_PROCESS_TREE_UNVERIFIED_CODE;
    throw failure;
  }
}

async function terminateEditorChildWithOptions(
  child,
  exit,
  isRunning,
  ownsProcessGroup,
  gracefulExitMs,
  {
    platform = process.platform,
    windowsTreeKill,
    windowsTreeKillTimeoutMs = WINDOWS_TREE_KILL_TIMEOUT_MS,
    terminationGraceMs = 10_000,
    killGraceMs = 10_000
  } = {}
) {
  const exitedWithinGrace = await waitForEditorTreeExit(child, exit, isRunning, ownsProcessGroup, gracefulExitMs);
  if (exitedWithinGrace) return;

  let gracefulError;
  try {
    await signalEditorTree(
      child,
      isRunning,
      ownsProcessGroup,
      "SIGTERM",
      platform,
      windowsTreeKill,
      windowsTreeKillTimeoutMs
    );
  } catch (error) {
    gracefulError = error;
  }
  if (!gracefulError && (await waitForEditorTreeExit(child, exit, isRunning, ownsProcessGroup, terminationGraceMs))) {
    return;
  }

  let forcedError;
  try {
    await signalEditorTree(
      child,
      isRunning,
      ownsProcessGroup,
      "SIGKILL",
      platform,
      windowsTreeKill,
      windowsTreeKillTimeoutMs
    );
  } catch (error) {
    forcedError = error;
  }
  if (!forcedError && (await waitForEditorTreeExit(child, exit, isRunning, ownsProcessGroup, killGraceMs))) {
    return;
  }

  const errors = [gracefulError, forcedError].filter(Boolean);
  if (!forcedError) {
    errors.push(new Error(`The spawned editor process tree ${child.pid ?? "(unknown pid)"} remained after SIGKILL.`));
  }
  const details = errors
    .map((error, index) => `${index === 0 && gracefulError ? "graceful" : "forced"}: ${boundedErrorMessage(error)}`)
    .join("; ");
  const failure = new AggregateError(
    errors,
    `The spawned editor process tree could not be verified as stopped (${details}).`
  );
  failure.code = EDITOR_PROCESS_TREE_UNVERIFIED_CODE;
  throw failure;
}

export function unverifiedEditorProcessTreeError(message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = EDITOR_PROCESS_TREE_UNVERIFIED_CODE;
  error.details = { treeVerifiedStopped: false };
  return error;
}

function defaultWindowsTreeKill(pid, force) {
  return new Promise((resolveKill, rejectKill) => {
    const args = ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])];
    execFile("taskkill", args, { windowsHide: true }, (error) => {
      // Exit code 128 indicates the process tree already exited.
      if (!error || error.code === 128) {
        resolveKill();
        return;
      }
      rejectKill(error);
    });
  });
}

async function waitForEditorTreeExit(child, exit, isRunning, ownsProcessGroup, timeoutMs) {
  if (!ownsProcessGroup || child.pid === undefined) return waitForChildExit(exit, timeoutMs);
  const deadline = performance.now() + timeoutMs;
  do {
    if (!editorProcessGroupRunning(child.pid) && !isRunning()) return true;
    await delay(50);
  } while (performance.now() < deadline);
  return !editorProcessGroupRunning(child.pid) && !isRunning();
}

export async function signalEditorTree(
  child,
  isRunning,
  ownsProcessGroup,
  signal,
  platform = process.platform,
  windowsTreeKill,
  windowsTreeKillTimeoutMs = WINDOWS_TREE_KILL_TIMEOUT_MS
) {
  if (platform === "win32" && child.pid !== undefined) {
    const killTree = typeof windowsTreeKill === "function" ? windowsTreeKill : defaultWindowsTreeKill;
    await promiseWithDeadline(
      Promise.resolve().then(() => killTree(child.pid, signal === "SIGKILL")),
      windowsTreeKillTimeoutMs,
      `Windows editor process-tree cleanup exceeded ${windowsTreeKillTimeoutMs} ms.`
    );
    return;
  }
  signalPosixEditorTree(child, isRunning, ownsProcessGroup, signal);
}

export function signalPosixEditorTree(child, isRunning, ownsProcessGroup, signal, signalProcess = process.kill) {
  let groupPermissionError;
  if (ownsProcessGroup && child.pid !== undefined) {
    try {
      signalProcess(-child.pid, signal);
      return;
    } catch (error) {
      if (error && typeof error === "object" && error.code === "EPERM") groupPermissionError = error;
      else if (!(error && typeof error === "object" && error.code === "ESRCH")) throw error;
    }
  }
  if (isRunning()) {
    const signaled = child.kill(signal);
    if (signaled || !groupPermissionError) return;
  }
  if (groupPermissionError) throw groupPermissionError;
}

function boundedErrorMessage(error) {
  let message;
  try {
    message = error instanceof Error ? error.message : String(error);
  } catch {
    message = "unreadable cleanup error";
  }
  return message.length <= 2_048 ? message : OVERSIZED_EDITOR_DIAGNOSTIC;
}

export async function promiseWithDeadline(promise, timeoutMs, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rejectTimeout) => {
        timer = setTimeout(() => {
          const error = new Error(message);
          error.code = "EDITOR_ACCEPTANCE_DEADLINE";
          rejectTimeout(error);
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function editorProcessGroupRunning(pid, signalProcess = process.kill) {
  try {
    signalProcess(-pid, 0);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ESRCH") return false;
    // Darwin reports EPERM when any member of a process group cannot be
    // signalled. The group still exists, so keep treating it as live and let
    // termination fall back to the owned group leader before re-probing.
    if (error && typeof error === "object" && error.code === "EPERM") return true;
    throw error;
  }
}

export async function waitForChildExit(exit, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      exit.then(() => true),
      new Promise((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(false), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function reserveEditorDebugPort(
  timeoutMs,
  { createServerFactory = createServer, schedule = setTimeout, cancelSchedule = clearTimeout } = {}
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("An editor debugging-port reservation timeout must be a positive safe integer.");
  }
  const server = createServerFactory();
  const controller = new AbortController();
  server.unref?.();
  return await new Promise((resolvePort, rejectPort) => {
    let settled = false;
    let closeRequested = false;
    let pendingError;
    let reservationTimer;
    let hardDeadlineTimer;
    const finish = (error, port) => {
      if (settled) return;
      settled = true;
      cancelSchedule(reservationTimer);
      cancelSchedule(hardDeadlineTimer);
      if (error) rejectPort(error);
      else resolvePort(port);
    };
    const closeServer = (error) => {
      pendingError ??= error;
      controller.abort();
      if (closeRequested) return;
      if (!server.listening) {
        finish(pendingError);
        return;
      }
      closeRequested = true;
      try {
        server.close((closeError) => finish(pendingError ?? closeError));
      } catch (closeError) {
        finish(pendingError ?? closeError);
      }
    };
    const deadlineError = () => {
      const error = new Error(`Editor debugging-port reservation exceeded ${timeoutMs} ms.`);
      error.code = "EDITOR_ACCEPTANCE_DEADLINE";
      return error;
    };
    const releaseGraceMs = Math.min(EDITOR_DEBUG_PORT_RELEASE_GRACE_MS, Math.max(1, Math.floor(timeoutMs / 4)));
    reservationTimer = schedule(() => closeServer(deadlineError()), Math.max(1, timeoutMs - releaseGraceMs));
    hardDeadlineTimer = schedule(() => {
      controller.abort();
      try {
        if (!closeRequested && server.listening) {
          closeRequested = true;
          server.close();
        }
      } catch {
        // The server was never listening or is already closing; it is unref'ed above.
      }
      finish(deadlineError());
    }, timeoutMs);
    server.once("error", (error) => closeServer(pendingError ?? error));
    try {
      server.listen({ port: 0, host: "127.0.0.1", exclusive: true, signal: controller.signal }, () => {
        let port;
        try {
          const address = server.address();
          port = typeof address === "object" && address ? address.port : undefined;
        } catch (error) {
          closeServer(error);
          return;
        }
        try {
          closeRequested = true;
          server.close((error) => {
            const finalError = pendingError ?? error;
            if (finalError) finish(finalError);
            else if (!port) finish(new Error("Could not reserve an editor debugging port."));
            else finish(undefined, port);
          });
        } catch (error) {
          closeServer(error);
        }
      });
    } catch (error) {
      closeServer(error);
    }
  });
}
