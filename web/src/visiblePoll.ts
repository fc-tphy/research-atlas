// For idle reconciliation only. Active jobs, saves and live streams run independently.
// The delay starts when the previous check finishes, so a slow read cannot build a queue.
export function visiblePoll(
  check: () => Promise<unknown> | void,
  delay: number,
  { immediate = false, focus = false } = {},
) {
  let stopped = false, busy = false;
  let timer: ReturnType<typeof setTimeout>;
  function schedule() {
    if (!stopped && !document.hidden) timer = setTimeout(run, delay);
  }
  async function run() {
    if (stopped || busy || document.hidden) return;
    clearTimeout(timer);
    busy = true;
    try {
      await check();
    } finally {
      busy = false;
      schedule();
    }
  }
  function visibility() {
    if (document.hidden) clearTimeout(timer);
    else run();
  }
  document.addEventListener("visibilitychange", visibility);
  if (focus) window.addEventListener("focus", run);
  if (immediate) run();
  else schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", visibility);
    if (focus) window.removeEventListener("focus", run);
  };
}
