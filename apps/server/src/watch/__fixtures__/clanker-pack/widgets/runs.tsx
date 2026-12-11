// TEST FIXTURE ONLY — never shipped. Minimal pack widget for journey-5 e2e:
// subscribes to the bound instance's snapshot stream and renders clanker runs.
// JSX types mirror the dialect WidgetTranspileService compiles: factory T3.h,
// plain prop records (string styles via cssText), elements are the Node T3.h returns.
declare namespace JSX {
  type Element = Node;
  interface IntrinsicElements {
    [tag: string]: Record<string, unknown>;
  }
}

interface ClankerRun {
  runId: string;
  workflowName: string | null;
  status: string;
  currentStep: string | null;
  stepsCompleted: number;
  steps: Array<{ name: string; status: string; retryCount: number }>;
}

declare const T3: {
  h: (
    type: string | Function,
    props?: Record<string, unknown> | null,
    ...children: unknown[]
  ) => Node;
  Fragment: (props: { children?: unknown[] }) => unknown;
  render: (component: () => Node | null) => void;
  subscribe: (
    name: string,
    onData: (data: unknown) => void,
    onError?: (error: unknown) => void,
  ) => () => void;
};

let runs: ClankerRun[] = [];
let lastError: string | null = null;
let waiting = true;

const snapshotRuns = (item: unknown): ClankerRun[] => {
  const snapshot = (item as { type?: string; snapshot?: { data?: { runs?: ClankerRun[] } } })
    ?.snapshot;
  const runs = snapshot?.data?.runs;
  return Array.isArray(runs) ? runs : [];
};

const view = () => (
  // oxlint-disable-next-line react/style-prop-object -- pack widget dialect: the app-bridge prelude applies string styles through element.style.cssText
  <div style="font:12px/1.4 monospace;padding:8px">
    {waiting ? <div>Awaiting clanker data…</div> : null}
    {lastError !== null ? <div>Error: {lastError}</div> : null}
    {runs.map((run) => (
      // oxlint-disable-next-line react/style-prop-object -- pack widget dialect: the app-bridge prelude applies string styles through element.style.cssText
      <div key={run.runId} style="display:flex;gap:8px;padding:2px 0">
        <span>{run.runId}</span>
        <span>{run.status}</span>
        <span>
          {run.currentStep ?? "…"} ({run.stepsCompleted}/{run.steps.length})
        </span>
      </div>
    ))}
  </div>
);

T3.subscribe(
  "runs",
  (data) => {
    waiting = false;
    runs = snapshotRuns(data);
    T3.render(view);
  },
  (error) => {
    waiting = false;
    lastError = error instanceof Error ? error.message : String(error);
    T3.render(view);
  },
);
T3.render(view);
