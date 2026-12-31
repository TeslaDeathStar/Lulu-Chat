import {
  AlertCircle,
  AlertTriangle,
  ArrowUp,
  Check,
  CheckCircle2,
  Monitor,
  Moon,
  Sun,
} from 'lucide-react';
import type { AccentSwatch, ResolvedSurface, SurfaceMode } from '../lib/theme';

interface AppearanceSettingsPanelProps {
  surfaceMode: SurfaceMode;
  resolvedSurface: ResolvedSurface;
  accentSwatch: AccentSwatch;
  onChangeSurfaceMode: (mode: SurfaceMode) => void;
  onChangeAccentSwatch: (accent: AccentSwatch) => void;
}

const SURFACE_OPTIONS: Array<{
  id: SurfaceMode;
  label: string;
  description: string;
  icon: typeof Monitor;
}> = [
  {
    id: 'system',
    label: 'System',
    description: 'Automatically follows your operating system light or dark preference.',
    icon: Monitor,
  },
  {
    id: 'obsidian',
    label: 'Obsidian',
    description: 'Deep obsidian canvas and subtle hairline surfaces for low-glare focus.',
    icon: Moon,
  },
  {
    id: 'paper',
    label: 'Paper',
    description: 'Soft warm-paper surfaces with crisp ink contrast for bright environments.',
    icon: Sun,
  },
];

const ACCENT_OPTIONS: Array<{
  id: AccentSwatch;
  label: string;
  description: string;
  obsidianSwatch: string;
  paperSwatch: string;
}> = [
  {
    id: 'violet',
    label: 'Violet',
    description: 'Default subtle violet for buttons, focus rings, send action, and emblem rim.',
    obsidianSwatch: '#8b5cf6',
    paperSwatch: '#6d28d9',
  },
  {
    id: 'rose',
    label: 'Rose',
    description: 'Warm rose-pink accent applied strictly to interactive controls and rim highlights.',
    obsidianSwatch: '#f43f5e',
    paperSwatch: '#be123c',
  },
  {
    id: 'neutral',
    label: 'Neutral',
    description: 'High-contrast monochrome ink and graphite controls with zero chromatic tint.',
    obsidianSwatch: '#f4f4f5',
    paperSwatch: '#18181b',
  },
];

