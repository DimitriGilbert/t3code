import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowLeftIcon,
  CircleAlertIcon,
  CircleXIcon,
  CodeIcon,
  LayersIcon,
  ListChecksIcon,
  PlayIcon,
  SaveIcon,
  SlidersHorizontalIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { isElectron } from "~/env";
import { useStableCallback } from "~/hooks/useStableCallback";
import type { MessageResolver } from "~/i18n/messages";
import { clankerEnvironment } from "~/state/clanker";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { ClankerWorkflowForm } from "./ClankerWorkflowForm";
import { CLANKER_SEVERITY_ICON_CLASS, clankerWorkflowFileName } from "./clankerView";
import {
  ClankerDiagnostic,
  ClankerWorkflowDocument,
  ClankerWorkflowPath,
} from "@t3tools/contracts/clanker";
import {
  clankerDraftJsonIssues,
  parseClankerWorkflowDraft,
  writeClankerWorkflowDraft,
  type ClankerDraftIssue,
  type ClankerWorkflowDraft,
} from "./clankerWorkflowForm";

const VALIDATE_DEBOUNCE_MS = 500;

type ClankerEditorMode = "form" | "yaml";

/**
 * The YAML text is what gets saved and validated; the form view carries the
 * draft it was last derived from so form edits and YAML edits cannot drift.
 */
type ClankerEditorView =
  | { readonly mode: "form"; readonly draft: ClankerWorkflowDraft; readonly text: string }
  | { readonly mode: "yaml"; readonly text: string };

function initialEditorView(text: string, resolve: MessageResolver): ClankerEditorView {
  const parsed = parseClankerWorkflowDraft(text, resolve);
  return parsed.ok ? { mode: "form", draft: parsed.draft, text } : { mode: "yaml", text };
}

function severityIcon(severity: ClankerDiagnostic["severity"], className = "size-3.5") {
  const colorClass = CLANKER_SEVERITY_ICON_CLASS[severity];
  if (severity === "error")
    return <CircleXIcon aria-hidden className={`${className} ${colorClass}`} />;
  if (severity === "warning")
    return <TriangleAlertIcon aria-hidden className={`${className} ${colorClass}`} />;
  return <CircleAlertIcon aria-hidden className={`${className} ${colorClass}`} />;
}

