import { useSyncExternalStore } from "react";

export type StudioTheme = "dark" | "light";

const THEME_STORAGE_KEY = "vf:studio-theme";
const THEME_COLOR_BY_MODE: Record<StudioTheme, string> = {
  dark: "#08090a",
  light: "#fafafa",
};
const listeners = new Set<() => void>();

function applyThemeToDocument(theme: StudioTheme): void {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-theme", theme);
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", THEME_COLOR_BY_MODE[theme]);
}

function readStoredTheme(): StudioTheme {
  if (typeof document === "undefined") return "dark";
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "light" || attr === "dark") return attr;
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // 存储受限时退回默认影院碳黑暗场。
  }
  return "dark";
}

let currentTheme: StudioTheme = readStoredTheme();
applyThemeToDocument(currentTheme);

export function setStudioTheme(next: StudioTheme): void {
  currentTheme = next;
  applyThemeToDocument(next);
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // 忽略存储写入限制，内存与 DOM 属性仍即时生效。
  }
  for (const listener of listeners) listener();
}

export function toggleStudioTheme(): void {
  setStudioTheme(currentTheme === "dark" ? "light" : "dark");
}

export function useStudioTheme(): [StudioTheme, () => void] {
  const theme = useSyncExternalStore(
    callback => {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
    () => currentTheme,
    () => "dark" as StudioTheme,
  );
  return [theme, toggleStudioTheme];
}
