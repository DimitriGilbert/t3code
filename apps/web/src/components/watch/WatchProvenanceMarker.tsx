import type { WatchWidgetProvenance } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { Badge } from "~/components/ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

const PACK_PROVENANCE_PREFIX = "pack:";

/**
 * The non-spoofable provenance marker: rendered by the host in the widget
 * chrome, never inside the sandbox and never styleable by widget content.
 * `firstParty` shows nothing (T3's own widgets need no warning); `pack` and
 * `agentPublished` get a badge whose text is set here and nowhere else.
 */
export function WatchProvenanceMarker(props: { readonly provenance: WatchWidgetProvenance }) {
  const { provenance } = props;
  const gt = useGT();
  if (provenance === "firstParty") return null;
  const isAgentAuthored = provenance === "agentPublished";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge size="sm" variant={isAgentAuthored ? "info" : "secondary"}>
            {isAgentAuthored ? <T>Agent</T> : <T context="noun, a connector pack">Pack</T>}
          </Badge>
        }
      />
      <TooltipPopup>
        {isAgentAuthored
          ? gt("Authored by an agent. Sandboxed, no network.")
          : gt("Installed by connector pack {packId}.", {
              packId: provenance.slice(PACK_PROVENANCE_PREFIX.length),
            })}
      </TooltipPopup>
    </Tooltip>
  );
}
