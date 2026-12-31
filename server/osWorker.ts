import { spawn, spawnSync, type ChildProcess, type StdioOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface WorkerIsolationCapabilities {
  platform: NodeJS.Platform;
  uid: number;
  gid: number;
  nonRoot: boolean;
  setprivAvailable: boolean;
  setprivCapsDropAvailable: boolean;
  unsharePivotRoNet: boolean;
  unshareUserPidIpcUts: boolean;
  unshareUserPid: boolean;
  unshareKillChild: boolean;
  readOnlyRootfs: boolean;
  capsDropped: boolean;
  networkIsolated: boolean;
  activeStrategy:
    | 'unshare_pivot_ro_net+setpriv_caps_drop'
    | 'unshare_user_pid_ipc_uts+setpriv_caps_drop'
    | 'unshare_user_pid_ipc_uts+setpriv'
    | 'unshare_user_pid+setpriv'
    | 'unshare_user_pid'
    | 'setpriv_no_new_privs'
    | 'non_root_scrubbed';
}

export interface ScrubbedEnvOptions {
  /** Explicit per-server or per-tool allowlisted env var names to forward from process.env (secrets are ALWAYS blocked). */
  envAllowlist?: string[];
  /** Sandbox root directory used to place isolated worker HOME and TMPDIR. */
  sandboxRoot?: string;
  /** Additional non-secret literal env pairs set by the server (e.g., NO_COLOR=1). */
  extraEnv?: Record<string, string>;
}

export interface IsolatedSpawnOptions {
  cwd?: string;
  stdio?: StdioOptions;
  envAllowlist?: string[];
  sandboxRoot?: string;
  extraEnv?: Record<string, string>;
  /** Isolate PID/User/IPC/UTS/Mount namespaces when supported by host kernel (default: true). */
  useNamespaces?: boolean;
  /** Isolate network namespace (`--net`, zero external egress) when supported (default: true). Set false only for network-egress helpers like ssh_exec. */
  isolateNetwork?: boolean;
  /** Optional explicit host file paths to bind-mount READ-ONLY inside the pivoted rootfs (e.g. SSH_CONFIG_PATH, SSH_IDENTITY_FILE). */
  readOnlyBindPaths?: string[];
}

const SAFE_BASE_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TERM'] as const;

const HARD_BLOCKED_ENV_KEYS = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'SSH_IDENTITY_FILE',
  'SSH_CONFIG_PATH',
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'LULU_SESSION_SECRET', 'LULU_MCP_HEADER_KEY', 'LULU_BOOTSTRAP_TOKEN', 'MCP_SERVERS_JSON',
  'DATABASE_URL',
  'REDIS_URL',
  // Block runtime loader / code-injection variables
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'BASH_ENV',
  'ENV',
  'PYTHONSTARTUP',
  'PERL5OPT',
  'RUBYOPT',
]);

const SECRET_ENV_NAME_PATTERN =
  /(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|CREDENTIAL|AUTH_SOCK|IDENTITY_FILE|SESSION_KEY|ACCESS_KEY|CLIENT_SECRET)(?:$|_)/i;

export function isSecretEnvVarName(name: string): boolean {
  const upper = name.trim().toUpperCase();
  if (!upper) return true;
  if (HARD_BLOCKED_ENV_KEYS.has(upper)) return true;
  return SECRET_ENV_NAME_PATTERN.test(upper);
}

/**
 * Sanitizes a user-supplied envAllowlist (e.g. for a stdio MCP server):
 * strips invalid names and removes any secret-pattern or loader-injection env names so secrets
 * like GEMINI_API_KEY, OPENAI_API_KEY, or SSH keys can NEVER be inherited.
 */
export function sanitizeEnvAllowlist(raw?: string[]): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const key = item.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (isSecretEnvVarName(key)) continue;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

