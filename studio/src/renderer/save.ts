// Window-local Save callbacks reuse each editor's existing validated save operation.
import { useEffect, useRef } from "react";
export type SaveScope = "configuration" | "workspace" | "script";
const savers = new Map<() => Promise<boolean>, SaveScope>();
export function registerSave(scope: SaveScope, save: () => Promise<boolean>) {
  savers.set(save, scope);
  return () => { savers.delete(save); };
}
export function useDraftSave(scope: SaveScope, dirty: boolean, save: () => Promise<boolean>) {
  const latest = useRef(save); latest.current = save;
  useEffect(() => dirty ? registerSave(scope, () => latest.current()) : undefined, [scope, dirty]);
}
export async function flushSaves(scope: SaveScope): Promise<boolean> {
  for (const [save, owner] of [...savers]) if (owner === scope && !await save()) return false;
  return true;
}
/** Native menu owns Cmd+S on macOS / Ctrl+S on Windows. Renderer owns macOS Ctrl+S and Linux Ctrl+S. */
export function saveKeyOwner(event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; isComposing: boolean }, platform: string) {
  if (event.isComposing || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return;
  if (/mac/i.test(platform)) return event.metaKey && !event.ctrlKey ? "native" : event.ctrlKey && !event.metaKey ? "renderer" : undefined;
  if (event.ctrlKey && !event.metaKey) return /win/i.test(platform) ? "native" : "renderer";
}
