import { spawn, spawnSync, type ChildProcess, type StdioOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface WorkerIsolationCapabilities {
  platform: NodeJS.Platform;
  uid: number;
  gid: number;
  nonRoot: boolean;
  activeStrategy: 'bubblewrap_mount_net_seccomp' | 'blocked';
  reason?: string;
}

export interface ScrubbedEnvOptions {
  envAllowlist?: string[];
  sandboxRoot?: string;
  extraEnv?: Record<string, string>;
}
export interface IsolatedSpawnOptions extends ScrubbedEnvOptions {
  cwd?: string;
  stdio?: StdioOptions;
}

const BWRAP = '/usr/bin/bwrap';
const WORKSPACE = '/workspace';
const SAFE_PATH = '/usr/local/bin:/usr/bin:/bin';
const SAFE_BASE_ENV_KEYS = ['LANG', 'LC_ALL', 'TZ', 'TERM'] as const;
const SECRET_ENV_NAME_PATTERN =
  /(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|CREDENTIAL|AUTH_SOCK|IDENTITY_FILE|SESSION_KEY|ACCESS_KEY|CLIENT_SECRET)(?:$|_)/i;
const RESERVED_ENV = /^(?:PATH|HOME|TMP|TMPDIR|TEMP|LULU_ISOLATED_WORKER|BASH_ENV|ENV|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|RUBYOPT|PERL5OPT|LD_.*|DYLD_.*|SSH_.*|AWS_.*|GOOGLE_.*)$/i;
const HARD_BLOCKED_ENV_KEYS = new Set([
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS', 'LULU_SESSION_SECRET', 'LULU_MCP_HEADER_KEY', 'LULU_BOOTSTRAP_TOKEN', 'MCP_SERVERS_JSON', 'DATABASE_URL', 'REDIS_URL',
  'MCP_SERVERS_JSON', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
]);

export function isSecretEnvVarName(name: string): boolean {
  return !name.trim() || HARD_BLOCKED_ENV_KEYS.has(name.trim().toUpperCase()) ||
    SECRET_ENV_NAME_PATTERN.test(name);
}

export function sanitizeEnvAllowlist(raw?: string[]): string[] {
  const out = new Set<string>();
  if (!Array.isArray(raw)) return [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const key = entry.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !isSecretEnvVarName(key) &&
        !RESERVED_ENV.test(key)) out.add(key);
  }
  return [...out];
}

export function buildScrubbedEnv(options: ScrubbedEnvOptions = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: SAFE_PATH,
    HOME: '/tmp/.lulu-worker-home',
    TMPDIR: '/tmp',
    TMP: '/tmp',
    TEMP: '/tmp',
    NO_COLOR: '1',
    LULU_ISOLATED_WORKER: '1',
  };
  for (const key of SAFE_BASE_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const key of sanitizeEnvAllowlist(options.envAllowlist)) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(options.extraEnv ?? {})) {
    if (sanitizeEnvAllowlist([key]).length) env[key] = value;
  }
  return env;
}

function within(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}
function requiredDirectory(raw: string | undefined, label: string): string {
  if (!raw || !path.isAbsolute(raw)) {
    throw new Error(`OS worker blocked: ${label} must be an explicit absolute directory.`);
  }
  const resolved = fs.realpathSync(raw);
  if (resolved === '/' || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`OS worker blocked: invalid ${label} directory.`);
  }
  return resolved;
}

function canonicalPotentialPath(raw: string): string {
  let candidate = path.resolve(raw);
  const suffix: string[] = [];
  while (!fs.existsSync(candidate)) {
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    suffix.unshift(path.basename(candidate));
    candidate = parent;
  }
  return path.join(fs.realpathSync(candidate), ...suffix);
}

// Shared by both isolated command workers and direct built-in filesystem tools.
// Reject both directions, including a SANDBOX_ROOT located inside a custom data dir.
export function assertWorkspaceDataIsolation(workspace: string): void {
  const root = fs.realpathSync(workspace);
  const dataPaths = [
    path.resolve(process.cwd(), '.lulu-data'),
    (process.env.LULU_DATA_DIR ?? '').trim() || path.resolve(process.cwd(), '.lulu-data'),
    (process.env.SSH_CONFIG_PATH ?? '').trim(),
    (process.env.SSH_IDENTITY_FILE ?? '').trim(),
    (process.env.SSH_KNOWN_HOSTS_FILE ?? '').trim(),
    ...['.ssh', '.aws', '.gnupg', '.kube', '.config/lulu'].map((name) => path.join(os.homedir(), name)),
  ].filter(Boolean);
  for (const raw of dataPaths) {
    const protectedPath = canonicalPotentialPath(raw);
    if (within(root, protectedPath) || within(protectedPath, root)) {
      throw new Error('SANDBOX_ROOT overlaps protected service data or identity storage.');
    }
  }
  const appRoot = fs.realpathSync(process.cwd());
  if (within(root, appRoot) || within(appRoot, root)) {
    throw new Error('SANDBOX_ROOT must be separate from the server application.');
  }
}