function ensureIsolatedWorkerDirs(sandboxRoot?: string): {
  sandboxAbs: string;
  homeDir: string;
  tmpDir: string;
  rootfsMountPoint: string;
} {
  const sandboxAbs = sandboxRoot
    ? path.resolve(sandboxRoot)
    : path.join(os.tmpdir(), 'lulu-isolated-worker');
  const workerBase = path.join(sandboxAbs, '.lulu-worker');
  const homeDir = path.join(workerBase, 'home');
  const tmpDir = path.join(workerBase, 'tmp');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  // Fixed reusable empty mountpoint outside sandboxRoot (never mutated on host because mounts stay in child mountns)
  const rootfsMountPoint = path.join(os.tmpdir(), `lulu-worker-mnt-${process.getuid?.() ?? 'u'}`);
  fs.mkdirSync(rootfsMountPoint, { recursive: true, mode: 0o700 });

  return { sandboxAbs, homeDir, tmpDir, rootfsMountPoint };
}

/**
 * Builds a strictly scrubbed child environment with:
 * - Minimal safe base keys (PATH, LANG, LC_ALL, TZ, TERM)
 * - Isolated HOME and TMPDIR inside sandbox worker dir (never host ~/.ssh or ~/.aws)
 * - Only explicitly allowlisted non-secret keys from process.env
 * - Zero inheritance of GEMINI_API_KEY, OPENAI_API_KEY, SSH keys, NODE_OPTIONS, or other parent secrets
 */
export function buildScrubbedEnv(options: ScrubbedEnvOptions = {}): NodeJS.ProcessEnv {
  const { homeDir, tmpDir } = ensureIsolatedWorkerDirs(options.sandboxRoot);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: homeDir,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    NO_COLOR: '1',
    LULU_ISOLATED_WORKER: '1',
  };

  for (const key of SAFE_BASE_ENV_KEYS) {
    if (key === 'PATH') continue;
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }

  const safeAllowlist = sanitizeEnvAllowlist(options.envAllowlist);
  for (const key of safeAllowlist) {
    const val = process.env[key];
    if (typeof val === 'string') {
      env[key] = val;
    }
  }

  if (options.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      if (isSecretEnvVarName(k)) continue;
      if (typeof v === 'string') {
        env[k] = v;
      }
    }
  }

  return env;
}

/**
 * POSIX shell bootstrap executed INSIDE the child's private user/mount/PID/IPC/UTS/(net) namespace:
 * 1. Constructs a minimal tmpfs rootfs with read-only system mounts (/usr, /etc, /lib*, /bin, /sbin, /opt).
 * 2. Mounts a fresh private tmpfs on /tmp and /run and fresh /proc.
 * 3. Bind-mounts ONLY SANDBOX_ROOT read-write at /workspace and at its real path (hiding host /app, .env, .lulu-data, /home, /root).
 * 4. Optionally bind-mounts explicitly allowed read-only host files (e.g. SSH key/config for ssh_exec only).
 * 5. Remounts the new root read-only, runs pivot_root, unmounts the host root completely.
 * 6. Execs `setpriv --no-new-privs --inh-caps=-all --bounding-set=-all` to drop ALL capabilities before running the target command.
 */
