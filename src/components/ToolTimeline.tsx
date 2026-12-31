import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FilePenLine,
  FolderOpen,
  Globe,
  KeyRound,
  Loader2,
  Search,
  ShieldAlert,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import type { ToolTimelineItem } from '../shared/types';

interface ToolTimelineProps {
  items: ToolTimelineItem[];
  onApprove?: (approvalId: string, decision: 'approve' | 'deny') => Promise<void>;
}

function formatPayload(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatDuration(ms: number | undefined): string {
  if (typeof ms !== 'number' || Number.isNaN(ms)) return '';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function getToolTargetSummary(toolName: string, args: Record<string, unknown>): string {
  if (!args || typeof args !== 'object') return '';
  if (toolName === 'terminal_session') {
    const action=typeof args.action==='string'?args.action:'';
    const detail=action==='resize'?String(args.rows)+' × '+String(args.cols):action==='write'?(args.submit===false?'input (no Enter): ':'submit: ')+String(args.input??''):'';
    return [action,detail,args.sessionId].filter(x=>typeof x==='string'&&x).join(' · ').slice(0,90);
  }
  if (toolName === 'proc_run') {
    const cmd = typeof args.command === 'string' ? args.command : '';
    const argv = Array.isArray(args.args) ? args.args.map(String).join(' ') : '';
    return `${cmd} ${argv}`.trim().slice(0, 72);
  }
  if (toolName === 'proc_kill') {
    if (typeof args.procId === 'string' && args.procId) return args.procId;
    if (args.pid !== undefined) return `pid ${String(args.pid)}`;
    return '';
  }
  if (toolName === 'ssh_exec') {
    const target = typeof args.target === 'string' ? args.target : '';
    const cmd = typeof args.command === 'string' ? args.command : '';
    return target ? `${target} — ${cmd}`.slice(0, 72) : cmd.slice(0, 72);
  }
  if (toolName === 'http_request' || toolName === 'net_check') {
    const method = typeof args.method === 'string' ? args.method.toUpperCase() : '';
    if (typeof args.url === 'string' && args.url) {
      return `${method ? `${method} ` : ''}${args.url}`.slice(0, 72);
    }
    if (typeof args.host === 'string' && args.host) {
      const port = args.port !== undefined ? `:${String(args.port)}` : '';
      return `${args.host}${port}`.slice(0, 72);
    }
  }
  if (typeof args.path === 'string' && args.path) {
    if (typeof args.pattern === 'string' && args.pattern) {
      return `${args.pattern} in ${args.path}`.slice(0, 72);
    }
    return args.path.slice(0, 72);
  }
  if (typeof args.pattern === 'string' && args.pattern) {
    return args.pattern.slice(0, 72);
  }
  return '';
}

function ToolCategoryIcon({ toolName }: { toolName: string }) {
  const cls = 'h-3.5 w-3.5 text-[var(--text-muted)] shrink-0';
  if (toolName === 'fs_write' || toolName === 'fs_edit') {
    return <FilePenLine className={cls} />;
  }
  if (toolName === 'fs_delete') {
    return <Trash2 className={cls} />;
  }
  if (toolName === 'fs_read') {
    return <FileCode2 className={cls} />;
  }
  if (toolName === 'fs_list') {
    return <FolderOpen className={cls} />;
  }
  if (toolName === 'rg_search' || toolName === 'glob_files') {
    return <Search className={cls} />;
  }
  if (toolName === 'net_check' || toolName === 'http_request' || toolName === 'google_search') {
    return <Globe className={cls} />;
  }
  if (toolName === 'ssh_exec') {
    return <KeyRound className={cls} />;
  }
  return <Terminal className={cls} />;
}

function LiveStreamBlock({
  label,
  content,
  tone,
  isRunning,
  truncated,
}: {
  label: string;
  content: string;
  tone: 'stdout' | 'stderr';
  isRunning: boolean;
  truncated?: boolean;
}) {
  const preRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (isRunning && preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }, [content, isRunning]);

  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2 text-[11px]">
        <span
          className={
            tone === 'stderr'
              ? 'font-medium text-amber-700 dark:text-amber-300'
              : 'font-medium text-[var(--text-muted)]'
          }
        >
          {label}
        </span>
        {truncated && (
          <span className="font-mono text-[10.5px] text-amber-700 dark:text-amber-400">
            Output capped
          </span>
        )}
      </div>
      <pre
        ref={preRef}
        className={`max-h-56 overflow-auto rounded-lg border p-2.5 text-xs font-mono leading-relaxed whitespace-pre-wrap break-words ${
          tone === 'stderr'
            ? 'border-amber-500/30 bg-amber-500/[0.08] text-amber-900 dark:text-amber-200'
            : 'border-[var(--border-subtle)] bg-[var(--bg-code)] text-[var(--text-primary)]'
        }`}
      >
        {content}
      </pre>
    </div>
  );
}