function mountRecords(): Array<{ mountpoint: string; readOnly: boolean }> {
  // mountinfo escape sequences are octal; decode before comparing with canonical paths.
  return fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').flatMap((row) => {
    const fields = row.split(' ');
    const mountpoint = fields[4]?.replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(parseInt(octal, 8)));
    return mountpoint ? [{ mountpoint, readOnly: fields[5]?.split(',').includes('ro') ?? false }] : [];
  });
}

function mountContains(mountpoint: string, target: string): boolean {
  return mountpoint === '/' || within(mountpoint, target);
}
function mountPointsBelow(root: string): string[] {
  return mountRecords().map(({ mountpoint }) => mountpoint)
    .filter((mountpoint) => mountpoint !== root && within(root, mountpoint));
}

function rootfsHostReadOnly(rootfs: string): boolean {
  const covering = mountRecords().filter(({ mountpoint }) => mountContains(mountpoint, rootfs))
    .sort((a, b) => b.mountpoint.length - a.mountpoint.length);
  return covering.length > 0 && covering[0].readOnly;
}

function validatedMounts(requestedSandbox?: string): { rootfs: string; workspace: string } {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function' ||
      process.getuid() <= 0 || typeof process.getgid !== 'function' || process.getgid() <= 0) {
    throw new Error('OS worker blocked: Linux and a non-root service account are required.');
  }
  const launcher = fs.statSync(BWRAP);
  if (!launcher.isFile() || launcher.uid !== 0 || (launcher.mode & 0o022) !== 0) {
    throw new Error('OS worker blocked: trusted root-owned /usr/bin/bwrap is required.');
  }
  const rootfs = requiredDirectory(process.env.LULU_WORKER_ROOTFS, 'LULU_WORKER_ROOTFS');
  const workspace = requiredDirectory(process.env.SANDBOX_ROOT, 'SANDBOX_ROOT');
  if (requestedSandbox && fs.realpathSync(requestedSandbox) !== workspace) {
    throw new Error('OS worker blocked: requested sandbox differs from administrator-provisioned SANDBOX_ROOT.');
  }
  const rootStat = fs.statSync(rootfs);
  if (rootStat.uid !== 0 || (rootStat.mode & 0o022) !== 0 || !rootfsHostReadOnly(rootfs)) {
    throw new Error('OS worker blocked: rootfs must be root-owned, immutable, and mounted read-only by the host administrator.');
  }
  assertWorkspaceDataIsolation(workspace);
  if (within(rootfs, workspace) || within(workspace, rootfs)) {
    throw new Error('OS worker blocked: rootfs and workspace may not overlap.');
  }
  // Do not bind a source tree, a data directory, or secret path as a worker workspace.
  const protectedPaths = [
    process.cwd(),
    process.env.LULU_DATA_DIR,
    process.env.SSH_CONFIG_PATH,
    process.env.SSH_IDENTITY_FILE,
    process.env.SSH_KNOWN_HOSTS_FILE,
    process.env.HOME,
    '/etc',
    '/var',
    '/usr',
    '/run',
    '/proc',
    '/sys',
    '/dev',
  ].filter((entry): entry is string => Boolean(entry));
  for (const raw of protectedPaths) {
    const absolute = canonicalPotentialPath(raw);
    if (within(workspace, absolute)) {
      throw new Error('OS worker blocked: SANDBOX_ROOT contains a protected server/runtime path.');
    }
  }
  // A recursive bind must not inadvertently include separately mounted host resources.
  if (mountPointsBelow(rootfs).length || mountPointsBelow(workspace).length) {
    throw new Error('OS worker blocked: nested mounts in rootfs or SANDBOX_ROOT are forbidden.');
  }
  for (const p of ['workspace', 'proc', 'dev', 'tmp', 'run', 'home']) {
    const dest = path.join(rootfs, p);
    const st = fs.lstatSync(dest);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error(`OS worker blocked: rootfs must contain real /${p} directory.`);
    }
  }
  return { rootfs, workspace };
}