const PIVOT_ROOT_BOOTSTRAP_SH = `
set -e
MNT="$1"
SB="$2"
TARGET_CWD="$3"
RO_BINDS="$4"
shift 4

mount --make-rprivate /
mount -t tmpfs -o size=16M,nosuid,nodev tmpfs "$MNT"

for d in usr bin sbin lib lib32 lib64 libx32 etc opt; do
  if [ -L "/$d" ]; then
    ln -s "$(readlink "/$d")" "$MNT/$d"
  elif [ -d "/$d" ]; then
    mkdir -p "$MNT/$d"
    mount --rbind "/$d" "$MNT/$d"
    mount -o remount,ro,bind "$MNT/$d" 2>/dev/null || true
  fi
done

mkdir -p "$MNT/dev" "$MNT/proc" "$MNT/sys" "$MNT/tmp" "$MNT/run" "$MNT/workspace" "$MNT/.oldroot"
mount --rbind /dev "$MNT/dev"
mount -t proc proc "$MNT/proc" 2>/dev/null || mount --rbind /proc "$MNT/proc"
mount --rbind /sys "$MNT/sys"
mount -o remount,ro,bind "$MNT/sys" 2>/dev/null || true

mount -t tmpfs -o size=64M,nosuid,nodev tmpfs "$MNT/tmp"
mount -t tmpfs -o size=16M,nosuid,nodev tmpfs "$MNT/run"

mount --bind "$SB" "$MNT/workspace"
if [ "$SB" != "/workspace" ]; then
  mkdir -p "$MNT$SB"
  mount --bind "$SB" "$MNT$SB"
fi

if [ -n "$RO_BINDS" ]; then
  OLD_IFS="$IFS"
  IFS=":"
  for p in $RO_BINDS; do
    if [ -f "$p" ]; then
      mkdir -p "$MNT$(dirname "$p")"
      touch "$MNT$p"
      mount --bind "$p" "$MNT$p"
      mount -o remount,ro,bind "$MNT$p" 2>/dev/null || true
    elif [ -d "$p" ]; then
      mkdir -p "$MNT$p"
      mount --rbind "$p" "$MNT$p"
      mount -o remount,ro,bind "$MNT$p" 2>/dev/null || true
    fi
  done
  IFS="$OLD_IFS"
fi

mount -o remount,ro "$MNT" 2>/dev/null || true

cd "$MNT"
pivot_root . .oldroot
umount -l /.oldroot
rmdir /.oldroot 2>/dev/null || true

if [ -d "$TARGET_CWD" ]; then
  cd "$TARGET_CWD"
else
  cd /workspace
fi

exec setpriv --no-new-privs --inh-caps=-all --bounding-set=-all -- "$@"
`.trim();

