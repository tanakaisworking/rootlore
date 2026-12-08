import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Client } from "../client.ts";
import { NavigatorDock } from "../navigator/ui/panels.tsx";
import type { NavSlotState } from "../navigator/ui/slots.ts";

export function SidebarDock({ slot, state, client, rail }: {
  slot: "lhs" | "rhs";
  state?: NavSlotState;
  client: Client;
  rail?: ComponentChildren;
}) {
  const dock = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const lastOpen = useRef(state);
  const [, refresh] = useState(0);
  const rendered = state ?? lastOpen.current;

  useLayoutEffect(() => {
    if (state) {
      lastOpen.current = state;
      return;
    }
    if (!lastOpen.current) return;

    // The slot closes immediately. Keep its noninteractive DOM through the
    // exit transition, including when a resize or reduced-motion cancels it.
    const animations = [
      ...(dock.current?.getAnimations?.() ?? []),
      ...(panel.current?.getAnimations?.() ?? []),
    ];
    let cancelled = false;
    void Promise.allSettled(animations.map((animation) => animation.finished))
      .then(() => {
        if (cancelled) return;
        lastOpen.current = undefined;
        refresh((version) => version + 1);
      });
    return () => { cancelled = true; };
  }, [state]);

  return (
    <div
      ref={dock}
      className={`vw-sidebar-dock vw-sidebar-dock-${slot} vw-sidebar-size vw-sidebar-size-${slot}`}
      data-open={state ? "true" : undefined}
      data-rail={rail ? "true" : undefined}
      style={{ flex: state?.mode }}
    >
      {rail}
      <div ref={panel} className="vw-sidebar-panel" inert={!state}>
        <NavigatorDock slot={slot} state={rendered} client={client} />
      </div>
    </div>
  );
}
