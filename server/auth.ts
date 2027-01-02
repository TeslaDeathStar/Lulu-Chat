import { argon2idAsync } from '@noble/hashes/argon2.js';
import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import fs from 'fs';
import type { IncomingMessage } from 'http';
import path from 'path';
import type {
  AuthStatus,
  IdleTimeoutMinutes,
  UserAccountSummary,
  UserRole,
} from '../src/shared/types.ts';
import { auditLog } from './audit.ts';

function getAuthDataDir(): string {
  const override = (process.env.LULU_DATA_DIR ?? '').trim();
  return override ? path.resolve(override) : path.resolve(process.cwd(), '.lulu-data');
}

function getAuthPath(): string {
  return path.join(getAuthDataDir(), 'auth.json');
}

const SESSION_COOKIE_NAME = 'lulu_session';
const SESSION_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000; // 7 days absolute cap
const VALID_IDLE_TIMEOUTS = new Set<IdleTimeoutMinutes>([0, 5, 15, 30, 60, 240]);
const VALID_ROLES = new Set<UserRole>(['admin', 'member']);

// Argon2id parameters (RFC 9106 balanced interactive profile)
const ARGON2_M = 65536; // 64 MiB
const ARGON2_T = 3;
const ARGON2_P = 1;
const ARGON2_DKLEN = 32;

// Constant dummy PHC hash for constant-time Argon2id work on unknown usernames (never matches)
const DUMMY_ARGON2_PHC =
  '$argon2id$v=19$m=65536,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

export interface AuthenticatedSessionContext {
  userId: string;
  username: string;
  role: UserRole;
  sessionHash: string;
}

interface StoredUserAccount {
  id: string;
  username: string;
  role: UserRole;
  passwordHash: string;
  createdAt: string;
  active: boolean;
}

interface StoredSession {
  tokenHash: string;
  userId: string;
  username: string;
  role: UserRole;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
}

