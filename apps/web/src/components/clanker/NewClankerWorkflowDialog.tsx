import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { clankerEnvironment } from "~/state/clanker";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { clankerWorkflowNameError, clankerWorkflowSlug } from "./clankerView";
import { ClankerWorkflowPath } from "@t3tools/contracts/clanker";

export function NewClankerWorkflowDialog({
  open,
  onOpenChange,
  environmentId,
  projectId,
  onCreated,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly onCreated: (path: ClankerWorkflowPath) => void;
}) {
  const [name, setName] = useState("");
  const [touched, setTouched] = useState(false);
  const [creating, setCreating] = useState(false);
  const createWorkflow = useAtomCommand(clankerEnvironment.createWorkflow, {
    label: "clanker workflow create",
    reportFailure: false,
  });

  const gt = useGT();
  const messages = useMessages();

  const nameError = clankerWorkflowNameError(name, messages);
  const slug = clankerWorkflowSlug(name);

  const create = async () => {
    setTouched(true);
    if (creating || nameError !== null) return;
    setCreating(true);
    const result = await createWorkflow({ environmentId, input: { projectId, name } });
    setCreating(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not create workflow`,
            description: String(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    setName("");
    setTouched(false);
    onOpenChange(false);
    onCreated(result.value.path);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setName("");
          setTouched(false);
        }
        onOpenChange(next);
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>New clanker workflow</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Creates a YAML file in <span className="font-mono">.clanker/workflows</span> on this
              project.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-1.5">
            <Label htmlFor="clanker-workflow-name">
              <T>Name</T>
            </Label>
            <Input
              id="clanker-workflow-name"
              size="sm"
              value={name}
              placeholder="deploy-preview"
              aria-invalid={touched && nameError !== null}
              onChange={(event) => {
                setName(event.currentTarget.value);
                if (!touched) setTouched(true);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") void create();
              }}
            />
            {touched && nameError !== null ? (
              <p className="text-xs text-destructive">{nameError}</p>
            ) : slug.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  Saved as{" "}
                  <span className="font-mono">
                    <Var>{slug}</Var>.yaml
                  </span>{" "}
                  (or{" "}
                  <span className="font-mono">
                    <Var>{slug}</Var>-N.yaml
                  </span>{" "}
                  if the name is taken)
                </T>
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={creating} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button size="sm" disabled={creating || nameError !== null} onClick={() => void create()}>
            {creating ? gt`Creating…` : gt`Create workflow`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