function SurfaceMiniPreview({ mode }: { mode: SurfaceMode }) {
  if (mode === 'system') {
    return (
      <div className="relative h-20 w-full overflow-hidden rounded-lg border border-[var(--border-default)] flex">
        {/* Left half: Obsidian */}
        <div className="flex w-1/2 h-full bg-[#0b0b0e]">
          <div className="w-5 h-full bg-[#101014] border-r border-white/10 p-1 space-y-1">
            <div className="h-1.5 w-3 rounded-sm bg-white/20" />
            <div className="h-1 w-2.5 rounded-sm bg-white/10" />
            <div className="h-1 w-3 rounded-sm bg-white/10" />
          </div>
          <div className="flex-1 flex flex-col justify-between p-2">
            <div className="space-y-1">
              <div className="h-1.5 w-10 rounded-sm bg-white/25" />
              <div className="h-1 w-7 rounded-sm bg-white/10" />
            </div>
            <div className="h-4 w-full rounded-md border border-white/10 bg-[#14141b]" />
          </div>
        </div>
        {/* Right half: Paper */}
        <div className="flex w-1/2 h-full bg-[#f7f6f3] border-l border-zinc-400/30">
          <div className="flex-1 flex flex-col justify-between p-2">
            <div className="space-y-1">
              <div className="h-1.5 w-10 rounded-sm bg-zinc-900/25" />
              <div className="h-1 w-7 rounded-sm bg-zinc-900/12" />
            </div>
            <div className="h-4 w-full rounded-md border border-zinc-900/12 bg-white flex items-center justify-end px-1">
              <div className="h-2.5 w-2.5 rounded-full bg-[var(--accent)]" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  const isDark = mode === 'obsidian';
  return (
    <div
      className={`h-20 w-full overflow-hidden rounded-lg border flex ${
        isDark
          ? 'bg-[#0b0b0e] border-white/10'
          : 'bg-[#f7f6f3] border-zinc-900/12'
      }`}
    >
      <div
        className={`w-10 h-full border-r p-1.5 space-y-1.5 ${
          isDark
            ? 'bg-[#101014] border-white/[0.08]'
            : 'bg-[#efeee9] border-zinc-900/[0.08]'
        }`}
      >
        <div
          className={`h-1.5 w-6 rounded-sm ${isDark ? 'bg-white/25' : 'bg-zinc-900/25'}`}
        />
        <div
          className={`h-1 w-5 rounded-sm ${isDark ? 'bg-white/12' : 'bg-zinc-900/12'}`}
        />
        <div
          className={`h-1 w-6 rounded-sm ${isDark ? 'bg-white/12' : 'bg-zinc-900/12'}`}
        />
      </div>
      <div className="flex-1 flex flex-col justify-between p-2.5">
        <div className="space-y-1.5">
          <div
            className={`h-1.5 w-20 rounded-sm ${isDark ? 'bg-white/22' : 'bg-zinc-900/22'}`}
          />
          <div
            className={`h-1 w-14 rounded-sm ${isDark ? 'bg-white/10' : 'bg-zinc-900/12'}`}
          />
        </div>
        <div
          className={`h-5 w-full rounded-md border px-1.5 flex items-center justify-between ${
            isDark
              ? 'bg-[#14141b] border-white/12'
              : 'bg-white border-zinc-900/12'
          }`}
        >
          <div
            className={`h-1 w-10 rounded-sm ${isDark ? 'bg-white/15' : 'bg-zinc-900/15'}`}
          />
          <div className="h-3 w-3 rounded-full bg-[var(--accent)]" />
        </div>
      </div>
    </div>
  );
}

export function AppearanceSettingsPanel({
  surfaceMode,
  resolvedSurface,
  accentSwatch,
  onChangeSurfaceMode,
  onChangeAccentSwatch,
}: AppearanceSettingsPanelProps) {
  return (
    <section className="space-y-8">
      {/* Surface Mode */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-[var(--text-primary)]">Surface Mode</h2>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              Controls sidebar, canvas, composer, and inline tool-call surfaces. Surfaces stay neutral and are never tinted by your accent swatch.
            </p>
          </div>
          {surfaceMode === 'system' && (
            <span className="font-mono text-[11px] text-[var(--text-subtle)]">
              Resolved: {resolvedSurface === 'obsidian' ? 'Obsidian' : 'Paper'}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
          {SURFACE_OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const selected = surfaceMode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onChangeSurfaceMode(opt.id)}
                className={`group flex flex-col items-start gap-3 rounded-xl border p-3.5 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] ${
                  selected
                    ? 'border-[var(--accent-border)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent-ring)]'
                    : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                }`}
              >
                <SurfaceMiniPreview mode={opt.id} />

                <div className="w-full space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-sm font-medium text-[var(--text-primary)]">
                      <Icon
                        className={`h-3.5 w-3.5 ${
                          selected ? 'text-[var(--accent-text)]' : 'text-[var(--text-subtle)]'
                        }`}
                      />
                      <span>{opt.label}</span>
                    </div>
                    {selected && <Check className="h-4 w-4 text-[var(--accent-text)] shrink-0" />}
                  </div>
                  <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                    {opt.description}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Accent Swatch */}
      <div className="space-y-4 border-t border-[var(--border-subtle)] pt-6">
        <div>
          <h2 className="text-base font-semibold text-[var(--text-primary)]">Accent Swatch</h2>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            Applied strictly to primary buttons, active states, focus rings, the send button, and rim accents.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
          {ACCENT_OPTIONS.map((opt) => {
            const selected = accentSwatch === opt.id;
            const swatchColor =
              resolvedSurface === 'paper' ? opt.paperSwatch : opt.obsidianSwatch;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onChangeAccentSwatch(opt.id)}
                className={`flex flex-col items-start gap-2.5 rounded-xl border p-4 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] ${
                  selected
                    ? 'border-[var(--accent-border)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent-ring)]'
                    : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span
                      className="h-5 w-5 rounded-full border border-[var(--border-strong)] shrink-0"
                      style={{ backgroundColor: swatchColor }}
                      aria-hidden="true"
                    />
                    <span className="text-sm font-medium text-[var(--text-primary)]">
                      {opt.label}
                    </span>
                  </div>
                  {selected && <Check className="h-4 w-4 text-[var(--accent-text)] shrink-0" />}
                </div>
                <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                  {opt.description}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Live Token Preview */}
      <div className="space-y-3 border-t border-[var(--border-subtle)] pt-6">
        <div>
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">
            Controls &amp; Semantic Status Preview
          </h3>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            Verifies accent controls alongside independent semantic indicators for errors, Shield approvals, and live status.
          </p>
        </div>

        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-4 space-y-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              className="rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
            >
              Primary Action
            </button>

            <button
              type="button"
              className="rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--accent-text)] hover:bg-[var(--accent-soft-hover)] transition-colors"
            >
              Active Control
            </button>

            <button
              type="button"
              aria-label="Preview send button"
              className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] transition-colors"
            >
              <ArrowUp className="h-4 w-4" />
            </button>

            <input
              type="text"
              readOnly
              value="Focus ring preview"
              aria-label="Focus ring preview"
              className="w-44 rounded-lg border border-[var(--accent-border)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] ring-2 ring-[var(--accent-ring)] focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-4 border-t border-[var(--border-subtle)] pt-3 text-xs">
            <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="h-3.5 w-3.5" />
              Live / Completed
            </span>
            <span className="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5" />
              Approval Required
            </span>
            <span className="inline-flex items-center gap-1.5 text-red-700 dark:text-red-400">
              <AlertCircle className="h-3.5 w-3.5" />
              Upstream Error
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