interface PersistedAuthState {
  initialized: boolean;
  /** Primary enrolled admin username (kept for backward compatibility with single-user auth.json) */
  username: string;
  passwordHash: string;
  setupNote: string;
  idleTimeoutMinutes: IdleTimeoutMinutes;
  enrolledAt: string;
  users: StoredUserAccount[];
  sessions: StoredSession[];
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isHttpsRequest(req: Request): boolean {
  return Boolean(req.secure);
}

export function setSessionCookie(res: Response, req: Request, token: string): void {
  const maxAgeSec = Math.floor(SESSION_MAX_LIFETIME_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response, req: Request): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (isHttpsRequest(req)) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function validatePasswordStrength(password: string): string | null {
  if (typeof password !== 'string' || password.length < 12) {
    return 'Password must be at least 12 characters long.';
  }
  if (password.length > 256) {
    return 'Password must be 256 characters or fewer.';
  }
  if (!/[a-z]/.test(password)) {
    return 'Password must include at least one lowercase letter.';
  }
  if (!/[A-Z]/.test(password)) {
    return 'Password must include at least one uppercase letter.';
  }
  if (!/[0-9]/.test(password)) {
    return 'Password must include at least one number.';
  }
  if (!/[^A-Za-z0-9]/.test(password)) {
    return 'Password must include at least one symbol.';
  }
  return null;
}

function validateUsername(raw: unknown): { ok: boolean; username: string; error?: string } {
  const username = typeof raw === 'string' ? raw.trim() : '';
  if (username.length < 3 || username.length > 120) {
    return {
      ok: false,
      username: '',
      error: 'Username or email must be between 3 and 120 characters.',
    };
  }
  if (/[\r\n<>/:\\]/.test(username)) {
    return {
      ok: false,
      username: '',
      error: 'Username contains invalid characters.',
    };
  }
  return { ok: true, username };
}

async function hashPasswordArgon2id(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const derived = await argon2idAsync(new TextEncoder().encode(password), salt, {
    m: ARGON2_M,
    t: ARGON2_T,
    p: ARGON2_P,
    dkLen: ARGON2_DKLEN,
  });
  const saltB64 = Buffer.from(salt).toString('base64');
  const hashB64 = Buffer.from(derived).toString('base64');
  return `$argon2id$v=19$m=${ARGON2_M},t=${ARGON2_T},p=${ARGON2_P}$${saltB64}$${hashB64}`;
}

async function verifyPasswordArgon2id(password: string, phc: string): Promise<boolean> {
  const parts = phc.split('$');
  // Expected: ['', 'argon2id', 'v=19', 'm=...,t=...,p=...', saltB64, hashB64]
  if (parts.length !== 6 || parts[1] !== 'argon2id') return false;
  const paramsMap = new Map<string, number>();
  for (const kv of parts[3].split(',')) {
    const [k, v] = kv.split('=');
    const num = Number(v);
    if (k && Number.isFinite(num) && num > 0) paramsMap.set(k, num);
  }
  const m = paramsMap.get('m') ?? ARGON2_M;
  const t = paramsMap.get('t') ?? ARGON2_T;
  const p = paramsMap.get('p') ?? ARGON2_P;
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  if (salt.length < 8 || expected.length < 16) return false;

  const actual = await argon2idAsync(new TextEncoder().encode(password), salt, {
    m,
    t,
    p,
    dkLen: expected.length,
  });
  const actualBuf = Buffer.from(actual);
  if (actualBuf.length !== expected.length) return false;
  return crypto.timingSafeEqual(actualBuf, expected);
}

// Per-IP login rate limiter
const failedLoginBuckets = new Map<string, { count: number; resetAt: number }>();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

class AuthManager {
  private state: PersistedAuthState;
  private persistenceFailed=false;
  private setupInFlight = false;

  constructor() {
    this.state = this.load();
  }

  private load(): PersistedAuthState {
    try {
      const authPath = getAuthPath();
      if (fs.existsSync(authPath)) {
        const stat=fs.lstatSync(authPath);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||(stat.mode&0o077))throw Error('Authentication file must be a private regular file.');
        const parsed = JSON.parse(fs.readFileSync(authPath, 'utf-8')) as Partial<PersistedAuthState>;
        if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||typeof parsed.initialized!=='boolean')throw Error('Invalid authentication state.');
        const timeout = VALID_IDLE_TIMEOUTS.has(parsed.idleTimeoutMinutes as IdleTimeoutMinutes)
          ? (parsed.idleTimeoutMinutes as IdleTimeoutMinutes)
          : 30;
        const enrolledAt = typeof parsed.enrolledAt === 'string' ? parsed.enrolledAt : '';

        let users: StoredUserAccount[] = Array.isArray(parsed.users)
          ? parsed.users
              .filter(
                (u): u is StoredUserAccount =>
                  Boolean(u && typeof u.username === 'string' && typeof u.passwordHash === 'string')
              )
              .map((u) => ({
                id: typeof u.id === 'string' && u.id ? u.id : `usr-${sha256Hex(u.username).slice(0, 10)}`,
                username: u.username,
                role: VALID_ROLES.has(u.role) ? u.role : 'member',
                passwordHash: u.passwordHash,
                createdAt: typeof u.createdAt === 'string' && u.createdAt ? u.createdAt : enrolledAt || new Date().toISOString(),
                active: u.active !== false,
              }))
          : [];

        // Auto-migrate legacy single-admin auth.json seamlessly
        if (users.length === 0 && parsed.initialized && parsed.username && parsed.passwordHash) {
          users = [
            {
              id: `usr-${sha256Hex(parsed.username).slice(0, 10)}`,
              username: parsed.username,
              role: 'admin',
              passwordHash: parsed.passwordHash,
              createdAt: enrolledAt || new Date().toISOString(),
              active: true,
            },
          ];
        }

        if(parsed.initialized&&!users.some(u=>u.role==='admin'&&u.active))throw Error('Initialized authentication store has no active administrator.');
        if(new Set(users.map(u=>u.id)).size!==users.length||new Set(users.map(u=>u.username.toLowerCase())).size!==users.length)throw Error('Ambiguous account identity.');
        const primaryAdmin = users.find((u) => u.role === 'admin' && u.active) ?? users[0];
        const sessions: StoredSession[] = Array.isArray(parsed.sessions)
          ? parsed.sessions.map((s) => {
              const matched = users.find(
                (u) => u.username.toLowerCase() === String(s.username ?? '').toLowerCase()
              );
              return {
                tokenHash: s.tokenHash,
                userId: s.userId || matched?.id || `usr-${sha256Hex(String(s.username ?? '')).slice(0, 10)}`,
                username: matched?.username ?? s.username,
                role: VALID_ROLES.has(s.role) ? s.role : matched?.role ?? 'member',
                createdAt: s.createdAt,
                lastActivityAt: s.lastActivityAt,
                expiresAt: s.expiresAt,
              };
            })
          : [];

        return {
          initialized: Boolean(parsed.initialized && users.length > 0),
          username: primaryAdmin?.username ?? (typeof parsed.username === 'string' ? parsed.username : ''),
          passwordHash: primaryAdmin?.passwordHash ?? (typeof parsed.passwordHash === 'string' ? parsed.passwordHash : ''),
          setupNote: typeof parsed.setupNote === 'string' ? parsed.setupNote : '',
          idleTimeoutMinutes: timeout,
          enrolledAt,
          users,
          sessions,
        };
      }
    } catch (err) {
      throw Error('Authentication store unreadable; refusing to enroll over existing accounts.',{cause:err});
    }

    return {
      initialized: false,
      username: '',
      passwordHash: '',
      setupNote: '',
      idleTimeoutMinutes: 30,
      enrolledAt: '',
      users: [],
      sessions: [],
    };
  }

