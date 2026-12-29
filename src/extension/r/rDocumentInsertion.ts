import * as vscode from "vscode";
import { isSoleOpenTextDocument } from "../extensionHelpers";
import {
  enqueueDocumentInsertion,
  observeWorkspaceEditInsertion,
  type DocumentInsertionResult
} from "../insertionQueue";
import type { TextDocumentSessionOrigin } from "../sessionCoordinator";
import { formatGeneratedRDocumentCode } from "./rDocumentSource";

export type RDocumentInsertionResult = DocumentInsertionResult;

interface InsertionSnapshot {
  readonly version: number;
  readonly text: string;
  readonly insertionText: string;
  readonly expectedText: string;
  readonly position: vscode.Position;
}

const insertionQueues = new WeakMap<vscode.TextDocument, Promise<RDocumentInsertionResult>>();

export function insertGeneratedRDocumentCode(
  origin: TextDocumentSessionOrigin,
  code: string
): Promise<RDocumentInsertionResult> {
  if (!code.trim()) throw new Error("Generated R code must not be empty.");
  const document = origin.document;
  const snapshot = captureInsertionSnapshot(origin, code);
  return enqueueDocumentInsertion(insertionQueues, document, () => performInsertion(origin, snapshot));
}

function captureInsertionSnapshot(origin: TextDocumentSessionOrigin, code: string): InsertionSnapshot {
  const document = origin.document;
  const text = document.getText();
  const eol = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
  const documentCode = formatGeneratedRDocumentCode(document.uri.fsPath, code);
  const normalizedCode = documentCode.replace(/\r\n|\r|\n/gu, eol).trimEnd();
  const separator = text.length === 0 ? "" : endsWithLineBreak(text) ? eol : `${eol}${eol}`;
  const insertionText = `${separator}${normalizedCode}${eol}`;
  return Object.freeze({
    version: origin.version,
    text,
    insertionText,
    expectedText: text + insertionText,
    position: document.positionAt(text.length)
  });
}

async function performInsertion(
  origin: TextDocumentSessionOrigin,
  snapshot: InsertionSnapshot
): Promise<RDocumentInsertionResult> {
  if (!isCurrentOrigin(origin, snapshot)) return { status: "stale" };

  let edit: vscode.WorkspaceEdit;
  try {
    edit = new vscode.WorkspaceEdit();
    edit.insert(origin.document.uri, snapshot.position, snapshot.insertionText);
  } catch {
    return { status: "rejected" };
  }
  if (!isCurrentOrigin(origin, snapshot)) return { status: "stale" };
  return observeInsertion(origin, snapshot, edit);
}

function observeInsertion(
  origin: TextDocumentSessionOrigin,
  snapshot: InsertionSnapshot,
  edit: vscode.WorkspaceEdit
): Promise<RDocumentInsertionResult> {
  const document = origin.document;
  return observeWorkspaceEditInsertion({
    edit,
    isApplied: () => isExpectedResult(document, snapshot),
    isIndeterminate: () => document.isClosed || !isSoleOpenTextDocument(document),
    subscribe: (inspect) => [
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document === document) inspect();
      }),
      vscode.workspace.onDidOpenTextDocument((opened) => {
        if (opened === document || opened.uri.toString() === document.uri.toString()) inspect();
      }),
      vscode.workspace.onDidCloseTextDocument((closed) => {
        if (closed === document || closed.uri.toString() === document.uri.toString()) inspect();
      })
    ]
  });
}

function isCurrentOrigin(origin: TextDocumentSessionOrigin, snapshot: InsertionSnapshot): boolean {
  const document = origin.document;
  return (
    !document.isClosed &&
    origin.version === snapshot.version &&
    document.version === snapshot.version &&
    document.getText() === snapshot.text &&
    isSoleOpenTextDocument(document)
  );
}

function isExpectedResult(document: vscode.TextDocument, snapshot: InsertionSnapshot): boolean {
  return (
    !document.isClosed &&
    document.version > snapshot.version &&
    document.getText() === snapshot.expectedText &&
    isSoleOpenTextDocument(document)
  );
}

function endsWithLineBreak(text: string): boolean {
  return text.endsWith("\n") || text.endsWith("\r");
}
