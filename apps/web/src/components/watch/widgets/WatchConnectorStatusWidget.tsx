import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { watchConnectorOriginLabel } from "@t3tools/client-runtime/state/watch-connectors";
import { watchConnectorHealthErrorState } from "@t3tools/client-runtime/state/watch-widgets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  CircleAlertIcon,
  EllipsisIcon,
  KeyRoundIcon,
  RefreshCwIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useNowMinute } from "~/hooks/useNowMinute";
import { type MessageResolver } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { watchEnvironment } from "~/state/watch";
import {
  formatRelativeElapsed,
  formatRelativeTimeLabel,
  relativeTimeElapsedMs,
} from "@t3tools/client-runtime/relative-time";

import { WatchConnectorConfigDialog } from "./WatchConnectorConfigDialog";
import { WatchConnectorSecretDialog } from "./WatchConnectorSecretDialog";
import { WatchWidgetEmpty, WatchWidgetRows } from "./shared";
import {
  WatchConnectorInstallRequest,
  WatchConnectorInstance,
  WatchConnectorPack,
  WatchWidget,
} from "@t3tools/contracts/watch";

/**
 * `lastFetchAt` only re-pushes when it crosses a ~15-minute bucket boundary
 * (or another health field changes), so the rendered age can overstate the
 * real one by that much — the "~" keeps it from reading as a live timestamp.
 */
function lastFetchLabel(lastFetchAt: string, resolve: MessageResolver): string {
  const elapsedMs = relativeTimeElapsedMs(lastFetchAt);
  if (elapsedMs === null) return "unknown";
  const relative = formatRelativeElapsed(elapsedMs, resolve);
  return relative.suffix === null ? relative.value : `~${relative.value} ${relative.suffix}`;
}

const HEALTH_BADGE: Record<
  WatchConnectorInstance["health"]["status"],
  { readonly label: string | Msg; readonly variant: "success" | "error" | "warning" | "outline" }
> = {
  healthy: { label: msg({ context: "connector status" })`Healthy`, variant: "success" },
  unhealthy: { label: "Down", variant: "error" },
  authExpired: { label: msg("Auth expired"), variant: "error" },
  unknown: { label: msg({ context: "connector status" })`Unknown`, variant: "outline" },
};

/**
 * One pending install/upgrade — origin plus the kind badge, and a Review
 * button that opens the human-confirm dialog. Requests render above the
 * instance rows: an unattended request is the most actionable thing here.
 */
function PendingRequestRow(props: {
  readonly request: WatchConnectorInstallRequest;
  readonly onReview: (request: WatchConnectorInstallRequest) => void;
}) {
  const { request } = props;
  return (
    <div className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1">
      <CircleAlertIcon className="size-3.5 shrink-0 text-warning-foreground" />
      <span className="min-w-0 flex-1 truncate text-xs font-medium">
        {request.packId ?? watchConnectorOriginLabel(request.origin)}
      </span>
      {request.localUrl ? (
        <Badge size="sm" variant="warning">
          <T>local URL</T>
        </Badge>
      ) : null}
      <Badge size="sm" variant="outline">
        {request.kind === "install" ? (
          <T context="noun, kind of pending connector request">Install</T>
        ) : (
          <T context="noun, kind of pending connector request">Upgrade</T>
        )}
      </Badge>
      <Button variant="outline" size="xs" onClick={() => props.onReview(request)}>
        <T>Review</T>
      </Button>
    </div>
  );
}

