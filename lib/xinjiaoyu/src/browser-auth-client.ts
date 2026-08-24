import type { HTTPRequest, Page } from "puppeteer-core";
import { BrowserRuntime } from "./browser-runtime.js";
import { decryptSafeCode } from "./crypto.js";
import { Session } from "./session.js";
import type { SessionInit } from "./types.js";

export interface BrowserAuthClientOptions {
  baseUrl?: string;
}

export interface BrowserLoginOptions {
  username: string;
  password: string;
  timeoutMs?: number;
}

function capturedSession(
  request: HTTPRequest,
  safeCodes: ReadonlyMap<string, string>,
): SessionInit | undefined {
  if (!request.url().includes("/api/v3/")) return undefined;
  const headers = request.headers();
  const authorization = headers.authorization;
  const accessToken = headers.accesstoken;
  const clientSessionId = headers.clientsession;
  const safeCode = clientSessionId ? safeCodes.get(clientSessionId) : undefined;
  if (!authorization || !accessToken || !clientSessionId || !safeCode) return undefined;
  return {
    authorization,
    accessToken,
    clientSessionId,
    safeCode,
    ...(headers.cookie ? { cookie: headers.cookie } : {}),
    ...(headers["user-agent"] ? { userAgent: headers["user-agent"] } : {}),
    ...(headers["accept-language"] ? { acceptLanguage: headers["accept-language"] } : {}),
    ...(headers["sec-ch-ua"] ? { secChUa: headers["sec-ch-ua"] } : {}),
    ...(headers["sec-ch-ua-mobile"] ? { secChUaMobile: headers["sec-ch-ua-mobile"] } : {}),
    ...(headers["sec-ch-ua-platform"]
      ? { secChUaPlatform: headers["sec-ch-ua-platform"] }
      : {}),
    capturedAt: new Date().toISOString(),
  };
}

async function sessionWithCookies(page: Page, input: SessionInit): Promise<Session> {
  if (input.cookie) return new Session(input);
  const cookies = await page.browserContext().cookies();
  const cookie = cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  return new Session({ ...input, ...(cookie ? { cookie } : {}) });
}

async function click(page: Page, selector: string, timeoutMs: number): Promise<void> {
  const element = await page.waitForSelector(selector, {
    visible: true,
    timeout: timeoutMs,
  });
  if (!element) throw new Error(`Login page is missing ${selector}`);
  await element.click();
}

async function type(
  page: Page,
  selector: string,
  value: string,
  timeoutMs: number,
): Promise<void> {
  await click(page, selector, timeoutMs);
  await page.keyboard.down("Control");
  await page.keyboard.press("A");
  await page.keyboard.up("Control");
  await page.keyboard.press("Backspace");
  for (const character of value) {
    await page.keyboard.type(character);
    await new Promise((resolveDelay) => setTimeout(
      resolveDelay,
      45 + Math.floor(Math.random() * 85),
    ));
  }
}

async function sessionFromPage(page: Page): Promise<SessionInit | undefined> {
  return page.evaluate(() => {
    type VueElement = Element & {
      __vue__?: { $store?: { getters?: Record<string, unknown> } };
    };
    const getters = [...document.querySelectorAll("*")]
      .map((element) => (element as VueElement).__vue__?.$store?.getters)
      .find((value) => typeof value?.safeCode === "string");
    const token = typeof getters?.token === "string" ? getters.token : undefined;
    const accessToken = typeof getters?.accessToken === "string" ? getters.accessToken : undefined;
    const clientSessionId = typeof getters?.clientSessionId === "string"
      ? getters.clientSessionId
      : undefined;
    const safeCode = typeof getters?.safeCode === "string" ? getters.safeCode : undefined;
    if (!token || !accessToken || !clientSessionId || !safeCode) return undefined;
    const userAgentData = (navigator as Navigator & {
      userAgentData?: {
        brands: Array<{ brand: string; version: string }>;
        mobile: boolean;
        platform: string;
      };
    }).userAgentData;
    const secChUa = userAgentData?.brands
      .map(({ brand, version }) => `"${brand}";v="${version}"`)
      .join(", ");
    return {
      token,
      accessToken,
      clientSessionId,
      safeCode,
      userAgent: navigator.userAgent,
      acceptLanguage: navigator.languages
        .map((language, index) => index === 0 ? language : `${language};q=${(1 - index / 10).toFixed(1)}`)
        .join(","),
      ...(secChUa ? { secChUa } : {}),
      secChUaMobile: userAgentData?.mobile ? "?1" : "?0",
      ...(userAgentData ? { secChUaPlatform: `"${userAgentData.platform}"` } : {}),
      capturedAt: new Date().toISOString(),
    };
  });
}

