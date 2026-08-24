import { createServer } from "node:http";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";

const IGNORED_DEFAULT_ARGS = [
  "--enable-automation",
  "--disable-component-extensions-with-background-pages",
  "--disable-default-apps",
  "--disable-extensions",
] as const;

const DEFAULT_LANGUAGES = ["zh-CN", "zh", "en-US", "en"] as const;

export interface BrowserScreenOptions {
  width: number;
  height: number;
  viewportHeight: number;
  deviceScaleFactor: number;
}

export interface BrowserRuntimeOptions {
  executablePath: string;
  userDataDir: string;
  headless?: boolean;
  locale?: string;
  languages?: string[];
  screen?: BrowserScreenOptions | false;
  hardwareAcceleration?: boolean;
  args?: string[];
  env?: NodeJS.ProcessEnv;
}

export interface BrowserRuntimeManifest {
  executablePath: string;
  version?: string;
}

interface UserAgentBrandVersion {
  brand: string;
  version: string;
}

interface UserAgentMetadata {
  architecture?: string;
  bitness?: string;
  brands: UserAgentBrandVersion[];
  fullVersionList?: UserAgentBrandVersion[];
  mobile: boolean;
  model?: string;
  platform: string;
  platformVersion?: string;
  wow64?: boolean;
}

const DEFAULT_SCREEN: BrowserScreenOptions = {
  width: 1707,
  height: 1067,
  viewportHeight: 880,
  deviceScaleFactor: 1.5,
};

function pageCompatibilityScript(): void {
  const navigatorPrototype = Object.getPrototypeOf(navigator);
  if (navigator.webdriver !== false && navigator.webdriver !== undefined) {
    delete navigatorPrototype.webdriver;
  }
  const widthDescriptor = Object.getOwnPropertyDescriptor(window, "outerWidth");
  const heightDescriptor = Object.getOwnPropertyDescriptor(window, "outerHeight");
  const nativeWidth = widthDescriptor?.get;
  const nativeHeight = heightDescriptor?.get;
  if (nativeWidth && nativeHeight) {
    Object.defineProperties(window, {
      outerWidth: {
        configurable: Boolean(widthDescriptor.configurable),
        enumerable: Boolean(widthDescriptor.enumerable),
        get: () => nativeWidth.call(window) || window.innerWidth,
      },
      outerHeight: {
        configurable: Boolean(heightDescriptor.configurable),
        enumerable: Boolean(heightDescriptor.enumerable),
        get: () => nativeHeight.call(window) || window.innerHeight + 85,
      },
    });
  }
}

async function writeLanguagePreferences(userDataDir: string, languages: string[]): Promise<void> {
  const preferencesPath = join(userDataDir, "Default", "Preferences");
  await mkdir(dirname(preferencesPath), { recursive: true });
  let preferences: Record<string, unknown> = {};
  try {
    preferences = JSON.parse(await readFile(preferencesPath, "utf8")) as Record<string, unknown>;
  } catch {
    // A new profile has no Preferences file.
  }
  const intl = preferences.intl && typeof preferences.intl === "object"
    ? preferences.intl as Record<string, unknown>
    : {};
  const value = languages.join(",");
  preferences.intl = { ...intl, accept_languages: value, selected_languages: value };
  const temporary = `${preferencesPath}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(preferences), { mode: 0o600 });
  await rename(temporary, preferencesPath);
}

async function readNativeMetadata(page: Page): Promise<UserAgentMetadata> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { connection: "close", "content-type": "text/html" });
    response.end("<!doctype html><title>runtime probe</title>");
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to bind metadata probe");
    await page.goto(`http://127.0.0.1:${address.port}/`, {
      waitUntil: "domcontentloaded",
      timeout: 5_000,
    });
    const metadata = await page.evaluate(async () => {
      const data = (navigator as Navigator & {
        userAgentData?: {
          brands: UserAgentBrandVersion[];
          mobile: boolean;
          platform: string;
          getHighEntropyValues(hints: string[]): Promise<UserAgentMetadata>;
        };
      }).userAgentData;
      if (!data) return undefined;
      const highEntropy = await data.getHighEntropyValues([
        "architecture",
        "bitness",
        "fullVersionList",
        "model",
        "platformVersion",
        "wow64",
      ]);
      return { ...highEntropy, brands: data.brands, mobile: data.mobile, platform: data.platform };
    });
    if (!metadata) throw new Error("Browser does not expose User-Agent Client Hints");
    return metadata;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

function navigatorPlatform(platform: string): string {
  if (platform === "Windows") return "Win32";
  if (platform === "macOS") return "MacIntel";
  return "Linux x86_64";
}

