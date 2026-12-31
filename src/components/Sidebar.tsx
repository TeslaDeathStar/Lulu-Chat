import {PRODUCT_NAME,roleLabel} from '../lib/rolePresentation';
import {CapabilityLabel} from './CapabilityLabel';
import type {UserRole} from '../shared/types';
import { useState } from 'react';
import {
  AlertTriangle,
  LogOut,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  Trash2,
} from 'lucide-react';
import type { Conversation } from '../shared/types';
import { LuluEmblem } from './LuluEmblem';
import {AppSwitcher} from './AppSwitcher';

export type NavSection = 'chat' | 'settings';

interface SidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  activeNav: NavSection;
  onSelectNav: (nav: NavSection) => void;
  conversations: Conversation[];
  activeConversationId: string | null;
  onSelectConversation: (id: string) => void;
  onNewChat: () => void;
  onDeleteConversation: (id: string) => void;
  onClearConversations: (mode: 'empty_or_old' | 'all') => void;
  username?: string;
  userRole?:UserRole;
  onSignOut: () => void;
  onWipeAndSignOut: () => Promise<void>;
}

function groupConversations(conversations: Conversation[]) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const sevenDaysAgo = startOfToday - 7 * 24 * 60 * 60 * 1000;

  const today: Conversation[] = [];
  const previous7Days: Conversation[] = [];
  const earlier: Conversation[] = [];

  for (const conv of conversations) {
    const ts = new Date(conv.updatedAt).getTime();
    if (ts >= startOfToday) {
      today.push(conv);
    } else if (ts >= sevenDaysAgo) {
      previous7Days.push(conv);
    } else {
      earlier.push(conv);
    }
  }

  return { today, previous7Days, earlier };
}

