import { useSyncExternalStore } from "react";

const phoneQuery = "(width < 48rem)";
function isPhone() {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.(phoneQuery).matches);
}
function subscribe(onChange: () => void) {
  const media = typeof window === "undefined" ? undefined : window.matchMedia?.(phoneQuery);
  media?.addEventListener("change", onChange);
  return () => media?.removeEventListener("change", onChange);
}

export function usePhoneLayout() {
  return useSyncExternalStore(subscribe, isPhone, () => false);
}