function ConnectorRow(props: {
  readonly environmentId: EnvironmentId;
  readonly instance: WatchConnectorInstance;
  /** Every approved pack row for this instance's pack — the rollback targets. */
  readonly versions: ReadonlyArray<WatchConnectorPack>;
}) {
  const { instance } = props;
  const gt = useGT();
  const messages = useMessages();
  const setInstanceConfig = useOrchestrationCommand(watchEnvironment.setConnectorInstanceConfig, {
    reportFailure: false,
  });
  const rollbackConnector = useOrchestrationCommand(watchEnvironment.rollbackConnector, {
    reportFailure: false,
  });
  const uninstallConnector = useOrchestrationCommand(watchEnvironment.uninstallConnector, {
    reportFailure: false,
  });
  const [secretsOpen, setSecretsOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  // The manifest that speaks for the pinned version; absent rows fall back to
  // any known version so the secret badges still render.
  const pack =
    props.versions.find((version) => version.schemaVersion === instance.schemaVersion) ??
    props.versions[0];
  const rollbackTargets = props.versions.filter(
    (version) => version.schemaVersion !== instance.schemaVersion,
  );

  const health = instance.health;
  const presentation = HEALTH_BADGE[health.status];
  const error = watchConnectorHealthErrorState(instance);
  const declaredSecrets = pack?.manifest.secretKeys ?? [];
  const missingSecrets = declaredSecrets.filter(
    (key) => !instance.configuredSecretKeys.includes(key),
  );
  const lastFetch =
    health.lastFetchAt === null ? null : lastFetchLabel(health.lastFetchAt, messages);
  const rollback = health.lastRollback;

  const reportFailure = (result: AtomCommandResult<unknown, unknown>, title: string) => {
    if (AsyncResult.isSuccess(result)) return;
    const failure = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title,
      description:
        failure instanceof Error ? failure.message : messages(msg("The connector request failed.")),
    });
  };

  const run = async (
    intent: "reconnect" | "secrets" | "config",
    config?: WatchConnectorInstance["config"],
    secrets?: Record<string, string>,
    clearSecretKeys?: ReadonlyArray<string>,
  ) => {
    setBusy(true);
    // Re-sending config bumps updatedAt; the poller restarts and fetches.
    const result = await setInstanceConfig({
      environmentId: props.environmentId,
      input: {
        instanceId: instance.id,
        config: config ?? instance.config,
        ...(secrets === undefined ? {} : { secrets }),
        ...(clearSecretKeys === undefined || clearSecretKeys.length === 0
          ? {}
          : { clearSecretKeys: [...clearSecretKeys] }),
      },
    }).finally(() => setBusy(false));
    reportFailure(
      result,
      intent === "secrets"
        ? messages(msg("Could not update secrets"))
        : intent === "config"
          ? messages(msg("Could not save config"))
          : messages(msg("Could not reconnect")),
    );
  };

  // Rollback re-pins to an already-approved version — no fetch, no new code.
  const runRollback = (schemaVersion: number) => {
    void rollbackConnector({
      environmentId: props.environmentId,
      input: { instanceId: instance.id, schemaVersion },
    }).then((result) => reportFailure(result, messages(msg("Could not roll back"))));
  };

  // Uninstall is pack-level and soft: it archives the pack and every instance
  // (polling stops, bound widgets degrade to placeholders) while config and
  // secrets stay on disk — the confirm says so before the write.
  const runUninstall = () => {
    void readLocalApi()
      ?.dialogs.confirm(
        [
          gt`Uninstall "${{ name: instance.name ?? instance.packId }}"?`,
          gt`Polling stops and bound widgets degrade to placeholders. Config and secrets are retained.`,
        ].join("\n"),
        { variant: "destructive" },
      )
      .then((confirmed) => {
        if (!confirmed) return;
        void uninstallConnector({
          environmentId: props.environmentId,
          input: { packId: instance.packId },
        }).then((result) => reportFailure(result, messages(msg("Could not uninstall"))));
      });
  };

  return (
    <div className="flex w-full min-w-0 flex-col gap-1 rounded-md px-1.5 py-1">
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-xs font-medium">
          {instance.name ?? instance.packId}
        </span>
        <Badge size="sm" variant={presentation.variant}>
          {messages(presentation.label)}
        </Badge>
        {missingSecrets.length > 0 || declaredSecrets.length === 0 ? null : (
          <Badge size="sm" variant="outline">
            <KeyRoundIcon className="size-2.5" />
            {instance.configuredSecretKeys.length}/{declaredSecrets.length}
          </Badge>
        )}
        {missingSecrets.length > 0 ? (
          <Badge size="sm" variant="warning">
            <KeyRoundIcon className="size-2.5" />
            <T>Missing secrets</T>
          </Badge>
        ) : null}
        {declaredSecrets.length > 0 ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-tiny"
                  aria-label={gt`Update secrets for ${{ name: instance.name ?? instance.packId }}`}
                  onClick={() => setSecretsOpen(true)}
                />
              }
            >
              <KeyRoundIcon />
            </TooltipTrigger>
            <TooltipPopup>
              <T>Update secrets</T>
            </TooltipPopup>
          </Tooltip>
        ) : null}
        {error !== null ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-tiny"
                  disabled={busy}
                  aria-label={gt`Reconnect ${{ name: instance.name ?? instance.packId }}`}
                  onClick={() => void run("reconnect")}
                />
              }
            >
              <RefreshCwIcon />
            </TooltipTrigger>
            <TooltipPopup>
              <T>Reconnect. Restart the poll</T>
            </TooltipPopup>
          </Tooltip>
        ) : null}
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-tiny"
                aria-label={gt`Actions for ${{ name: instance.name ?? instance.packId }}`}
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => setConfigOpen(true)}>
              <T>Edit config</T>
            </MenuItem>
            <MenuSub>
              <MenuSubTrigger disabled={rollbackTargets.length === 0}>
                <RotateCcwIcon />
                <T>Roll back to</T>
              </MenuSubTrigger>
              <MenuSubPopup>
                {rollbackTargets.map((version) => (
                  <MenuItem
                    key={version.schemaVersion}
                    onClick={() => runRollback(version.schemaVersion)}
                  >
                    <T>
                      v<Var>{version.schemaVersion}</Var>, approved{" "}
                      <Var>{formatRelativeTimeLabel(version.approvedAt, messages)}</Var>
                    </T>
                  </MenuItem>
                ))}
              </MenuSubPopup>
            </MenuSub>
            <MenuSeparator />
            <MenuItem variant="destructive" onClick={runUninstall}>
              <T>Uninstall</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
      <div className="flex min-w-0 items-center gap-2 text-2xs text-muted-foreground">
        <span className="truncate">{watchConnectorOriginLabel(instance.origin)}</span>
        <span className="shrink-0">·</span>
        <span className="shrink-0">v{instance.schemaVersion}</span>
        <span className="shrink-0">·</span>
        <span className="shrink-0">
          {lastFetch === null ? gt`never fetched` : gt`last fetch ${{ label: lastFetch }}`}
        </span>
      </div>
      {health.lastError !== null ? (
        <p className="truncate text-2xs text-error-foreground">{health.lastError}</p>
      ) : null}
      {rollback !== undefined ? (
        <p className="flex items-center gap-1 text-2xs text-muted-foreground">
          <RotateCcwIcon className="size-3 shrink-0" />
          <T>
            Rolled back v<Var>{rollback.fromSchemaVersion}</Var> → v
            <Var>{rollback.toSchemaVersion}</Var>
            {", "}
            <Var>{formatRelativeTimeLabel(rollback.at, messages)}</Var>
          </T>
        </p>
      ) : null}
      {secretsOpen ? (
        <WatchConnectorSecretDialog
          instance={instance}
          secretKeys={declaredSecrets}
          onSubmit={(secrets, clearSecretKeys) => {
            setSecretsOpen(false);
            void run("secrets", undefined, secrets, clearSecretKeys);
          }}
          onClose={() => setSecretsOpen(false)}
        />
      ) : null}
      {configOpen ? (
        <WatchConnectorConfigDialog
          instance={instance}
          manifest={pack?.manifest}
          onSubmit={(config) => {
            setConfigOpen(false);
            void run("config", config);
          }}
          onClose={() => setConfigOpen(false)}
        />
      ) : null}
    </div>
  );
}

