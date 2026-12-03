import type { ReactNode } from "react";
import type { WidgetState } from "./app";

/**
 * The screens every widget shares before it has data: connecting, waiting
 * for the tool's result, and an error the user can read. Returns null when
 * the widget has data and should render it.
 */
export function StateMessage<Data>({ state, what }: { state: WidgetState<Data>; what: string }): ReactNode {
  if (state.status === "ready") return null;
  if (state.status === "error") {
    return (
      <p className="notice error" role="alert">
        {state.message}
      </p>
    );
  }
  return (
    <p className="notice" aria-live="polite">
      {state.status === "connecting" ? "Connecting…" : `Loading ${what}…`}
    </p>
  );
}
