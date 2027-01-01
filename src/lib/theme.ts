import { useCallback, useEffect, useState } from 'react';

export type SurfaceMode = 'system' | 'obsidian' | 'paper';
export type ResolvedSurface = 'obsidian' | 'paper';
export type AccentSwatch = 'violet' | 'rose' | 'neutral';

export interface AppearancePrefs {
  surfaceMode: SurfaceMode;
  accentSwatch: AccentSwatch;
}

const STORAGE_KEY = 'lulu.appearance';

export const DEFAULT_APPEARANCE: AppearancePrefs = {
  surfaceMode: 'obsidian',
  accentSwatch: 'violet',
};

function isSurfaceMode(v: unknown): v is SurfaceMode {
  return v === 'system' || v === 'obsidian' || v === 'paper';
}

function isAccentSwatch(v: unknown): v is AccentSwatch {
  return v === 'violet' || v === 'rose' || v === 'neutral';
}

export function loadAppearancePrefs(): AppearancePrefs {
  if (typeof window === 'undefined') return DEFAULT_APPEARANCE;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_APPEARANCE;
    const parsed = JSON.parse(raw) as Partial<AppearancePrefs>;
    return {
      surfaceMode: isSurfaceMode(parsed.surfaceMode) ? parsed.surfaceMode : DEFAULT_APPEARANCE.surfaceMode,
      accentSwatch: isAccentSwatch(parsed.accentSwatch) ? parsed.accentSwatch : DEFAULT_APPEARANCE.accentSwatch,
    };
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

export function saveAppearancePrefs(prefs: AppearancePrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function getSystemSurface(): ResolvedSurface {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'obsidian';
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'obsidian' : 'paper';
}

export function resolveSurface(mode: SurfaceMode): ResolvedSurface {
  return mode === 'system' ? getSystemSurface() : mode;
}

export function applyAppearanceToDom(prefs: AppearancePrefs): ResolvedSurface {
  const resolved = resolveSurface(prefs.surfaceMode);
  if (typeof document === 'undefined') return resolved;

  const root = document.documentElement;
  root.dataset.surface = resolved;
  root.dataset.accent = prefs.accentSwatch;
  root.classList.toggle('dark', resolved === 'obsidian');
  root.style.colorScheme = resolved === 'obsidian' ? 'dark' : 'light';

  const metaTheme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.content = resolved === 'obsidian' ? '#181818' : '#F7F6F3';
  }

  return resolved;
}

export function initAppearanceOnBoot(): void {
  const prefs = loadAppearancePrefs();
  applyAppearanceToDom(prefs);
}

export function useAppearance() {
  const [prefs, setPrefs] = useState<AppearancePrefs>(() => loadAppearancePrefs());
  const [resolvedSurface, setResolvedSurface] = useState<ResolvedSurface>(() =>
    resolveSurface(loadAppearancePrefs().surfaceMode)
  );

  useEffect(() => {
    const resolved = applyAppearanceToDom(prefs);
    setResolvedSurface(resolved);
    saveAppearancePrefs(prefs);
  }, [prefs]);

  useEffect(() => {
    if (prefs.surfaceMode !== 'system' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = () => {
      const resolved = applyAppearanceToDom(prefs);
      setResolvedSurface(resolved);
    };
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, [prefs]);

  const setSurfaceMode = useCallback((surfaceMode: SurfaceMode) => {
    setPrefs((prev) => ({ ...prev, surfaceMode }));
  }, []);

  const setAccentSwatch = useCallback((accentSwatch: AccentSwatch) => {
    setPrefs((prev) => ({ ...prev, accentSwatch }));
  }, []);

  return {
    surfaceMode: prefs.surfaceMode,
    accentSwatch: prefs.accentSwatch,
    resolvedSurface,
    setSurfaceMode,
    setAccentSwatch,
  };
}
