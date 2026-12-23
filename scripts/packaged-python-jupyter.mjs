export const PACKAGED_PYTHON_JUPYTER_PROFILE_ENV = "OPEN_WRANGLER_PACKAGED_PYTHON_JUPYTER_PROFILE";
export const PYTHON_NOTEBOOKS_PROFILE = "python-notebooks";

const PYTHON_NOTEBOOK_PHASES = Object.freeze(["jupyter-deny", "jupyter-allow"]);

export function resolvePackagedPythonJupyterProfile({
  value,
  acceptanceMode,
  jupyterExtensionEnabled,
  remoteJupyterEnabled,
  requestedEditors
}) {
  if (value === undefined) return undefined;
  if (value !== PYTHON_NOTEBOOKS_PROFILE) {
    throw new Error(
      `${PACKAGED_PYTHON_JUPYTER_PROFILE_ENV} must be unset or ${JSON.stringify(PYTHON_NOTEBOOKS_PROFILE)}.`
    );
  }
  if (
    acceptanceMode !== "full" ||
    !jupyterExtensionEnabled ||
    remoteJupyterEnabled ||
    !sameEditors(requestedEditors, ["vscode"])
  ) {
    throw new Error(
      `${PACKAGED_PYTHON_JUPYTER_PROFILE_ENV}=${JSON.stringify(value)} requires full mode and released Jupyter in VS Code without remote Jupyter.`
    );
  }
  return value;
}

export function packagedPythonJupyterEditorPlan(profile, editorKey, remoteJupyterEnabled) {
  if (editorKey !== "vscode" && editorKey !== "cursor") {
    throw new Error("Released-Python Jupyter acceptance requires a supported editor key.");
  }
  if (typeof remoteJupyterEnabled !== "boolean") {
    throw new Error("Released-Python Jupyter acceptance requires an explicit remote-Jupyter decision.");
  }
  if (profile === undefined) {
    return Object.freeze({
      phases: PYTHON_NOTEBOOK_PHASES,
      remote: remoteJupyterEnabled,
      allowSelector: undefined,
      integrationOnly: false
    });
  }
  if (profile === PYTHON_NOTEBOOKS_PROFILE) {
    if (editorKey !== "vscode") {
      throw new Error("Focused released-Python Jupyter acceptance requires VS Code.");
    }
    return Object.freeze({
      phases: PYTHON_NOTEBOOK_PHASES,
      remote: false,
      allowSelector: undefined,
      integrationOnly: true
    });
  }
  throw new Error("Released-Python Jupyter acceptance received an unresolved profile.");
}

function sameEditors(actual, expected) {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((editor, index) => editor === expected[index])
  );
}