// Classic Linux seccomp BPF: reject socket and connect (including pathname UNIX sockets),
// io_uring (which can otherwise create/use sockets), and cross-ABI syscall tables.
function seccompProgram(): Buffer {
  const arch = process.arch === 'x64' ? 0xc000003e : process.arch === 'arm64' ? 0xc00000b7 : 0;
  if (!arch) throw new Error('OS worker blocked: unsupported seccomp CPU architecture.');
  const deny = process.arch === 'x64' ? [41, 42, 425, 426, 427] : [198, 203, 425, 426, 427];
  const filters: Array<[number, number, number, number]> = [
    [0x20, 0, 0, 4], // seccomp_data.arch
    [0x15, 1, 0, arch],
    [0x06, 0, 0, 0x80000000], // KILL_PROCESS on mismatched architecture
    [0x20, 0, 0, 0], // syscall number
  ];
  if (process.arch === 'x64') filters.push([0x45, 0, 1, 0x40000000], [0x06, 0, 0, 0x80000000]);
  for (const nr of deny) filters.push([0x15, 0, 1, nr], [0x06, 0, 0, 0x00050001]); // EPERM
  filters.push([0x06, 0, 0, 0x7fff0000]);
  const bytes = Buffer.alloc(filters.length * 8);
  filters.forEach(([code, jt, jf, value], index) => {
    bytes.writeUInt16LE(code, index * 8);
    bytes.writeUInt8(jt, index * 8 + 2);
    bytes.writeUInt8(jf, index * 8 + 3);
    bytes.writeUInt32LE(value >>> 0, index * 8 + 4);
  });
  return bytes;
}

