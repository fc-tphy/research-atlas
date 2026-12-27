import { useEffect, useState } from "react";

// The settings window lives outside <main>. Share its location and the
// available sign-in methods, never form values, account names or file paths.
export function permissionScreen(workspace: string) {
  const dialog = document.querySelector<HTMLElement>("body > #ai-permissions[open]:not([hidden])");
  if (!dialog || dialog.dataset.workspace !== workspace) return;
  const tab = dialog.dataset.permissionTab;
  const form = tab === "online" && dialog.querySelector<HTMLElement>("[data-account-provider]");
  return {
    tab,
    ...(form && {provider:form.dataset.accountProvider, method:form.dataset.accountMethod,
      methods:form.dataset.accountMethods?.split(" "), auth:form.dataset.accountAuth, preset:form.dataset.accountPreset}),
  };
}

export function usePermissionScreen(workspace: string) {
  const [view, update] = useState(() => permissionScreen(workspace));
  useEffect(() => {
    const dialog = document.getElementById("ai-permissions");
    const read = () => update(permissionScreen(workspace));
    read();
    if (!dialog) return;
    const observer = new MutationObserver(read);
    observer.observe(dialog, {childList:true, subtree:true, attributeFilter:[
      "open", "hidden", "data-permission-tab", "data-account-method", "data-account-auth", "data-account-preset", "data-account-provider",
    ]});
    return () => observer.disconnect();
  }, [workspace]);
  return view;
}
