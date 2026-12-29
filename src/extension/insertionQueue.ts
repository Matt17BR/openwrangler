import * as vscode from "vscode";

export type DocumentInsertionResult =
  { status: "applied" } | { status: "stale" } | { status: "indeterminate" } | { status: "rejected" };

const INSERTION_TIMEOUT_MS = 10_000;

export function enqueueDocumentInsertion<TDocument extends object>(
  queues: WeakMap<TDocument, Promise<DocumentInsertionResult>>,
  document: TDocument,
  perform: () => Promise<DocumentInsertionResult>
): Promise<DocumentInsertionResult> {
  const previous = queues.get(document);
  const operation = previous
    ? previous.then((result) => (result.status === "indeterminate" ? result : perform()))
    : Promise.resolve().then(() => perform());
  queues.set(document, operation);
  const clear = (): void => {
    if (queues.get(document) === operation) queues.delete(document);
  };
  void operation.then(clear, clear);
  return operation;
}

export function observeWorkspaceEditInsertion(options: {
  readonly edit: vscode.WorkspaceEdit;
  readonly isApplied: () => boolean;
  readonly isIndeterminate: () => boolean;
  readonly subscribe: (inspect: () => void) => readonly vscode.Disposable[];
  readonly timeoutMs?: number;
}): Promise<DocumentInsertionResult> {
  return new Promise((resolve) => {
    let settled = false;
    const observation: { timer?: ReturnType<typeof setTimeout> } = {};
    const subscriptions: vscode.Disposable[] = [];

    const finish = (result: DocumentInsertionResult): void => {
      if (settled) return;
      settled = true;
      if (observation.timer) clearTimeout(observation.timer);
      for (const subscription of subscriptions) subscription.dispose();
      resolve(result);
    };
    const inspect = (): void => {
      if (settled) return;
      try {
        if (options.isApplied()) {
          finish({ status: "applied" });
          return;
        }
      } catch {
        // A transient read cannot prove success; keep waiting until the bounded deadline.
      }
      if (options.isIndeterminate()) {
        finish({ status: "indeterminate" });
      }
    };

    subscriptions.push(...options.subscribe(inspect));
    observation.timer = setTimeout(() => {
      inspect();
      if (!settled) finish({ status: "indeterminate" });
    }, options.timeoutMs ?? INSERTION_TIMEOUT_MS);

    let application: Thenable<boolean>;
    try {
      application = vscode.workspace.applyEdit(options.edit);
    } catch {
      finish({ status: "rejected" });
      return;
    }
    void Promise.resolve(application).then(
      (accepted) => {
        if (!accepted) {
          finish({ status: "rejected" });
          return;
        }
        inspect();
      },
      () => finish({ status: "indeterminate" })
    );
  });
}