function DiagnosticsSection({ diagnostics }: { diagnostics: ReadonlyArray<ClankerDiagnostic> }) {
  return (
    <section className="space-y-2">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <ListChecksIcon aria-hidden className="size-3.5" />
        <T>Problems</T>
        {diagnostics.length > 0 ? (
          <span className="text-muted-foreground/70">({diagnostics.length})</span>
        ) : null}
      </h3>
      {diagnostics.length === 0 ? (
        <p className="text-xs text-muted-foreground/80">
          <T>No problems found.</T>
        </p>
      ) : (
        <ul className="space-y-1.5">
          {diagnostics.map((diagnostic) => (
            <li
              key={`${diagnostic.severity}:${diagnostic.path ?? ""}:${diagnostic.message}`}
              className="flex items-start gap-2 rounded-lg border border-border/60 px-2.5 py-2 text-xs"
            >
              <span className="mt-0.5 shrink-0">{severityIcon(diagnostic.severity)}</span>
              <span className="min-w-0">
                {diagnostic.path !== undefined ? (
                  <span className="block truncate font-mono text-2xs text-muted-foreground">
                    {diagnostic.path}
                  </span>
                ) : null}
                <span className="block break-words leading-5">{diagnostic.message}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function WavesSection({ waves }: { waves: ReadonlyArray<ReadonlyArray<string>> }) {
  return (
    <section className="space-y-2">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <LayersIcon aria-hidden className="size-3.5" />
        <T>Execution waves</T>
      </h3>
      {waves.length === 0 ? (
        <p className="text-xs text-muted-foreground/80">
          <T>No runnable steps yet.</T>
        </p>
      ) : (
        <ol className="space-y-2">
          {waves.map((wave, index) => (
            <li key={wave.join("\0")} className="space-y-1">
              <p className="text-2xs font-medium uppercase tracking-wide text-muted-foreground/80">
                <T>
                  Wave <Var>{index + 1}</Var>
                </T>
              </p>
              <div className="flex flex-wrap gap-1">
                {wave.map((step) => (
                  <Badge key={step} variant="outline">
                    {step}
                  </Badge>
                ))}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export function ClankerWorkflowEditor({
  environmentId,
  projectId,
  path,
  projectLabel,
  canRun,
  onBack,
  onRun,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly path: ClankerWorkflowPath;
  readonly projectLabel: string;
  readonly canRun: boolean;
  readonly onBack: () => void;
  readonly onRun: () => void;
}) {
  const documentQuery = useEnvironmentQuery(
    clankerEnvironment.workflow({ environmentId, input: { projectId, path } }),
  );
  const listResult = useAtomValue(
    clankerEnvironment.workflowsLive({ environmentId, input: { projectId } }),
  );
  const summary = Option.getOrNull(AsyncResult.value(listResult))?.workflows.find(
    (workflow) => workflow.path === path,
  );
  const canWrite = useAtomValue(clankerEnvironment.updateWorkflow.permissionAtom(environmentId));

  // `view` stays null until the user edits or switches mode, so the editor
  // mirrors the fetched document until then. `savedDocument` overrides the
  // query after a save because the query cache is keyed only by path.
  const [savedDocument, setSavedDocument] = useState<ClankerWorkflowDocument | null>(null);
  const [view, setView] = useState<ClankerEditorView | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [validated, setValidated] = useState<{
    readonly text: string;
    readonly diagnostics: ReadonlyArray<ClankerDiagnostic>;
  } | null>(null);
  const requestedValidationRef = useRef("");
  const gt = useGT();
  const messages = useMessages();

  const loadedDocument = savedDocument ?? documentQuery.data;
  const documentText = loadedDocument?.content ?? "";
  // The React Compiler memoizes this, so it does not re-parse every render.
  const activeView = view ?? initialEditorView(documentText, messages);
  const text = activeView.text;
  const dirty = loadedDocument !== null && text !== loadedDocument.content;
  // Only a validation that still matches the editor text wins over the saved
  // document's diagnostics; a stale result falls back to the document's.
  const diagnostics =
    validated !== null && validated.text === text && dirty
      ? validated.diagnostics
      : (loadedDocument?.diagnostics ?? []);
  const waves = loadedDocument?.waves ?? [];

  const updateWorkflow = useAtomCommand(clankerEnvironment.updateWorkflow, {
    label: "clanker workflow save",
    reportFailure: false,
  });
  const validateWorkflow = useAtomCommand(clankerEnvironment.validateWorkflow, {
    label: "clanker workflow validate",
    reportFailure: false,
  });
  const runValidation = useStableCallback(async (text: string) => {
    requestedValidationRef.current = text;
    const result = await validateWorkflow({ environmentId, input: { projectId, content: text } });
    if (result._tag === "Success" && requestedValidationRef.current === text) {
      setValidated({ text, diagnostics: result.value.diagnostics });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounced validation owns the timer lifecycle, including unmount cleanup; the text change itself is not a single handler call site
  useEffect(() => {
    if (!dirty) return;
    const timer = window.setTimeout(() => void runValidation(text), VALIDATE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [dirty, text, runValidation]);

  const selectMode = (mode: ClankerEditorMode) => {
    if (mode === activeView.mode) return;
    if (mode === "yaml") {
      setFormError(null);
      setView({ mode: "yaml", text });
      return;
    }
    const parsed = parseClankerWorkflowDraft(text, messages);
    // Invalid YAML keeps the user in YAML mode rather than losing their edits.
    if (!parsed.ok) {
      setFormError(parsed.error);
      return;
    }
    setFormError(null);
    setView({ mode: "form", draft: parsed.draft, text });
  };

  // An unparsable JSON field keeps the last good YAML, so the edit in progress
  // is never written as something the file cannot represent.
  const jsonIssues: ReadonlyArray<ClankerDraftIssue> =
    activeView.mode === "form" ? clankerDraftJsonIssues(activeView.draft, messages) : [];

  const changeDraft = (draft: ClankerWorkflowDraft) => {
    const blocked = clankerDraftJsonIssues(draft, messages).length > 0;
    setView({ mode: "form", draft, text: blocked ? text : writeClankerWorkflowDraft(draft, text) });
  };

  const save = async () => {
    if (saving || !dirty) return;
    setSaving(true);
    const result = await updateWorkflow({
      environmentId,
      input: { projectId, path, content: text },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not save workflow`,
            description: String(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    setSavedDocument(result.value);
  };

  const fileName = clankerWorkflowFileName(path);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
      <WorkspacePageHeader electron={isElectron} className="relative bg-background">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Back to clanker workflows`}
          onClick={onBack}
        >
          <ArrowLeftIcon className="size-4" />
        </Button>
        <WorkspaceBreadcrumb ariaLabel={gt`Clanker workflow breadcrumb`}>
          <WorkspaceBreadcrumbItem>
            <button type="button" className="truncate" onClick={onBack}>
              <T>Clanker</T>
            </button>
          </WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator />
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate font-mono text-sm">{fileName}</h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        {summary !== undefined || loadedDocument !== null ? (
          <div className="hidden min-w-0 items-baseline gap-2 sm:flex">
            {summary !== undefined ? (
              <span className="truncate text-sm text-muted-foreground">
                {summary.name}
                {summary.version !== undefined ? ` · v${summary.version}` : ""}
              </span>
            ) : null}
          </div>
        ) : null}
        <div className="min-w-0 flex-1" />
        {summary?.description !== undefined ? (
          <span className="hidden max-w-48 truncate text-xs text-muted-foreground xl:block">
            {summary.description}
          </span>
        ) : null}
        <ToggleGroup
          aria-label={gt`Workflow editor mode`}
          value={[activeView.mode]}
          onValueChange={(values) => {
            const next = values[0];
            if (next === "form" || next === "yaml") selectMode(next);
          }}
        >
          <Toggle value="form">
            <SlidersHorizontalIcon />
            <T context="noun, the structured editor view of a workflow">Form</T>
          </Toggle>
          <Toggle value="yaml">
            <CodeIcon />
            YAML
          </Toggle>
        </ToggleGroup>
        <Button
          size="sm"
          variant="outline"
          disabled={!canRun || dirty}
          title={dirty ? gt`Save the workflow before running it` : undefined}
          onClick={onRun}
        >
          <PlayIcon />
          <T context="verb, starts a workflow run">Run</T>
        </Button>
        <Button
          size="sm"
          disabled={!dirty || saving || !canWrite || jsonIssues.length > 0}
          title={jsonIssues.length > 0 ? gt`Fix the invalid JSON fields before saving` : undefined}
          onClick={() => void save()}
        >
          <SaveIcon />
          {saving ? gt`Saving…` : gt`Save`}
        </Button>
      </WorkspacePageHeader>

      {documentQuery.isPending && loadedDocument === null ? (
        <div className="flex min-h-0 flex-1 gap-4 p-5">
          <Skeleton className="min-h-0 flex-1" />
          <Skeleton className="hidden min-h-0 w-80 lg:block" />
        </div>
      ) : documentQuery.error !== null && loadedDocument === null ? (
        <div className="p-5">
          <Alert variant="error">
            <AlertDescription>{documentQuery.error}</AlertDescription>
          </Alert>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {formError !== null ? (
              <div className="shrink-0 px-4 pt-4">
                <Alert variant="error">
                  <AlertDescription>
                    <T>This YAML cannot be shown as a form yet:</T> {formError}
                  </AlertDescription>
                </Alert>
              </div>
            ) : null}
            {jsonIssues.length > 0 ? (
              <div className="shrink-0 px-4 pt-4">
                <Alert variant="error">
                  <AlertDescription>
                    <span>
                      <T>These JSON fields are not valid yet, so the YAML is not updated:</T>
                    </span>
                    <ul className="mt-1 space-y-0.5">
                      {jsonIssues.map((issue) => (
                        <li key={issue.path} className="text-xs">
                          <span className="font-mono">{issue.path}</span>: {issue.message}
                        </li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              </div>
            ) : null}
            {activeView.mode === "form" ? (
              <div className="min-h-0 flex-1 overflow-y-auto">
                <ClankerWorkflowForm
                  draft={activeView.draft}
                  disabled={!canWrite}
                  onChange={changeDraft}
                />
              </div>
            ) : (
              <textarea
                value={text}
                onChange={(event) => {
                  setFormError(null);
                  setView({ mode: "yaml", text: event.currentTarget.value });
                }}
                disabled={!canWrite}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                aria-label={gt`Editing ${{ fileName }}`}
                className="min-h-0 flex-1 resize-none bg-transparent p-4 font-mono text-sm leading-6 text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-64"
              />
            )}
            <div className="flex shrink-0 items-center gap-2 border-t border-border/60 px-4 py-1.5 text-2xs text-muted-foreground">
              <span className="truncate font-mono">{path}</span>
              <span aria-hidden>·</span>
              <span>{projectLabel}</span>
              {dirty ? (
                <>
                  <span aria-hidden>·</span>
                  <span className="text-warning">
                    <T>Unsaved changes</T>
                  </span>
                </>
              ) : null}
            </div>
          </div>
          <aside className="flex max-h-1/2 min-h-0 w-full shrink-0 flex-col gap-5 overflow-y-auto border-t border-border/60 p-4 lg:max-h-none lg:w-80 lg:border-t-0 lg:border-l">
            <DiagnosticsSection diagnostics={diagnostics} />
            <WavesSection waves={waves} />
          </aside>
        </div>
      )}
    </div>
  );
}
