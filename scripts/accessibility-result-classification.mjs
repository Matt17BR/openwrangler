export const AXE_MACHINE_RESULT_PREFIX = "OPEN_WRANGLER_AXE_RESULT ";
export const AXE_SCAN_RESULT_PROTOCOL = "openwrangler-axe-scan-result-v1";
export const AXE_RUN_RESULT_PROTOCOL = "openwrangler-axe-run-result-v1";
export const AXE_RESULT_LIMITS = Object.freeze({
  scans: 128,
  findingsPerScan: 256,
  findingsPerRun: 512,
  diagnosticNodesPerFinding: 5,
  harnessCodePoints: 256,
  idCodePoints: 128,
  helpCodePoints: 512,
  targetCodePoints: 512,
  failureSummaryCodePoints: 512,
  rawImpactCodePoints: 32
});

const IMPACTS = new Set(["critical", "serious", "moderate", "minor"]);

function truncate(value, limit) {
  const text = typeof value === "string" ? value.trim() : "";
  const chars = [...text];
  if (chars.length <= limit) return { value: text, truncated: false };
  return { value: `${chars.slice(0, Math.max(0, limit - 1)).join("")}…`, truncated: true };
}

function normalizeTarget(target) {
  const raw = Array.isArray(target) ? target.flat(4).map(String).join(" ") : String(target ?? "");
  return truncate(raw, AXE_RESULT_LIMITS.targetCodePoints);
}

function normalizeFinding(finding) {
  const rawImpactText = typeof finding?.impact === "string" ? finding.impact.trim() : "";
  const impact = IMPACTS.has(rawImpactText) ? rawImpactText : null;
  const rawImpact =
    impact === null && rawImpactText
      ? truncate(rawImpactText, AXE_RESULT_LIMITS.rawImpactCodePoints)
      : { value: null, truncated: false };
  const id = truncate(finding?.id, AXE_RESULT_LIMITS.idCodePoints);
  const help = truncate(finding?.help, AXE_RESULT_LIMITS.helpCodePoints);
  const sourceNodes = Array.isArray(finding?.nodes) ? finding.nodes : [];
  const diagnosticNodes = sourceNodes.slice(0, AXE_RESULT_LIMITS.diagnosticNodesPerFinding).map((node) => {
    const target = normalizeTarget(node?.target);
    const summary = truncate(node?.failureSummary, AXE_RESULT_LIMITS.failureSummaryCodePoints);
    return {
      target: target.value,
      targetTruncated: target.truncated,
      failureSummary: summary.value,
      failureSummaryTruncated: summary.truncated
    };
  });
  return {
    impact,
    rawImpact: rawImpact.value,
    rawImpactTruncated: rawImpact.truncated,
    id: id.value,
    idTruncated: id.truncated,
    help: help.value,
    helpTruncated: help.truncated,
    nodeCount: sourceNodes.length,
    omittedNodeCount: Math.max(0, sourceNodes.length - diagnosticNodes.length),
    nodes: diagnosticNodes
  };
}

export function createAxeResultPublication(writeResult, writeClassificationError) {
  if (typeof writeResult !== "function" || typeof writeClassificationError !== "function") {
    throw new TypeError("Axe result publication requires result and error writer functions.");
  }
  const scans = new Map();
  let totalFindings = 0;

  const serialize = (payload) => `${AXE_MACHINE_RESULT_PREFIX}${JSON.stringify(payload)}\n`;

  return {
    record({ harness, violations }) {
      if (typeof harness !== "string" || harness.trim().length === 0) {
        throw new Error("Axe harness name must be a non-empty string.");
      }
      if (!Array.isArray(violations)) {
        throw new TypeError("Axe violations must be an array.");
      }
      if (scans.has(harness)) {
        throw new Error(`Duplicate axe harness result: ${harness}.`);
      }
      const findings = violations.slice(0, AXE_RESULT_LIMITS.findingsPerScan).map(normalizeFinding);
      totalFindings += findings.length;
      const result = {
        protocol: AXE_SCAN_RESULT_PROTOCOL,
        harness,
        status: findings.length === 0 ? "passed" : "failed",
        findingCount: findings.length,
        unapprovedFindingCount: findings.length,
        findings
      };
      scans.set(harness, result);
      writeResult(serialize(result));
      return result;
    },
    report() {
      const ordered = [...scans.values()].sort((a, b) => a.harness.localeCompare(b.harness));
      return {
        protocol: AXE_RUN_RESULT_PROTOCOL,
        status: totalFindings === 0 ? "passed" : "failed",
        scanCount: ordered.length,
        findingCount: totalFindings,
        unapprovedFindingCount: totalFindings,
        scans: ordered
      };
    },
    print(result) {
      writeResult(serialize(result));
      return result;
    },
    printClassificationError(error) {
      writeClassificationError(
        serialize({
          protocol: AXE_RUN_RESULT_PROTOCOL,
          status: "invalid",
          message: error instanceof Error ? error.message : String(error)
        })
      );
      return error;
    }
  };
}

export function formatAxeFailureDetail(report) {
  const lines = [];
  for (const scan of report?.scans ?? []) {
    if (scan.findingCount === 0) continue;
    lines.push(`${scan.harness}: ${scan.findingCount} violation(s)`);
    for (const finding of scan.findings) {
      const targets = finding.nodes.map((node) => node.target).join(", ");
      lines.push(
        `  - [${finding.impact ?? finding.rawImpact ?? "unknown"}] ${finding.id}: ${finding.help} (${targets})`
      );
    }
  }
  return lines.join("\n");
}