  private save(): void {
    try {
      const dataDir = getAuthDataDir();
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      }
      const dir=fs.lstatSync(dataDir);if(!dir.isDirectory()||dir.isSymbolicLink()||(dir.mode&0o077))throw Error('Authentication directory must be private.');
      const file=getAuthPath(),tmp=file+'.'+crypto.randomUUID()+'.tmp';
      try{const fd=fs.openSync(tmp,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(this.state,null,2),'utf8');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.renameSync(tmp,file);const d=fs.openSync(dataDir,'r');try{fs.fsyncSync(d);}finally{fs.closeSync(d);}}finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
    } catch (err) {
      this.persistenceFailed=true;throw Error('Authentication persistence failed; sessions disabled until operator recovery.',{cause:err});
    }
  }

  isInitialized(): boolean {
    return this.state.initialized;
  }

  private findUser(username: string): StoredUserAccount | undefined {
    const clean = username.trim().toLowerCase();
    if (!clean) return undefined;
    return this.state.users.find((u) => u.username.toLowerCase() === clean);
  }

  private pruneExpiredSessions(now = Date.now()): boolean {
    const before = this.state.sessions.length;
    const idleLimitMs =
      this.state.idleTimeoutMinutes > 0 ? this.state.idleTimeoutMinutes * 60 * 1000 : 0;

    this.state.sessions = this.state.sessions.filter((s) => {
      if (now >= s.expiresAt) return false;
      if (idleLimitMs > 0 && now - s.lastActivityAt > idleLimitMs) return false;
      const user = this.findUser(s.username);
      if (!user || !user.active) return false;
      return true;
    });

    if (this.state.sessions.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  private createSession(user: StoredUserAccount): { token: string; tokenHash: string } {
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = sha256Hex(token);
    const now = Date.now();
    this.pruneExpiredSessions(now);

    // Cap per-user concurrent sessions at 8 so one user cannot evict another user's sessions
    const userSessions = this.state.sessions.filter(
      (s) => s.username.toLowerCase() === user.username.toLowerCase()
    );
    if (userSessions.length >= 8) {
      const oldestHash = userSessions[0].tokenHash;
      this.state.sessions = this.state.sessions.filter((s) => s.tokenHash !== oldestHash);
    }

    this.state.sessions.push({
      tokenHash,
      userId: user.id,
      username: user.username,
      role: user.role,
      createdAt: now,
      lastActivityAt: now,
      expiresAt: now + SESSION_MAX_LIFETIME_MS,
    });
    this.save();
    return { token, tokenHash };
  }

  /** Checks the already authenticated immutable actor for persistent worker reuse.
   * Does not create, refresh, link, revoke, or write any session. */
  isSessionActive(actor?: AuthenticatedSessionContext): boolean {
    if (this.persistenceFailed||!actor?.userId || !actor.sessionHash || !this.state.initialized) return false;
    const session = this.state.sessions.find(s => s.tokenHash === actor.sessionHash);
    const user = session && this.state.users.find(u => u.id === session.userId);
    if (!session || !user?.active || session.userId !== actor.userId ||
        user.id !== actor.userId || user.role !== actor.role || user.username !== actor.username ||
        session.role !== actor.role) return false;
    const now = Date.now();
    const idleMs = this.state.idleTimeoutMinutes > 0 ? this.state.idleTimeoutMinutes * 60_000 : 0;
    return now < session.expiresAt && (!idleMs || now - session.lastActivityAt <= idleMs);
  }

  inspectCookie(
    cookieHeader: string | undefined,
    touchActivity: boolean
  ): {
    authenticated: boolean;
    idleLocked: boolean;
    userId?: string;
    username?: string;
    role?: UserRole;
    tokenHash?: string;
  } {
    if (this.persistenceFailed||!this.state.initialized) {
      return { authenticated: false, idleLocked: false };
    }
    const cookies = parseCookies(cookieHeader);
    const rawToken = cookies[SESSION_COOKIE_NAME];
    if (!rawToken) {
      return { authenticated: false, idleLocked: false };
    }

    const tokenHash = sha256Hex(rawToken);
    const now = Date.now();
    const idx = this.state.sessions.findIndex((s) => s.tokenHash === tokenHash);
    if (idx === -1) {
      return { authenticated: false, idleLocked: false };
    }

    const session = this.state.sessions[idx];
    const user = this.state.users.find(u=>u.id===session.userId);
    if (!user || !user.active||user.role!==session.role||user.username!==session.username) {
      this.state.sessions.splice(idx, 1);
      this.save();
      return { authenticated: false, idleLocked: false };
    }

    const idleLimitMs =
      this.state.idleTimeoutMinutes > 0 ? this.state.idleTimeoutMinutes * 60 * 1000 : 0;

    if (now >= session.expiresAt) {
      this.state.sessions.splice(idx, 1);
      this.save();
      return { authenticated: false, idleLocked: false };
    }

    if (idleLimitMs > 0 && now - session.lastActivityAt > idleLimitMs) {
      this.state.sessions.splice(idx, 1);
      this.save();
      auditLog.record({
        actorUsername: user.username,
        actorRole: user.role,
        sessionHash: tokenHash,
        action: 'auth.idle_locked',
        outcome: 'denied',
        detail: `Session expired after ${this.state.idleTimeoutMinutes}m inactivity.`,
      });
      return { authenticated: false, idleLocked: true };
    }

    if (touchActivity) {
      const prev = session.lastActivityAt;
      session.lastActivityAt = now;
      if (now - prev >= 15000) {
        this.save();
      }
    }

    return {
      authenticated: true,
      idleLocked: false,
      userId: user.id,
      username: user.username,
      role: user.role,
      tokenHash,
    };
  }

  getStatus(req: Request): AuthStatus {
    const check = this.inspectCookie(req.headers.cookie, false);
    return {
      initialized: this.state.initialized,
      authenticated: check.authenticated,
      username: check.authenticated ? check.username : undefined,
      userId: check.authenticated ? check.userId : undefined,
      role: check.authenticated ? check.role : undefined,
      setupNote: check.authenticated&&check.role==='admin' ? this.state.setupNote : undefined,
      idleTimeoutMinutes: this.state.idleTimeoutMinutes,
      idleLocked: check.idleLocked,
    };
  }

  async setupOneTime(input: {
    username?: string;
    password?: string;
    confirmPassword?: string;
    setupNote?: string;
  }): Promise<{ ok: boolean; statusCode?: number; error?: string; token?: string; status?: AuthStatus }> {
    if(this.persistenceFailed)return {ok:false,statusCode:503,error:'Authentication storage unavailable.'};
    if (this.state.initialized || this.setupInFlight) {
      return {
        ok: false,
        statusCode: 409,
        error: 'Lulu Chat is already enrolled. One-time setup cannot be re-run.',
      };
    }

    this.setupInFlight = true;
    try {
      const userCheck = validateUsername(input.username);
      if (!userCheck.ok) {
        return { ok: false, statusCode: 400, error: userCheck.error };
      }

      const password = typeof input.password === 'string' ? input.password : '';
      const confirmPassword = typeof input.confirmPassword === 'string' ? input.confirmPassword : '';
      const strengthError = validatePasswordStrength(password);
      if (strengthError) {
        return { ok: false, statusCode: 400, error: strengthError };
      }
      if (password !== confirmPassword) {
        return { ok: false, statusCode: 400, error: 'Password confirmation does not match.' };
      }

      const setupNote =
        typeof input.setupNote === 'string' ? input.setupNote.trim().slice(0, 280) : '';

      const passwordHash = await hashPasswordArgon2id(password);

      // Re-check atomically right before commit
      if (this.state.initialized) {
        return {
          ok: false,
          statusCode: 409,
          error: 'Lulu Chat is already enrolled. One-time setup cannot be re-run.',
        };
      }

      const enrolledAt = new Date().toISOString();
      const adminUser: StoredUserAccount = {
        id: `usr-${crypto.randomUUID().slice(0, 10)}`,
        username: userCheck.username,
        role: 'admin',
        passwordHash,
        createdAt: enrolledAt,
        active: true,
      };

      this.state = {
        initialized: true,
        username: adminUser.username,
        passwordHash: adminUser.passwordHash,
        setupNote,
        idleTimeoutMinutes: 30,
        enrolledAt,
        users: [adminUser],
        sessions: [],
      };
      const { token, tokenHash } = this.createSession(adminUser);
      auditLog.record({
        actorUsername: adminUser.username,
        actorRole: 'admin',
        sessionHash: tokenHash,
        action: 'auth.setup',
        target: adminUser.username,
        outcome: 'allowed',
        detail: 'First-time admin enrollment completed.',
      });

      return {
        ok: true,
        token,
        status: {
          initialized: true,
          authenticated: true,
          username: adminUser.username,
          userId: adminUser.id,
          role: 'admin',
          setupNote,
          idleTimeoutMinutes: this.state.idleTimeoutMinutes,
          idleLocked: false,
        },
      };
    } finally {
      this.setupInFlight = false;
    }
  }

  async login(
    input: { username?: string; password?: string },
    ipKey: string
  ): Promise<{ ok: boolean; statusCode?: number; error?: string; token?: string; status?: AuthStatus }> {
    if (!this.state.initialized) {
      return {
        ok: false,
        statusCode: 403,
        error: 'Lulu Chat has not been enrolled yet. Complete first-time setup first.',
      };
    }

    const now = Date.now();
    const bucket = failedLoginBuckets.get(ipKey);
    if (bucket && bucket.resetAt > now && bucket.count >= LOGIN_MAX_FAILURES) {
      const waitMin = Math.ceil((bucket.resetAt - now) / 60000);
      return {
        ok: false,
        statusCode: 429,
        error: `Too many failed sign-in attempts. Retry in ${waitMin} minute(s).`,
      };
    }

    const rawUsername = typeof input.username === 'string' ? input.username.trim() : '';
    const password = typeof input.password === 'string' ? input.password : '';

    const matchedUser = this.findUser(rawUsername);
    // Always execute Argon2id verification to avoid user-enumeration timing leaks
    const targetHash = matchedUser && matchedUser.active ? matchedUser.passwordHash : DUMMY_ARGON2_PHC;
    const passwordOk = await verifyPasswordArgon2id(password, targetHash);

    if (!matchedUser || !matchedUser.active || !passwordOk) {
      const nextCount = bucket && bucket.resetAt > now ? bucket.count + 1 : 1;
      failedLoginBuckets.set(ipKey, {
        count: nextCount,
        resetAt: bucket && bucket.resetAt > now ? bucket.resetAt : now + LOGIN_WINDOW_MS,
      });
      auditLog.record({
        actorUsername: rawUsername || 'unknown',
        action: 'auth.login_failed',
        target: ipKey,
        outcome: 'denied',
        detail: 'Invalid credentials.',
      });
      return {
        ok: false,
        statusCode: 401,
        error: 'Invalid username or password.',
      };
    }

    failedLoginBuckets.delete(ipKey);
    const { token, tokenHash } = this.createSession(matchedUser);
    auditLog.record({
      actorUsername: matchedUser.username,
      actorRole: matchedUser.role,
      sessionHash: tokenHash,
      action: 'auth.login',
      target: ipKey,
      outcome: 'allowed',
      detail: 'Independent user session established.',
    });

    return {
      ok: true,
      token,
      status: {
        initialized: true,
        authenticated: true,
        username: matchedUser.username,
        userId: matchedUser.id,
        role: matchedUser.role,
        setupNote: matchedUser.role==='admin'?this.state.setupNote:undefined,
        idleTimeoutMinutes: this.state.idleTimeoutMinutes,
        idleLocked: false,
      },
    };
  }

  // --- Multi-User Management (Admin Only) ---

  listUsers(): UserAccountSummary[] {
    this.pruneExpiredSessions();
    return this.state.users.map((u) => ({
      id: u.id,
      username: u.username,
      role: u.role,
      createdAt: u.createdAt,
      active: u.active,
      activeSessions: this.state.sessions.filter(
        (s) => s.username.toLowerCase() === u.username.toLowerCase()
      ).length,
    }));
  }

  async createUser(
    input: { username?: string; password?: string; confirmPassword?: string; role?: UserRole },
    actor: AuthenticatedSessionContext
  ): Promise<{ ok: boolean; statusCode?: number; error?: string; user?: UserAccountSummary }> {
    if (actor.role !== 'admin') {
      return { ok: false, statusCode: 403, error: 'Only administrators can create user accounts.' };
    }

    const userCheck = validateUsername(input.username);
    if (!userCheck.ok) {
      return { ok: false, statusCode: 400, error: userCheck.error };
    }
    if (this.findUser(userCheck.username)) {
      return { ok: false, statusCode: 409, error: `User "${userCheck.username}" already exists.` };
    }

    const password = typeof input.password === 'string' ? input.password : '';
    const confirmPassword =
      typeof input.confirmPassword === 'string' ? input.confirmPassword : password;
    const strengthError = validatePasswordStrength(password);
    if (strengthError) {
      return { ok: false, statusCode: 400, error: strengthError };
    }
    if (password !== confirmPassword) {
      return { ok: false, statusCode: 400, error: 'Password confirmation does not match.' };
    }

    const role: UserRole = input.role === 'admin' ? 'admin' : 'member';
    const passwordHash = await hashPasswordArgon2id(password);
    const created: StoredUserAccount = {
      id: `usr-${crypto.randomUUID().slice(0, 10)}`,
      username: userCheck.username,
      role,
      passwordHash,
      createdAt: new Date().toISOString(),
      active: true,
    };

    this.state.users.push(created);
    this.save();

    auditLog.record({
      actorUsername: actor.username,
      actorRole: actor.role,
      sessionHash: actor.sessionHash,
      action: 'auth.user_created',
      target: created.username,
      outcome: 'allowed',
      detail: `Created user account with role "${role}".`,
    });

    return {
      ok: true,
      user: {
        id: created.id,
        username: created.username,
        role: created.role,
        createdAt: created.createdAt,
        active: created.active,
        activeSessions: 0,
      },
    };
  }

  deleteUser(
    targetUsername: string,
    actor: AuthenticatedSessionContext
  ): { ok: boolean; statusCode?: number; error?: string } {
    if (actor.role !== 'admin') {
      return { ok: false, statusCode: 403, error: 'Only administrators can remove user accounts.' };
    }

    const cleanTarget = targetUsername.trim().toLowerCase();
    const idx = this.state.users.findIndex((u) => u.username.toLowerCase() === cleanTarget);
    if (idx === -1) {
      return { ok: false, statusCode: 404, error: `User "${targetUsername}" not found.` };
    }

    const target = this.state.users[idx];
    if (target.username.toLowerCase() === actor.username.toLowerCase()) {
      return { ok: false, statusCode: 400, error: 'Cannot delete your own active admin account.' };
    }

    const remainingAdmins = this.state.users.filter(
      (u) => u.role === 'admin' && u.active && u.username.toLowerCase() !== cleanTarget
    );
    if (target.role === 'admin' && remainingAdmins.length === 0) {
      return { ok: false, statusCode: 400, error: 'At least one active administrator must remain.' };
    }

    this.state.users.splice(idx, 1);
    // Immediately revoke all sessions belonging to the removed user
    this.state.sessions = this.state.sessions.filter(
      (s) => s.username.toLowerCase() !== cleanTarget
    );
    this.save();

    auditLog.record({
      actorUsername: actor.username,
      actorRole: actor.role,
      sessionHash: actor.sessionHash,
      action: 'auth.user_deleted',
      target: target.username,
      outcome: 'allowed',
      detail: 'Removed user account and revoked all active sessions.',
    });

    return { ok: true };
  }

  logoutCurrent(req: Request): void {
    const cookies = parseCookies(req.headers.cookie);
    const rawToken = cookies[SESSION_COOKIE_NAME];
    if (!rawToken) return;
    const tokenHash = sha256Hex(rawToken);
    const matched = this.state.sessions.find((s) => s.tokenHash === tokenHash);
    if (!matched) return;

    this.state.sessions = this.state.sessions.filter((s) => s.tokenHash !== tokenHash);
    this.save();
    auditLog.record({
      actorUsername: matched.username,
      actorRole: matched.role,
      sessionHash: tokenHash,
      action: 'auth.logout',
      outcome: 'allowed',
      detail: 'User signed out current session.',
    });
  }

  revokeAllSessions(actor?: AuthenticatedSessionContext): void {
    this.state.sessions = [];
    this.save();
    if (actor) {
      auditLog.record({
        actorUsername: actor.username,
        actorRole: actor.role,
        sessionHash: actor.sessionHash,
        action: 'auth.revoke_all_sessions',
        outcome: 'allowed',
        detail: 'All active user sessions revoked.',
      });
    }
  }

  setIdleTimeoutMinutes(
    minutes: unknown,
    actor?: AuthenticatedSessionContext
  ): { ok: boolean; error?: string; idleTimeoutMinutes?: IdleTimeoutMinutes } {
    const num = Number(minutes) as IdleTimeoutMinutes;
    if (!VALID_IDLE_TIMEOUTS.has(num)) {
      return {
        ok: false,
        error: 'Invalid idle timeout. Allowed values: 0 (Never), 5, 15, 30, 60, or 240 minutes.',
      };
    }
    this.state.idleTimeoutMinutes = num;
    this.save();
    if (actor) {
      auditLog.record({
        actorUsername: actor.username,
        actorRole: actor.role,
        sessionHash: actor.sessionHash,
        action: 'auth.idle_timeout_updated',
        outcome: 'allowed',
        detail: `Idle auto-logout updated to ${num}m.`,
      });
    }
    return { ok: true, idleTimeoutMinutes: num };
  }

  verifyUpgradeAuth(req: IncomingMessage): {
    allowed: boolean;
    statusCode: number;
    reason: string;
    session?: AuthenticatedSessionContext;
  } {
    if (!this.state.initialized) {
      return { allowed: false, statusCode: 403, reason: 'Enrollment required' };
    }
    const check = this.inspectCookie(req.headers.cookie, true);
    if (!check.authenticated || !check.userId || !check.username || !check.role || !check.tokenHash) {
      return {
        allowed: false,
        statusCode: 401,
        reason: check.idleLocked ? 'Session locked due to inactivity' : 'Authentication required',
      };
    }
    return {
      allowed: true,
      statusCode: 200,
      reason: 'OK',
      session: {
        userId: check.userId,
        username: check.username,
        role: check.role,
        sessionHash: check.tokenHash,
      },
    };
  }
}

export const authManager = new AuthManager();

export function getRequestAuthSession(res: Response): AuthenticatedSessionContext | undefined {
  const ctx = res.locals?.authSession as AuthenticatedSessionContext | undefined;
  return ctx && ctx.username && ctx.sessionHash ? ctx : undefined;
}

export function trustedBrowserOrigin(origin:unknown):boolean{
  if(typeof origin!=='string'||origin==='null'||origin.includes(',')||origin.trim()!==origin)return false;
  try{
    const u=new URL(origin);if(u.origin!==origin||!['http:','https:'].includes(u.protocol))return false;
    const configured=process.env.LULU_PUBLIC_ORIGIN?.trim();
    if(configured)return new URL(configured).origin===configured&&u.origin===configured;
    const port=Number(process.env.PORT)||3000;
    return u.origin===`http://localhost:${port}`||u.origin===`http://127.0.0.1:${port}`;
  }catch{return false;}
}
export function verifyCsrfMiddleware(req:Request,res:Response,next:NextFunction):void{
  const method=req.method.toUpperCase();
  const origin=req.get('origin');
  if(origin!==undefined&&!trustedBrowserOrigin(origin)){
    res.status(403).json({error:'Untrusted request origin.',code:'CSRF_REJECTED'});return;
  }
  if(method==='GET'||method==='HEAD'||method==='OPTIONS'){next();return;}
  if(req.get('x-requested-with')==='LuluChat'||(origin!==undefined&&trustedBrowserOrigin(origin))){next();return;}
  res.status(403).json({error:'Cross-site request blocked. Missing valid Origin or X-Requested-With header.',code:'CSRF_REJECTED'});
}

export function requireAuthMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!authManager.isInitialized()) {
    res.setHeader('X-Lulu-Auth-Block','AUTH_NOT_INITIALIZED');
    res.status(403).json({
      error: 'First-time enrollment is required before accessing this endpoint.',
      code: 'AUTH_NOT_INITIALIZED',
    });
    return;
  }

  const check = authManager.inspectCookie(req.headers.cookie, true);
  if (!check.authenticated || !check.userId || !check.username || !check.role || !check.tokenHash) {
    if (check.idleLocked) {
      clearSessionCookie(res, req);
    }
    res.setHeader('X-Lulu-Auth-Block',check.idleLocked?'SESSION_IDLE_EXPIRED':'AUTH_REQUIRED');
    res.status(401).json({
      error: check.idleLocked
        ? 'Session locked due to inactivity. Please sign in again.'
        : 'Authentication required.',
      code: check.idleLocked ? 'SESSION_IDLE_EXPIRED' : 'AUTH_REQUIRED',
    });
    return;
  }

  res.locals.authSession = {
    userId: check.userId,
    username: check.username,
    role: check.role,
    sessionHash: check.tokenHash,
  } satisfies AuthenticatedSessionContext;

  next();
}

export function requireAdminMiddleware(_req: Request, res: Response, next: NextFunction): void {
  const session = getRequestAuthSession(res);
  if (!session || session.role !== 'admin') {
    if (session) {
      auditLog.record({
        actorUsername: session.username,
        actorRole: session.role,
        sessionHash: session.sessionHash,
        action: 'auth.admin_guard',
        outcome: 'denied',
        detail: 'Non-admin account attempted an administrator-only action.',
      });
    }
    res.status(403).json({
      error: 'Administrator privileges are required for this action.',
      code: 'ADMIN_REQUIRED',
    });
    return;
  }
  next();
}