/** Logs in with a supplied runtime and returns portable API authentication state. */
export class BrowserAuthClient {
  readonly baseUrl: string;

  constructor(
    private readonly runtime: BrowserRuntime,
    options: BrowserAuthClientOptions = {},
  ) {
    this.baseUrl = (options.baseUrl ?? "https://www.xinjiaoyu.com").replace(/\/$/, "");
  }

  async login(options: BrowserLoginOptions): Promise<Session> {
    const browser = await this.runtime.launch();
    try {
      const timeoutMs = options.timeoutMs ?? 60_000;
      const initialPages = await browser.pages();
      const page = await this.runtime.createPage(browser);
      await Promise.all(initialPages.map(async (item) => item.close().catch(() => undefined)));
      const safeCodes = new Map<string, string>();
      let captureEnabled = false;
      let settled = false;
      let resolveSession: ((session: Session) => void) | undefined;
      let rejectSession: ((error: Error) => void) | undefined;
      const result = new Promise<Session>((resolveResult, rejectResult) => {
        resolveSession = resolveResult;
        rejectSession = rejectResult;
      });
      const finish = (input: SessionInit): void => {
        if (settled) return;
        settled = true;
        void sessionWithCookies(page, input).then(resolveSession, rejectSession);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        rejectSession?.(error);
      };
      const timeout = setTimeout(
        () => fail(new Error("Timed out waiting for an authenticated API request")),
        timeoutMs,
      );

      page.on("request", (request) => {
        if (!captureEnabled) return;
        const session = capturedSession(request, safeCodes);
        if (session) finish(session);
      });
      page.on("response", async (response) => {
        const url = new URL(response.url());
        if (url.pathname === "/api/v3/server_system/system/code") {
          try {
            const envelope = await response.json() as { code?: number | string; data?: unknown };
            const clientSessionId = url.searchParams.get("clientSessionId");
            if (Number(envelope.code) === 200 && clientSessionId && typeof envelope.data === "string") {
              safeCodes.set(clientSessionId, decryptSafeCode(envelope.data));
            }
          } catch {
            // A later handshake can still provide the signing code.
          }
          return;
        }
        if (url.pathname !== "/api/v3/server_system/auth/login") return;
        try {
          const envelope = await response.json() as { code?: number | string; data?: unknown };
          if (Number(envelope.code) !== 200) {
            fail(new Error(`Login failed with code ${String(envelope.code)}`));
          } else if (envelope.data === 417) {
            fail(new Error("Login requires interactive CAPTCHA verification"));
          } else {
            captureEnabled = true;
          }
        } catch {
          fail(new Error("Login returned an invalid response"));
        }
      });

      await page.goto(`${this.baseUrl}/auth/login`, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      if (!new URL(page.url()).pathname.startsWith("/auth/login")) {
        const current = await sessionFromPage(page);
        if (current) finish(current);
        else {
          captureEnabled = true;
          await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
        }
      } else {
        await type(
          page,
          'input[placeholder="请输入账号/手机号码"]',
          options.username,
          timeoutMs,
        );
        await type(
          page,
          'input[placeholder="请输入密码"]',
          options.password,
          timeoutMs,
        );
        await click(page, "button.login-btn", timeoutMs);
      }

      try {
        return await result;
      } finally {
        clearTimeout(timeout);
      }
    } finally {
      await browser.close().catch(() => undefined);
    }
  }
}
