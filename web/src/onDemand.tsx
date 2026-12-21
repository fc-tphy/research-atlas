import React, { useSyncExternalStore } from "react";
import { Busy } from "./shared";

// A reader or editor can finish importing between frames. Publish it directly
// without waiting for another Suspense reveal. Only the module is shared,
// never a mounted view, document, draft or another pane's props.
export function onDemand<P extends object>(
  load: () => Promise<{ default: React.ComponentType<P> }>,
  pending: (props: P) => React.ReactNode = () => <Busy />,
) {
  type Result = { default: React.ComponentType<P> } | { error: unknown };
  let result: Result | undefined;
  let request: Promise<void> | undefined;
  const read = () => result;
  const listeners = new Set<() => void>();
  function publish(value: Result) {
    result = value;
    listeners.forEach((notify) => notify());
    listeners.clear();
  }
  function loadOnce() {
    request ??= load().then(publish, (error) => publish({ error }));
  }
  function subscribe(notify: () => void) {
    if (!result) {
      listeners.add(notify);
      loadOnce();
    }
    return () => { listeners.delete(notify); };
  }
  function OnDemand(props: P) {
    const value = useSyncExternalStore(subscribe, read);
    if (!value) return pending(props);
    if ("error" in value) throw value.error;
    const Component = value.default;
    return <Component {...props} />;
  }
  return Object.assign(OnDemand, { preload: loadOnce });
}