export function Sidebar({
  collapsed,
  onToggleCollapse,
  activeNav,
  onSelectNav,
  conversations,
  activeConversationId,
  onSelectConversation,
  onNewChat,
  onDeleteConversation,
  onClearConversations,
  username,
  userRole,
  onSignOut,
  onWipeAndSignOut,
}: SidebarProps) {
  const isAdmin=userRole==='admin';
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmWipe, setConfirmWipe] = useState(false);
  const [wiping, setWiping] = useState(false);
  const groups = groupConversations(conversations);

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const hasEmptyOrOld = conversations.some(
    (c) => c.messages.length === 0 || new Date(c.updatedAt).getTime() < startOfToday
  );

  if (collapsed) {
    return (
      <aside className="lulu-main-collapsed-sidebar flex h-full w-14 shrink-0 flex-col items-center border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] py-3 select-none">
        <button
          type="button"
          onClick={onToggleCollapse}
          title="Expand sidebar"
          aria-label="Expand sidebar"
          className="mb-3 flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors"
        >
          <PanelLeftOpen className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={onNewChat}
          title="New Chat"
          aria-label="New Chat"
          className="mb-2 flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] transition-colors"
        >
          <Plus className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={() => onSelectNav('chat')}
          title="Chat"
          aria-label="Chat"
          className={`flex h-9 w-9 items-center justify-center rounded-lg transition-colors ${
            activeNav === 'chat'
              ? 'bg-[var(--bg-surface-active)] text-[var(--accent-text)]'
              : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
          }`}
        >
          <MessageSquare className="h-4 w-4" />
        </button>

        {/* Bottom-anchored User avatar + Settings */}
        <div className="mt-auto flex flex-col items-center gap-2 pt-3 border-t border-[var(--border-subtle)] w-full">
          <div title={(username||'Account')+' · '+roleLabel(userRole)} className="flex items-center justify-center">
            <LuluEmblem size="sm" />
          </div>
          <button
            type="button"
            onClick={() => onSelectNav('settings')}
            title="Settings"
            aria-label="Settings"
            className={`flex h-9 w-9 items-center justify-center rounded-lg transition-colors ${
              activeNav === 'settings'
                ? 'bg-[var(--bg-surface-active)] text-[var(--accent-text)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Settings className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={onSignOut}
            title="Sign out"
            aria-label="Sign out"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-subtle)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors"
          >
            <LogOut className="h-3.5 w-3.5" />
          </button>
        </div>
      </aside>
    );
  }

  const renderGroup = (label: string, items: Conversation[]) => {
    if (items.length === 0) return null;
    return (
      <div className="mb-4">
        <div className="px-2 pb-1.5 text-[11px] font-medium text-[var(--text-subtle)]">{label}</div>
        <div className="space-y-0.5">
          {items.map((conv) => {
            const isActive = activeNav === 'chat' && conv.id === activeConversationId;
            return (
              <div
                key={conv.id}
                className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 transition-colors ${
                  isActive
                    ? 'bg-[var(--bg-surface-active)] text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    onSelectNav('chat');
                    onSelectConversation(conv.id);
                  }}
                  className="min-w-0 flex-1 truncate text-left text-[13px]"
                >
                  {conv.title || 'Untitled thread'}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteConversation(conv.id);
                  }}
                  title="Remove conversation"
                  aria-label={`Remove ${conv.title || 'conversation'}`}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-subtle)] hover:bg-[var(--bg-surface-active)] hover:text-red-600 dark:hover:text-red-400 transition-all"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <aside className="lulu-main-expanded-sidebar flex h-full w-60 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] select-none">
      {/* Slim Brand Header */}
      <div className="flex items-center justify-between gap-2 px-3.5 pt-3.5 pb-2.5">
        <AppSwitcher activeId="lulu" label={PRODUCT_NAME} brand={<LuluEmblem size="sm"/>}/>

        <button
          type="button"
          onClick={onToggleCollapse}
          title="Collapse sidebar"
          aria-label="Collapse sidebar"
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-subtle)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors shrink-0"
        >
          <PanelLeftClose className="h-4 w-4" />
        </button>
      </div>

      {/* Primary New Chat + Chat Workspace Action */}
      <div className="px-3 pb-3 space-y-1.5">
        <button
          type="button"
          onClick={() => {
            onSelectNav('chat');
            onNewChat();
          }}
          className="flex w-full items-center justify-between gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-[13px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] transition-colors whitespace-nowrap focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
        >
          <span className="inline-flex items-center gap-2">
            <Plus className="h-3.5 w-3.5 text-[var(--accent-text)] shrink-0" />
            New chat
          </span>
        </button>

        <button
          type="button"
          onClick={() => onSelectNav('chat')}
          className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium transition-colors whitespace-nowrap ${
            activeNav === 'chat'
              ? 'bg-[var(--bg-surface-active)] text-[var(--text-primary)]'
              : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
          }`}
        >
          <MessageSquare
            className={`h-3.5 w-3.5 shrink-0 ${
              activeNav === 'chat' ? 'text-[var(--accent-text)]' : 'text-[var(--text-subtle)]'
            }`}
          />
          <span>Chat</span>
        </button>
      </div>

      <div className="mx-3 border-t border-[var(--border-subtle)]" />

      {/* History Header & Clear / Prune Control */}
      <div className="flex items-center justify-between gap-2 px-3.5 pt-3 pb-1">
        <span className="text-[11px] font-medium text-[var(--text-subtle)]">History</span>
        {conversations.length > 0 && !confirmClear && (
          <button
            type="button"
            onClick={() => setConfirmClear(true)}
            className="text-[11px] text-[var(--text-subtle)] hover:text-[var(--text-primary)] transition-colors whitespace-nowrap"
          >
            {hasEmptyOrOld ? 'Clean up' : 'Clear'}
          </button>
        )}
      </div>

      {confirmClear && conversations.length > 0 && (
        <div className="mx-3 mb-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-2 space-y-1.5">
          <div className="text-[11px] text-[var(--text-secondary)]">Remove threads from server?</div>
          <div className="flex flex-wrap items-center gap-1.5">
            {hasEmptyOrOld && (
              <button
                type="button"
                onClick={() => {
                  onClearConversations('empty_or_old');
                  setConfirmClear(false);
                }}
                className="rounded-md bg-[var(--bg-chip)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-chip-hover)] transition-colors whitespace-nowrap"
              >
                Empty &amp; older
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                onClearConversations('all');
                setConfirmClear(false);
              }}
              className="rounded-md bg-red-500/15 px-2 py-1 text-[11px] font-medium text-red-700 dark:text-red-200 hover:bg-red-500/25 transition-colors whitespace-nowrap"
            >
              Clear all
            </button>
            <button
              type="button"
              onClick={() => setConfirmClear(false)}
              className="ml-auto text-[11px] text-[var(--text-subtle)] hover:text-[var(--text-primary)] px-1"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Conversation History List */}
      <div className="flex-1 overflow-y-auto px-2.5 pt-1 pb-3">
        {conversations.length === 0 ? (
          <div className="px-2 pt-1">
            <div className="pb-1 text-[11px] font-medium text-[var(--text-subtle)]">Today</div>
            <p className="text-xs text-[var(--text-subtle)]">No conversations yet.</p>
          </div>
        ) : (
          <>
            {groups.today.length > 0 && renderGroup('Today', groups.today)}
            {renderGroup('Previous 7 Days', groups.previous7Days)}
            {renderGroup('Earlier', groups.earlier)}
          </>
        )}
      </div>

      {/* Bottom-Anchored User Row + Settings Directly Beneath */}
      <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar-footer)] p-2.5 space-y-1">
        {isAdmin&&confirmWipe && (
          <div className="mb-1.5 rounded-lg border border-red-500/35 bg-red-500/10 p-2.5 space-y-2">
            <div className="flex items-start gap-1.5 text-[11px] leading-snug text-red-800 dark:text-red-200">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400 mt-0.5" />
              <span>Clear only your saved chat history and sign out?</span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={wiping}
                onClick={() => {
                  setWiping(true);
                  void onWipeAndSignOut().finally(() => {
                    setWiping(false);
                    setConfirmWipe(false);
                  });
                }}
                className="rounded-md bg-red-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-red-500 disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                {wiping ? 'Wiping...' : 'Confirm wipe'}
              </button>
              <button
                type="button"
                disabled={wiping}
                onClick={() => setConfirmWipe(false)}
                className="ml-auto text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] px-1"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        <div className="flex items-center gap-2 rounded-lg px-2 py-1.5">
          <LuluEmblem size="sm" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-medium text-[var(--text-primary)]">
              {username || 'Account'}
            </div>
            <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-subtle)]">
              <span className="truncate">{roleLabel(userRole)}</span>
              {isAdmin&&<><span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => setConfirmWipe((v) => !v)}
                className="text-[var(--text-subtle)] hover:text-red-600 dark:hover:text-red-300 transition-colors whitespace-nowrap"
              >
                Clear &amp; exit
              </button><CapabilityLabel level="admin"/></>}
            </div>
          </div>
          <button
            type="button"
            onClick={onSignOut}
            title="Sign out"
            aria-label="Sign out"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-subtle)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors"
          >
            <LogOut className="h-3.5 w-3.5" />
          </button>
        </div>

        <button
          type="button"
          onClick={() => onSelectNav('settings')}
          className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors whitespace-nowrap ${
            activeNav === 'settings'
              ? 'bg-[var(--bg-surface-active)] text-[var(--text-primary)]'
              : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
          }`}
        >
          <Settings
            className={`h-4 w-4 shrink-0 ${
              activeNav === 'settings' ? 'text-[var(--accent-text)]' : 'text-[var(--text-subtle)]'
            }`}
          />
          <span>Settings</span>
        </button>
      </div>
    </aside>
  );
}