/**
 * One row per live connector instance: health, auth/secret state, last
 * fetch, pinned version, and the sticky rollback record. Reconnect rides the
 * `setInstanceConfig` write — the config is resent untouched, which restarts
 * the poller and forces a fetch.
 */
export function WatchConnectorStatusWidget(props: {
  readonly environmentId: EnvironmentId;
  readonly widget: WatchWidget;
  readonly instances: ReadonlyArray<WatchConnectorInstance>;
  readonly packs: ReadonlyArray<WatchConnectorPack>;
  /** Pending install/upgrade requests a human still has to rule on. */
  readonly installRequests: ReadonlyArray<WatchConnectorInstallRequest>;
  /** False until the connectors query has produced data — unknown, not empty. */
  readonly connectorsReady: boolean;
  /** Settled connectors-query failure text; stale rows keep rendering. */
  readonly connectorsError: string | null;
  /** Opens the install/upgrade confirm dialog for a pending request. */
  readonly onReviewInstallRequest: (request: WatchConnectorInstallRequest) => void;
}) {
  const gt = useGT();
  useNowMinute();
  const versionsByPackId = (() => {
    const map = new Map<string, Array<WatchConnectorPack>>();
    for (const pack of props.packs) {
      if (pack.archivedAt !== null) continue;
      const list = map.get(pack.packId) ?? [];
      list.push(pack);
      map.set(pack.packId, list);
    }
    return map;
  })();
  const live = props.instances.filter((instance) => instance.archivedAt === null);
  const pending = props.installRequests.filter((request) => request.status === "pending");

  if (live.length === 0 && pending.length === 0) {
    // Pending is not "none installed" — the query has to settle before the
    // empty state is honest.
    if (!props.connectorsReady) return <WatchWidgetEmpty text={gt`Loading connectors…`} />;
    if (props.connectorsError !== null) {
      return <WatchWidgetEmpty text={gt`Could not load connectors`} />;
    }
    return <WatchWidgetEmpty text={gt`No connectors installed`} />;
  }
  return (
    <WatchWidgetRows>
      {pending.map((request) => (
        <PendingRequestRow
          key={request.id}
          request={request}
          onReview={props.onReviewInstallRequest}
        />
      ))}
      {live.map((instance) => (
        <ConnectorRow
          key={instance.id}
          environmentId={props.environmentId}
          instance={instance}
          versions={versionsByPackId.get(instance.packId) ?? []}
        />
      ))}
    </WatchWidgetRows>
  );
}