/** A prepared Chrome executable/profile and its page-level compatibility policy. */
export class BrowserRuntime {
  readonly executablePath: string;
  readonly userDataDir: string;
  readonly headless: boolean;
  readonly locale: string;
  readonly languages: string[];
  readonly screen: BrowserScreenOptions | false;
  readonly hardwareAcceleration: boolean;

  private constructor(private readonly options: BrowserRuntimeOptions) {
    this.executablePath = resolve(options.executablePath);
    this.userDataDir = resolve(options.userDataDir);
    this.headless = options.headless ?? true;
    this.locale = options.locale ?? "zh-CN";
    this.languages = options.languages ?? [...DEFAULT_LANGUAGES];
    this.screen = options.screen === undefined ? DEFAULT_SCREEN : options.screen;
    this.hardwareAcceleration = options.hardwareAcceleration ?? true;
  }

  static async initialize(options: BrowserRuntimeOptions): Promise<BrowserRuntime> {
    const runtime = new BrowserRuntime(options);
    await access(runtime.executablePath);
    await mkdir(runtime.userDataDir, { recursive: true });
    await writeLanguagePreferences(runtime.userDataDir, runtime.languages);
    return runtime;
  }

  static async fromManifest(
    manifestPath: string,
    options: Omit<BrowserRuntimeOptions, "executablePath">,
  ): Promise<BrowserRuntime> {
    const absoluteManifest = resolve(manifestPath);
    const manifest = JSON.parse(await readFile(absoluteManifest, "utf8")) as BrowserRuntimeManifest;
    if (!manifest.executablePath) throw new Error("Browser runtime manifest lacks executablePath");
    const executablePath = isAbsolute(manifest.executablePath)
      ? manifest.executablePath
      : resolve(dirname(absoluteManifest), manifest.executablePath);
    return BrowserRuntime.initialize({ ...options, executablePath });
  }

  async launch(): Promise<Browser> {
    const chromeArgs = [
      ...(this.headless && this.screen
        ? [`--window-size=${this.screen.width},${this.screen.height}`]
        : this.headless ? [] : ["--start-maximized", "--ozone-platform=x11"]),
      ...(this.headless && this.hardwareAcceleration
        ? ["--use-gl=angle", "--use-angle=gl"]
        : []),
      `--lang=${this.locale}`,
      "--disable-blink-features=AutomationControlled",
      ...(this.options.args ?? []),
    ];
    return puppeteer.launch({
      executablePath: this.executablePath,
      userDataDir: this.userDataDir,
      headless: this.headless,
      defaultViewport: null,
      env: {
        ...process.env,
        ...this.options.env,
        LANG: "zh_CN.UTF-8",
        LANGUAGE: "zh_CN:zh",
        LC_MESSAGES: "zh_CN.UTF-8",
      },
      ignoreDefaultArgs: [...IGNORED_DEFAULT_ARGS],
      args: chromeArgs,
    });
  }

  async createPage(browser: Browser): Promise<Page> {
    const page = await browser.newPage();
    const originalUserAgent = await browser.userAgent();
    const metadata = await readNativeMetadata(page);
    const version = (await browser.version()).match(/Chrome\/([\d.]+)/)?.[1];
    if (!version) throw new Error("Unable to read Chrome version");
    const client = await page.createCDPSession();
    await client.send("Page.enable");
    if (this.headless && this.screen) {
      await client.send("Emulation.setDeviceMetricsOverride", {
        width: this.screen.width,
        height: this.screen.viewportHeight,
        deviceScaleFactor: this.screen.deviceScaleFactor,
        mobile: false,
        screenWidth: this.screen.width,
        screenHeight: this.screen.height,
        positionX: 0,
        positionY: 0,
      });
    }
    await client.send("Network.setUserAgentOverride", {
      userAgent: originalUserAgent.replace("HeadlessChrome/", "Chrome/"),
      acceptLanguage: this.languages.join(","),
      platform: navigatorPlatform(metadata.platform),
      userAgentMetadata: {
        brands: metadata.brands,
        fullVersionList: metadata.fullVersionList ?? metadata.brands,
        fullVersion: version,
        platform: metadata.platform,
        platformVersion: metadata.platformVersion ?? "",
        architecture: metadata.architecture ?? "x86",
        model: metadata.model ?? "",
        mobile: metadata.mobile,
        bitness: metadata.bitness ?? "64",
        wow64: metadata.wow64 ?? false,
      },
    });
    await client.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => { const __name = (target) => target; return (${pageCompatibilityScript.toString()})(); })()`,
    });
    return page;
  }
}