function withSeccompFd<T>(run: (fd: number) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lulu-seccomp-'));
  const filename = path.join(dir, 'filter');
  let fd: number | undefined;
  try {
    fs.writeFileSync(filename, seccompProgram(), { mode: 0o600, flag: 'wx' });
    fd = fs.openSync(filename, 'r');
    return run(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function launchArgs(mounts: ReturnType<typeof validatedMounts>, cwd: string, command: string,
                    args: string[], options: ScrubbedEnvOptions, reportBoundary = false, disposable = false): string[] {
  const env = buildScrubbedEnv(options);
  return [
    '--unshare-all', '--unshare-user', '--disable-userns', '--assert-userns-disabled',
    '--uid', String(process.getuid!()), '--gid', String(process.getgid!()),
    '--cap-drop', 'ALL', '--die-with-parent', '--new-session',
    '--ro-bind', mounts.rootfs, '/',
    '--proc', '/proc', '--dev', '/dev',
    ...(disposable ? ['--size', '16777216'] : []), '--tmpfs', '/tmp',
    ...(disposable ? ['--size', '1048576'] : []), '--tmpfs', '/run',
    ...(disposable ? ['--size', '1048576'] : []), '--tmpfs', '/home',
    '--dir', '/tmp/.lulu-worker-home',
    ...(disposable ? ['--size', '16777216', '--tmpfs', WORKSPACE] : ['--bind', mounts.workspace, WORKSPACE]),
    '--clearenv',
    ...Object.entries(env).flatMap(([key, value]) => value === undefined ? [] : ['--setenv', key, value]),
    '--seccomp', '3',
    ...(reportBoundary ? ['--info-fd', '4'] : []),
    '--chdir', cwd,
    '--', command, ...args,
  ];
}

function workerStdio(stdio?: StdioOptions): Array<'ignore' | 'pipe'> {
  const descriptors = Array.isArray(stdio) ? stdio : ['ignore', 'pipe', 'pipe'];
  if (descriptors.length !== 3 || descriptors.some((d) => d !== 'ignore' && d !== 'pipe')) {
    throw new Error('OS worker blocked: inherited sockets, file descriptors and IPC are forbidden.');
  }
  return descriptors as Array<'ignore' | 'pipe'>;
}

function probe(mounts: ReturnType<typeof validatedMounts>): void {
  // Real execution inside the requested runtime, with the same boundary as subsequent workers.
  const result = withSeccompFd((fd) => spawnSync(BWRAP, launchArgs(mounts, WORKSPACE, '/bin/sh', [
    '-ec',
    'grep -Eq "^NoNewPrivs:[[:space:]]+1$" /proc/self/status && grep -Eq "^CapEff:[[:space:]]+0+$" /proc/self/status && test "$(id -u)" -gt 0 && grep -Eq "^[^ ]+ / [^ ]+ [^ ]*ro([, ]|$)" /proc/mounts',
  ], {}), {
    env: { PATH: SAFE_PATH }, stdio: ['ignore', 'pipe', 'pipe', fd], timeout: 5000, maxBuffer: 4096,
  }));
  if (result.error || result.status !== 0) {
    throw new Error(`OS worker blocked: bubblewrap isolation probe failed (${result.error?.message ?? result.stderr?.toString().trim() ?? result.status}).`);
  }
}

export function getWorkerIsolationCapabilities(): WorkerIsolationCapabilities {
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const gid = typeof process.getgid === 'function' ? process.getgid() : -1;
  try {
    const mounts = validatedMounts();
    probe(mounts);
    return { platform: process.platform, uid, gid, nonRoot: true, activeStrategy: 'bubblewrap_mount_net_seccomp' };
  } catch (err) {
    return { platform: process.platform, uid, gid, nonRoot: uid > 0, activeStrategy: 'blocked', reason: err instanceof Error ? err.message : String(err) };
  }
}

const boundaryReady = new WeakMap<ChildProcess, Promise<void>>();

export function waitForWorkerBoundary(child: ChildProcess): Promise<void> {
  const pending = boundaryReady.get(child);
  if (!pending) return Promise.reject(new Error('No worker boundary status available.'));
  return pending;
}

function trackBoundary(child: ChildProcess): ChildProcess {
  const pending = new Promise<void>((resolve, reject) => {
    const info = child.stdio[4];
    if (!info || !('on' in info)) {
      child.kill('SIGKILL');
      reject(new Error('Worker boundary status pipe unavailable.'));
      return;
    }
    let raw = '';
    let finished = false;
    const finish = (err?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (err) {
        child.kill('SIGKILL');
        reject(err);
      } else resolve();
    };
    const timer = setTimeout(() => finish(new Error('Worker boundary readiness timed out.')), 5000);
    info.on('data', (data: Buffer) => {
      raw += data.toString('utf8');
      if (raw.length > 16384) finish(new Error('Invalid worker boundary status.'));
    });
    info.once('end', () => {
      try {
        const status = JSON.parse(raw);
        if (!Number.isInteger(status['child-pid']) || status['child-pid'] <= 0) {
          throw new Error('Missing child pid');
        }
        finish();
      } catch {
        finish(new Error('Worker exited without valid bubblewrap boundary status.'));
      }
    });
    info.once('error', (err: Error) => finish(err));
    child.once('error', (err) => finish(err));
  });
  // Foreground consumers already wait for close/error; avoid an unhandled rejection if startup failed.
  void pending.catch(() => {});
  boundaryReady.set(child, pending);
  return child;
}

export function spawnIsolatedProcess(command: string, args: string[], options: IsolatedSpawnOptions = {}): ChildProcess {
  if (!command || command.includes('\0') || args.some((value) => value.includes('\0'))) {
    throw new Error('Invalid worker executable or null byte in arguments.');
  }
  const mounts = validatedMounts(options.sandboxRoot);
  probe(mounts);
  const cwdHost = options.cwd ? fs.realpathSync(options.cwd) : mounts.workspace;
  if (!within(mounts.workspace, cwdHost) || !fs.statSync(cwdHost).isDirectory()) {
    throw new Error('OS worker blocked: cwd is outside SANDBOX_ROOT.');
  }
  const cwd = path.posix.join(WORKSPACE, path.relative(mounts.workspace, cwdHost));
  // Commands see only the curated runtime, /workspace, transient pseudo-filesystems and tmpfs.
  // Host absolute paths are never implicitly remapped into the worker.
  return withSeccompFd((fd) => trackBoundary(spawn(BWRAP, launchArgs(mounts, cwd, command, args, options, true), {
    env: { PATH: SAFE_PATH },
    shell: false,
    stdio: [...workerStdio(options.stdio), fd, 'pipe'],
  })));
}

/** Fresh scratch-only worker: never mounts the shared sandbox or live server data. */
export function spawnDisposableTestProcess(): ChildProcess {
  const mounts = validatedMounts();
  probe(mounts);
  return withSeccompFd((fd) => trackBoundary(spawn(BWRAP,
    launchArgs(mounts, WORKSPACE, 'node', ['--input-type=module'], {}, true, true), {
      env: { PATH: SAFE_PATH }, shell: false, stdio: ['pipe', 'pipe', 'pipe', fd, 'pipe'],
    })));
}
