import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { PRIVATE_AUTH_CONFIG, type AuthConfig } from "./auth-config.js";
import { Session } from "./session.js";
import { SsoSession } from "./sso-session.js";
import type { AccountSessionData } from "./types.js";
import { ZhixueSession } from "./zhixue-session.js";

const FORMAT_VERSION = 2 as const;
const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 30_000;

/** One account with one canonical SSO TGT/AT and two downstream service tokens. */
export class AccountSession {
  readonly version = FORMAT_VERSION;

  private constructor(
    readonly sso: SsoSession,
    readonly changyan: Session,
    readonly zhixue: ZhixueSession,
  ) {}

  static create(sso: SsoSession, changyan: Session, zhixue: ZhixueSession): AccountSession {
    return new AccountSession(sso, changyan, zhixue);
  }

  withSso(sso: SsoSession): AccountSession {
    return new AccountSession(sso, this.changyan, this.zhixue);
  }

  withChangyan(session: Session): AccountSession {
    return new AccountSession(this.sso, session, this.zhixue);
  }

  withZhixue(session: ZhixueSession): AccountSession {
    return new AccountSession(this.sso, this.changyan, session);
  }

  toJSON(): AccountSessionData {
    return {
      version: FORMAT_VERSION,
      sso: this.sso.toJSON(),
      changyan: this.changyan.toJSON(),
      zhixue: this.zhixue.toJSON(),
    };
  }

  async save(path: string): Promise<void> {
    await writeAccountSession(path, this);
  }

  static from(value: unknown, authConfig: AuthConfig = PRIVATE_AUTH_CONFIG): AccountSession {
    if (!value || typeof value !== "object") throw new Error("Account session JSON must be an object");
    const data = value as Partial<AccountSessionData>;
    if (data.version !== FORMAT_VERSION || !data.sso || !data.changyan || !data.zhixue) {
      throw new Error(`Unsupported or incomplete account session format; expected version ${FORMAT_VERSION}`);
    }
    return new AccountSession(
      SsoSession.from(data.sso),
      Session.from(data.changyan, authConfig),
      ZhixueSession.from(data.zhixue, authConfig),
    );
  }

  static async load(path: string, authConfig: AuthConfig = PRIVATE_AUTH_CONFIG): Promise<AccountSession> {
    return AccountSession.from(JSON.parse(await readFile(path, "utf8")), authConfig);
  }

  static async update(
    path: string,
    update: (current: AccountSession) => AccountSession | Promise<AccountSession>,
    authConfig: AuthConfig = PRIVATE_AUTH_CONFIG,
  ): Promise<AccountSession> {
    return withFileLock(path, async () => {
      const current = await AccountSession.load(path, authConfig);
      const next = await update(current);
      await writeAccountSession(path, next);
      return next;
    });
  }
}

async function writeAccountSession(path: string, session: AccountSession): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

async function withFileLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = `${path}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  while (true) {
    try {
      const lock = await open(lockPath, "wx", 0o600);
      await lock.writeFile(`${process.pid}\n`);
      await lock.close();
      break;
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      const age = await stat(lockPath).then((value) => Date.now() - value.mtimeMs).catch(() => 0);
      if (age > STALE_LOCK_MS) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for account session lock: ${lockPath}`);
      await delay(LOCK_RETRY_MS);
    }
  }
  try {
    return await operation();
  } finally {
    await unlink(lockPath).catch(() => undefined);
  }
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