function probeCommand(cmd: string, args: string[], env?: NodeJS.ProcessEnv): boolean {
  try {
    const res = spawnSync(cmd, args, {
      stdio: 'ignore',
      timeout: 4000,
      env: env ?? { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

let cachedCapabilities: WorkerIsolationCapabilities | null = null;

export function getWorkerIsolationCapabilities(): WorkerIsolationCapabilities {
  if (cachedCapabilities) return cachedCapabilities;

  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const gid = typeof process.getgid === 'function' ? process.getgid() : -1;
  const configuredWorkerUid = Number(process.env.LULU_WORKER_UID ?? '');
  const nonRoot = uid > 0 || (uid === 0 && Number.isInteger(configuredWorkerUid) && configuredWorkerUid > 0);

  let setprivAvailable = false;
  let setprivCapsDropAvailable = false;
  let unsharePivotRoNet = false;
  let unshareUserPidIpcUts = false;
  let unshareUserPid = false;
  let unshareKillChild = false;

  if (process.platform === 'linux') {
    setprivAvailable = probeCommand('setpriv', ['--no-new-privs', 'true']);
    setprivCapsDropAvailable = probeCommand('setpriv', [
      '--no-new-privs',
      '--inh-caps=-all',
      '--bounding-set=-all',
      '--',
      'true',
    ]);

    if (setprivCapsDropAvailable && uid > 0) {
      const probeSb = fs.mkdtempSync(path.join(os.tmpdir(), 'lulu-cap-probe-'));
      const { rootfsMountPoint } = ensureIsolatedWorkerDirs(probeSb);
      try {
        unsharePivotRoNet = probeCommand('unshare', [
          '--user',
          '--pid',
          '--fork',
          '--ipc',
          '--uts',
          '--mount',
          '--net',
          '--map-root-user',
          'sh',
          '-c',
          PIVOT_ROOT_BOOTSTRAP_SH,
          '--',
          rootfsMountPoint,
          probeSb,
          probeSb,
          '',
          'true',
        ]);
      } finally {
        fs.rmSync(probeSb, { recursive: true, force: true });
      }
    }

    if (setprivAvailable) {
      unshareUserPidIpcUts = probeCommand('unshare', [
        '--user',
        '--pid',
        '--fork',
        '--ipc',
        '--uts',
        '--map-current-user',
        'setpriv',
        '--no-new-privs',
        'true',
      ]);
      unshareKillChild = probeCommand('unshare', [
        '--user',
        '--pid',
        '--fork',
        '--ipc',
        '--uts',
        '--map-current-user',
        '--kill-child',
        'setpriv',
        '--no-new-privs',
        'true',
      ]);
    }
    if (!unshareUserPidIpcUts) {
      unshareUserPid = probeCommand('unshare', [
        '--user',
        '--pid',
        '--fork',
        '--map-current-user',
        'true',
      ]);
    }
  }

  let activeStrategy: WorkerIsolationCapabilities['activeStrategy'] = 'non_root_scrubbed';
  if (unsharePivotRoNet) {
    activeStrategy = 'unshare_pivot_ro_net+setpriv_caps_drop';
  } else if (unshareUserPidIpcUts && setprivCapsDropAvailable) {
    activeStrategy = 'unshare_user_pid_ipc_uts+setpriv_caps_drop';
  } else if (unshareUserPidIpcUts && setprivAvailable) {
    activeStrategy = 'unshare_user_pid_ipc_uts+setpriv';
  } else if (unshareUserPid && setprivAvailable) {
    activeStrategy = 'unshare_user_pid+setpriv';
  } else if (unshareUserPid) {
    activeStrategy = 'unshare_user_pid';
  } else if (setprivAvailable) {
    activeStrategy = 'setpriv_no_new_privs';
  }

  cachedCapabilities = {
    platform: process.platform,
    uid,
    gid,
    nonRoot,
    setprivAvailable,
    setprivCapsDropAvailable,
    unsharePivotRoNet,
    unshareUserPidIpcUts,
    unshareUserPid,
    unshareKillChild,
    readOnlyRootfs: unsharePivotRoNet,
    capsDropped: setprivCapsDropAvailable,
    networkIsolated: unsharePivotRoNet,
    activeStrategy,
  };
  return cachedCapabilities;
}

export function isStrictLegacyWorkerReady():boolean{
  const caps=getWorkerIsolationCapabilities();
  return (process.env.LULU_ISOLATION_MODE??'strict').trim().toLowerCase()==='strict'&&caps.uid>0&&caps.unsharePivotRoNet&&caps.setprivCapsDropAvailable;
}

/**
 * Spawns a child command inside a real OS-isolated, non-root worker with a scrubbed environment:
 * - Enforces non-root host execution (refuses UID 0 unless LULU_WORKER_UID > 0 drop is configured)
 * - Uses Linux user/PID/IPC/UTS/mount/(net) namespaces + read-only pivoted rootfs scoped to SANDBOX_ROOT
 *   + `setpriv --no-new-privs --inh-caps=-all --bounding-set=-all` when supported
 * - Uses `shell: false` strictly for the target command (target executable and args are passed via POSIX `$@`)
 * - Uses scrubbed env with isolated HOME/TMPDIR and per-server non-secret allowlist only
 */
export function spawnIsolatedProcess(
  command: string,
  args: string[],
  options: IsolatedSpawnOptions = {}
): ChildProcess {
  if (!command || command.includes('\0')) {
    throw new Error('Invalid worker executable command.');
  }

  const caps = getWorkerIsolationCapabilities();

  // Enforce non-root host floor
  const configuredUid = Number(process.env.LULU_WORKER_UID ?? '');
  const configuredGid = Number(process.env.LULU_WORKER_GID ?? '');
  const mustDropFromRoot = caps.uid === 0;
  if (mustDropFromRoot && (!Number.isInteger(configuredUid) || configuredUid <= 0)) {
    throw new Error(
      'EACCES: Refusing to execute worker process as root (UID 0). Run server as non-root or configure LULU_WORKER_UID.'
    );
  }

  // A public-distributable worker must not fall back to an unrestricted host process.
  if ((process.env.LULU_ISOLATION_MODE??'strict').trim().toLowerCase()!=='strict'||
      !caps.unsharePivotRoNet||!caps.setprivCapsDropAvailable||mustDropFromRoot||options.useNamespaces===false) {
    throw new Error('Strict read-only rootfs and dropped-capability Linux worker isolation is required.');
  }

  const { sandboxAbs, rootfsMountPoint } = ensureIsolatedWorkerDirs(options.sandboxRoot);
  const scrubbedEnv = buildScrubbedEnv({
    envAllowlist: options.envAllowlist,
    sandboxRoot: sandboxAbs,
    extraEnv: options.extraEnv,
  });

  const useNamespaces = true;
  const isolateNetwork = options.isolateNetwork !== false;
  const targetCwd = options.cwd ? path.resolve(options.cwd) : sandboxAbs;

  const cleanRoBinds = (options.readOnlyBindPaths ?? [])
    .map((p) => path.resolve(p))
    .filter((p) => !p.includes(':') && !p.includes('\0') && fs.existsSync(p));

  let finalCmd = command;
  let finalArgs = [...args];

  if (process.platform === 'linux') {
    if (useNamespaces && !mustDropFromRoot && caps.unsharePivotRoNet) {
      const unshareArgs = [
        '--user',
        '--pid',
        '--fork',
        '--ipc',
        '--uts',
        '--mount',
        '--map-root-user',
      ];
      if (isolateNetwork) {
        unshareArgs.push('--net');
      }
      if (caps.unshareKillChild) {
        unshareArgs.push('--kill-child');
      }
      finalCmd = 'unshare';
      finalArgs = [
        ...unshareArgs,
        'sh',
        '-c',
        PIVOT_ROOT_BOOTSTRAP_SH,
        '--',
        rootfsMountPoint,
        sandboxAbs,
        targetCwd,
        cleanRoBinds.join(':'),
        command,
        ...args,
      ];
    } else {
      const setprivPrefix: string[] = [];
      if (caps.setprivAvailable) {
        setprivPrefix.push('setpriv', '--no-new-privs');
        if (caps.setprivCapsDropAvailable) {
          setprivPrefix.push('--inh-caps=-all', '--bounding-set=-all');
        }
        if (mustDropFromRoot) {
          const dropGid =
            Number.isInteger(configuredGid) && configuredGid > 0 ? configuredGid : configuredUid;
          setprivPrefix.push(
            '--reuid',
            String(configuredUid),
            '--regid',
            String(dropGid),
            '--clear-groups'
          );
        }
        setprivPrefix.push('--');
      }

      if (useNamespaces && !mustDropFromRoot && caps.unshareUserPidIpcUts && caps.setprivAvailable) {
        const unshareArgs = ['--user', '--pid', '--fork', '--ipc', '--uts', '--map-current-user'];
        if (isolateNetwork) {
          unshareArgs.push('--net');
        }
        if (caps.unshareKillChild) {
          unshareArgs.push('--kill-child');
        }
        finalCmd = 'unshare';
        finalArgs = [...unshareArgs, ...setprivPrefix, command, ...args];
      } else if (useNamespaces && !mustDropFromRoot && caps.unshareUserPid) {
        finalCmd = 'unshare';
        finalArgs = [
          '--user',
          '--pid',
          '--fork',
          '--map-current-user',
          ...setprivPrefix,
          command,
          ...args,
        ];
      } else if (setprivPrefix.length > 0) {
        finalCmd = setprivPrefix[0];
        finalArgs = [...setprivPrefix.slice(1), command, ...args];
      }
    }
  }

  return spawn(finalCmd, finalArgs, {
    cwd: targetCwd,
    env: scrubbedEnv,
    shell: false,
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
  });
}
