import { releasedJupyterScenario, type ExtensionHostTestSelector } from "./releasedJupyterScenarios";

export type ReleasedRAcceptanceCoverageProfile = Readonly<{
  name: "comprehensive" | "platform-lifecycle" | "representative";
  gridPaging: "all-blocks" | "single-round-trip";
  openCollapseSessions: boolean;
  openNativeFramesInViewingMode: boolean;
  nativeFrameEditing: "none" | "one-operation-per-flavor";
}>;

export interface ReleasedRAcceptanceCoverageRequest {
  readonly editor: string | undefined;
  readonly phase: "jupyter-r" | "jupyter-r-remote";
  readonly platform: NodeJS.Platform;
  readonly selector: ExtensionHostTestSelector | undefined;
}

export const RELEASED_R_COMPREHENSIVE_COVERAGE: ReleasedRAcceptanceCoverageProfile = Object.freeze({
  name: "comprehensive",
  gridPaging: "all-blocks",
  openCollapseSessions: true,
  openNativeFramesInViewingMode: true,
  nativeFrameEditing: "one-operation-per-flavor"
});

export const RELEASED_R_REPRESENTATIVE_COVERAGE: ReleasedRAcceptanceCoverageProfile = Object.freeze({
  name: "representative",
  gridPaging: "single-round-trip",
  openCollapseSessions: false,
  openNativeFramesInViewingMode: false,
  nativeFrameEditing: "one-operation-per-flavor"
});

export const RELEASED_R_PLATFORM_LIFECYCLE_COVERAGE: ReleasedRAcceptanceCoverageProfile = Object.freeze({
  ...RELEASED_R_REPRESENTATIVE_COVERAGE,
  name: "platform-lifecycle",
  openCollapseSessions: true,
  nativeFrameEditing: "none"
});

export function releasedRCoreAcceptanceCoverageProfile(
  editor: string | undefined,
  platform: NodeJS.Platform
): ReleasedRAcceptanceCoverageProfile {
  if (editor === "cursor") return RELEASED_R_REPRESENTATIVE_COVERAGE;
  if (platform === "darwin") return RELEASED_R_PLATFORM_LIFECYCLE_COVERAGE;
  if (platform === "win32") {
    return Object.freeze({ ...RELEASED_R_REPRESENTATIVE_COVERAGE, openCollapseSessions: true });
  }
  return RELEASED_R_COMPREHENSIVE_COVERAGE;
}

export function releasedRAcceptanceCoverageProfile(
  request: ReleasedRAcceptanceCoverageRequest
): ReleasedRAcceptanceCoverageProfile {
  const scenario = releasedJupyterScenario({
    editor: request.editor,
    phaseId: request.phase,
    platform: request.platform,
    selector: request.selector
  });
  switch (scenario?.rCoverageProfileKey) {
    case "remote-representative":
      return RELEASED_R_REPRESENTATIVE_COVERAGE;
    case "local-default":
      return releasedRCoreAcceptanceCoverageProfile(request.editor, request.platform);
    default:
      throw new Error("Released R coverage requires one eligible declarative Jupyter scenario.");
  }
}