function DiffSnippetBlock({ diff, truncated }: { diff: string; truncated?: boolean }) {
  const lines = diff.split('\n');
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2 text-[11px]">
        <span className="font-medium text-[var(--text-muted)]">Diff</span>
        {truncated && (
          <span className="font-mono text-[10.5px] text-amber-700 dark:text-amber-400">
            Diff truncated
          </span>
        )}
      </div>
      <div className="max-h-60 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] py-1.5 font-mono text-xs leading-relaxed">
        {lines.map((line, i) => {
          let rowClass = 'text-[var(--text-muted)] px-2.5';
          if (line.startsWith('+++') || line.startsWith('---')) {
            rowClass = 'text-[var(--text-primary)] font-medium px-2.5';
          } else if (line.startsWith('@@')) {
            rowClass = 'bg-[var(--accent-soft)] text-[var(--accent-text)] px-2.5';
          } else if (line.startsWith('+')) {
            rowClass = 'bg-emerald-500/12 text-emerald-800 dark:text-emerald-300 px-2.5';
          } else if (line.startsWith('-')) {
            rowClass = 'bg-red-500/12 text-red-800 dark:text-red-300 px-2.5';
          }
          return (
            <div key={i} className={`${rowClass} whitespace-pre-wrap break-words`}>
              {line || ' '}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ToolCallCard({
  item,
  onApprove,
}: {
  item: ToolTimelineItem;
  onApprove?: (approvalId: string, decision: 'approve' | 'deny') => Promise<void>;
}) {
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const [argsOpen, setArgsOpen] = useState<boolean | null>(null);
  const [resultOpen, setResultOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);

  const hasLiveContent = Boolean(item.stdout || item.stderr || item.diff || item.error);
  const isAwaiting = item.status === 'awaiting_approval';
  const isRunning = item.status === 'running';

  // Auto-open while awaiting approval or while running with live output; respect manual toggles
  const isOpen =
    userExpanded !== null
      ? userExpanded
      : isAwaiting || (isRunning && hasLiveContent) || item.status === 'failed';

  const showArgs = argsOpen !== null ? argsOpen : isAwaiting;
  const targetSummary = getToolTargetSummary(item.tool_name, item.args);

  const statusMeta =
    item.status === 'external_approval_pending'
      ? {icon:<ShieldAlert className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0"/>,label:'External approval pending',color:'text-amber-700 dark:text-amber-300'}
      : item.status === 'awaiting_approval'
      ? {
          icon: <ShieldAlert className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />,
          label: 'Approval required',
          color: 'text-amber-700 dark:text-amber-300',
        }
      : item.status === 'running'
        ? {
            icon: <Loader2 className="h-3.5 w-3.5 text-[var(--accent-text)] animate-spin shrink-0" />,
            label: 'Running',
            color: 'text-[var(--accent-text)]',
          }
        : item.status === 'completed'
          ? {
              icon: <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />,
              label: 'Completed',
              color: 'text-emerald-700 dark:text-emerald-300',
            }
          : item.status === 'denied'
            ? {
                icon: <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />,
                label: 'Denied',
                color: 'text-amber-700 dark:text-amber-300',
              }
            : {
                icon: <XCircle className="h-3.5 w-3.5 text-red-600 dark:text-red-400 shrink-0" />,
                label: 'Failed',
                color: 'text-red-700 dark:text-red-300',
              };

  const handleDecision = async (decision: 'approve' | 'deny') => {
    if (!onApprove || !item.approvalId) return;
    setSubmitting(true);
    setApproveError(null);
    try {
      await onApprove(item.approvalId, decision);
    } catch (err) {
      setApproveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const durationText = formatDuration(item.durationMs);
  const showExitCode = typeof item.exitCode === 'number';

  return (
    <div
      className={`rounded-xl border overflow-hidden transition-colors bg-[var(--bg-card)] ${
        isAwaiting
          ? 'border-amber-500/45'
          : item.status === 'failed'
            ? 'border-red-500/35'
            : 'border-[var(--border-default)]'
      }`}
    >
      {/* Card Header */}
      <div className="flex items-center justify-between gap-3 px-3 py-2">
        <button
          type="button"
          onClick={() => setUserExpanded(!isOpen)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
        >
          {isOpen ? (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--text-subtle)] shrink-0" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-[var(--text-subtle)] shrink-0" />
          )}
          <ToolCategoryIcon toolName={item.tool_name} />
          <span className="font-mono font-medium text-[var(--text-primary)] whitespace-nowrap shrink-0">
            {item.tool_name}
          </span>
          {targetSummary && (
            <>
              <span className="text-[var(--text-subtle)] shrink-0" aria-hidden="true">
                ·
              </span>
              <span className="font-mono text-[var(--text-muted)] truncate">{targetSummary}</span>
            </>
          )}
        </button>

        {/* Right status / exit code / duration / inline Approve & Deny */}
        <div className="flex items-center gap-2 text-xs shrink-0">
          {!isAwaiting && (
            <div className="flex items-center gap-2 whitespace-nowrap">
              <span className={`inline-flex items-center gap-1 ${statusMeta.color}`}>
                {statusMeta.icon}
                <span>{statusMeta.label}</span>
              </span>
              {showExitCode && (
                <>
                  <span className="text-[var(--text-subtle)]" aria-hidden="true">
                    ·
                  </span>
                  <span
                    className={`font-mono tabular-nums ${
                      item.exitCode === 0
                        ? 'text-[var(--text-muted)]'
                        : 'text-red-700 dark:text-red-300'
                    }`}
                  >
                    exit {item.exitCode}
                  </span>
                </>
              )}
              {durationText && !isRunning && (
                <>
                  <span className="hidden sm:inline text-[var(--text-subtle)]" aria-hidden="true">
                    ·
                  </span>
                  <span className="hidden sm:inline font-mono tabular-nums text-[var(--text-subtle)]">
                    {durationText}
                  </span>
                </>
              )}
            </div>
          )}

          {isAwaiting && item.approvalId && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleDecision('approve')}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
              >
                <Check className="h-3 w-3" />
                Approve
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleDecision('deny')}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
              >
                <X className="h-3 w-3" />
                Deny
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Expandable Card Body */}
      {isOpen && (
        <div className="border-t border-[var(--border-subtle)] px-3.5 py-3 space-y-3 bg-[var(--bg-card-body)]">
          {/* Unboxed typographic metadata row */}
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-subtle)]">
            <span>{item.server}</span>
            <span aria-hidden="true">·</span>
            <span>Shield: {item.shieldTier}</span>
            <span aria-hidden="true">·</span>
            <span>Risk: {item.riskLevel}</span>
            {item.pid ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">PID {item.pid}</span>
              </>
            ) : null}
            {item.procId ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono">{item.procId}</span>
              </>
            ) : null}
            {showExitCode && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">Exit code {item.exitCode}</span>
              </>
            )}
            {durationText && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">{durationText}</span>
              </>
            )}
          </div>

          {isAwaiting && (
            <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200 flex items-center gap-2">
              <ShieldAlert className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>
                Execution paused by Shield tier <span className="font-mono">{item.shieldTier}</span>. Review arguments below before approving.
              </span>
            </div>
          )}

          {approveError && (
            <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300">
              Approval submission failed: {approveError}
            </div>
          )}

          {/* Collapsible Arguments */}
          <div>
            <button
              type="button"
              onClick={() => setArgsOpen(!showArgs)}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
            >
              {showArgs ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
              <span>Arguments</span>
            </button>
            {showArgs && (
              <pre className="mt-1.5 max-h-44 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 text-xs text-[var(--text-secondary)] font-mono whitespace-pre-wrap break-words">
                {formatPayload(item.args) || '{}'}
              </pre>
            )}
          </div>

          {/* Diff Snippet */}
          {item.diff && <DiffSnippetBlock diff={item.diff} truncated={item.truncated} />}

          {/* Live-tailed stdout */}
          {item.stdout && (
            <LiveStreamBlock
              label={item.tool_name === 'http_request' ? 'Response body' : 'stdout'}
              content={item.stdout}
              tone="stdout"
              isRunning={isRunning}
              truncated={item.truncated}
            />
          )}

          {/* Live-tailed stderr */}
          {item.stderr && (
            <LiveStreamBlock
              label="stderr"
              content={item.stderr}
              tone="stderr"
              isRunning={isRunning}
              truncated={item.truncated}
            />
          )}

          {/* Error summary */}
          {item.error && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-red-700 dark:text-red-400">
                Error
              </div>
              <pre className="max-h-44 overflow-auto rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-xs text-red-800 dark:text-red-300 font-mono whitespace-pre-wrap break-words">
                {item.error}
              </pre>
            </div>
          )}

          {/* Structured Result JSON */}
          {item.output !== undefined && (
            <div>
              {item.stdout || item.diff ? (
                <>
                  <button
                    type="button"
                    onClick={() => setResultOpen((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
                  >
                    {resultOpen ? (
                      <ChevronDown className="h-3 w-3" />
                    ) : (
                      <ChevronRight className="h-3 w-3" />
                    )}
                    <span>Structured result</span>
                  </button>
                  {resultOpen && (
                    <pre className="mt-1.5 max-h-56 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 text-xs text-[var(--text-secondary)] font-mono whitespace-pre-wrap break-words">
                      {formatPayload(item.output)}
                    </pre>
                  )}
                </>
              ) : (
                <>
                  <div className="mb-1 flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-medium text-emerald-700 dark:text-emerald-400">
                      Result
                    </span>
                    {item.truncated && (
                      <span className="font-mono text-[10.5px] text-amber-700 dark:text-amber-400">
                        Output capped
                      </span>
                    )}
                  </div>
                  <pre className="max-h-60 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 text-xs text-[var(--text-primary)] font-mono whitespace-pre-wrap break-words">
                    {formatPayload(item.output)}
                  </pre>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ToolTimeline({ items, onApprove }: ToolTimelineProps) {
  if (!items || items.length === 0) return null;

  return (
    <div className="mb-3 space-y-2">
      {items.map((item) => (
        <ToolCallCard key={item.callId} item={item} onApprove={onApprove} />
      ))}
    </div>
  );
}
