import { Trans } from "@lingui/react/macro";
import type { Space } from "@rakazo/contracts";
import { Button, Label, Switch } from "@rakazo/ui-web";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useBoundSpaceId, useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";

export function SpaceWebsiteAccessSettings() {
  const rpc = useSpaceRpc();
  const spaceId = useBoundSpaceId();
  const isCurrent = useSpaceRpcCurrent();
  const id = useId();
  const generation = useRef(0);
  const pending = useRef(false);
  const [space, setSpace] = useState<Space>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);

  const refresh = useCallback(async () => {
    const request = ++generation.current;
    setError(false);
    setSpace(undefined);
    try {
      const navigation = await rpc.spaces.list();
      if (isCurrent() && request === generation.current)
        setSpace(navigation.spaces.find((item) => item.id === spaceId));
    } catch {
      if (isCurrent() && request === generation.current) setError(true);
    }
  }, [rpc, spaceId, isCurrent]);

  useEffect(() => {
    void refresh();
    return () => {
      generation.current++;
    };
  }, [refresh]);

  async function save(allowAllWebsites: boolean) {
    if (
      !space?.canManageCollaboration ||
      !space.websiteAccess ||
      pending.current ||
      error ||
      !isCurrent()
    )
      return;
    const request = generation.current;
    pending.current = true;
    setSaving(true);
    try {
      const saved = await rpc.spaces.updateWebsiteAccess({
        spaceId: space.id,
        revision: space.websiteAccess.revision,
        allowAllWebsites,
      });
      if (!isCurrent() || request !== generation.current) return;
      if (saved.spaceId !== space.id || saved.allowAllWebsites !== allowAllWebsites)
        throw new Error("Unconfirmed website access setting");
      setSpace({ ...space, websiteAccess: saved });
    } catch {
      if (isCurrent() && request === generation.current) setError(true);
    } finally {
      pending.current = false;
      if (isCurrent() && request === generation.current) setSaving(false);
    }
  }

  if (!space?.websiteAccess && !error) return null;
  return (
    <section className="space-y-2 border-b border-border pb-4">
      {space?.websiteAccess ? (
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-2">
            <Label htmlFor={id}>
              <Trans>Allow access to all websites</Trans>
            </Label>
            {space.websiteAccess.allowAllWebsites ? (
              <p id={`${id}-risk`} className="text-sm text-muted-foreground">
                <Trans>Websites can trick Bots into sending information to other sites.</Trans>
              </p>
            ) : null}
          </div>
          <Switch
            id={id}
            aria-describedby={space.websiteAccess.allowAllWebsites ? `${id}-risk` : undefined}
            checked={space.websiteAccess.allowAllWebsites}
            disabled={!space.canManageCollaboration || saving || error}
            onCheckedChange={(value) => void save(value)}
          />
        </div>
      ) : null}
      {error ? (
        <>
          <p role="alert">
            <Trans>Could not confirm this change. Refresh before saving.</Trans>
          </p>
          <Button variant="outline" onClick={() => void refresh()}>
            <Trans>Refresh</Trans>
          </Button>
        </>
      ) : null}
    </section>
  );
}
