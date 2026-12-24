import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { msg } from "gt-react";

import { type MessageResolver } from "~/i18n/messages";
import { ClankerDiagnosticSeverity } from "@t3tools/contracts/clanker";

export interface ClankerProjectOption {
  readonly key: string;
  readonly ref: ScopedProjectRef;
  readonly label: string;
  readonly environmentId: EnvironmentId;
}

/** Server-side slugification for `clanker.workflows.create` (ClankerWorkflowService). */
export function clankerWorkflowSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function clankerWorkflowNameError(name: string, resolve: MessageResolver): string | null {
  if (name.trim().length === 0) return resolve(msg("Name the workflow."));
  if (clankerWorkflowSlug(name).length === 0) {
    return resolve(msg("The name needs at least one letter or digit."));
  }
  return null;
}

export const CLANKER_SEVERITY_ICON_CLASS: Record<ClankerDiagnosticSeverity, string> = {
  error: "text-destructive",
  warning: "text-warning",
  unsupported: "text-warning",
};

export function clankerWorkflowFileName(path: string): string {
  const segment = path.split("/").pop();
  return segment ?? path;
}
