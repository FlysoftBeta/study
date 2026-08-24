import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

async function firstExisting(paths) {
  const candidates = paths.filter((path) => typeof path === "string" && path.length > 0);
  for (const path of candidates) {
    try {
      await access(path);
      return path;
    } catch {
      // Try the next development/bundled location.
    }
  }
  throw new Error(`Required local file was not found. Checked: ${candidates.join(", ")}`);
}

const libRoot = await firstExisting([
  process.env.STUDYHUB_LIB_ROOT,
  resolve(here, "../../lib"),
  resolve(here, "../lib"),
]);

const moduleAt = (path) => import(pathToFileURL(resolve(libRoot, path)).href);

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function required(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value;
}

async function optional(promise) {
  try {
    return await promise;
  } catch {
    return undefined;
  }
}

function publicSession(session, kind, sso) {
  const data = session.toJSON();
  if (kind === "changyan") {
    return {
      kind,
      userId: data.userId,
      loginName: sso?.loginName,
      createdAt: data.createdAt,
      expiresAt: data.expiresAt,
      expired: session.isExpired,
      renewable: Boolean(sso?.tgt),
    };
  }
  if (kind === "zhixue") {
    return {
      kind,
      accountId: data.accountId,
      loginName: sso?.loginName,
      studentId: data.studentId,
      studentName: data.studentName,
      classId: data.classId,
      schoolId: data.schoolId,
      createdAt: data.createdAt,
      expiresAt: data.expiresAt,
      expired: session.isExpired,
      renewable: Boolean(sso?.tgt),
    };
  }
  return {
    kind,
    capturedAt: data.capturedAt,
    hasCookie: Boolean(data.cookie),
    hasSigningSession: Boolean(data.clientSessionId && data.safeCode),
  };
}

function hasMinimumValidity(session, minimumValidityMs = 5 * 60_000) {
  const expiresAt = Date.parse(session.expiresAt ?? "");
  return Number.isFinite(expiresAt) && expiresAt - Date.now() > minimumValidityMs;
}

async function refreshChangyanAccount(path, force = false) {
  const [{ AccountSession }, { AuthClient }] = await Promise.all([
    moduleAt("changyan/dist/account-session.js"),
    moduleAt("changyan/dist/auth-client.js"),
  ]);
  return AccountSession.update(required(path, "sessionPath"), async (saved) => {
    if (!force && hasMinimumValidity(saved.changyan)) return saved;
    const result = force
      ? await new AuthClient().renew(saved.sso)
      : await new AuthClient().ensureFresh(saved.sso, saved.changyan);
    return saved.withSso(result.sso).withChangyan(result.changyan);
  });
}

async function refreshZhixueAccount(path, force = false) {
  const [{ AccountSession }, { AuthClient }, { ZhixueAuthClient }] = await Promise.all([
    moduleAt("changyan/dist/account-session.js"),
    moduleAt("changyan/dist/auth-client.js"),
    moduleAt("changyan/dist/zhixue-auth-client.js"),
  ]);
  return AccountSession.update(required(path, "sessionPath"), async (saved) => {
    if (!force && hasMinimumValidity(saved.zhixue)) return saved;
    const sso = await new AuthClient().extendForZhixue(saved.sso);
    const zhixue = force
      ? await new ZhixueAuthClient().renew(sso, saved.zhixue)
      : await new ZhixueAuthClient().ensureFresh(sso, saved.zhixue);
    return saved.withSso(sso).withZhixue(zhixue);
  });
}

async function loadAccount(path) {
  const { AccountSession } = await moduleAt("changyan/dist/account-session.js");
  return AccountSession.load(required(path, "sessionPath"));
}

async function loadXinjiaoyu(path) {
  const { Session } = await moduleAt("xinjiaoyu/dist/session.js");
  return Session.load(required(path, "sessionPath"));
}

async function xinjiaoyuBrowserRuntime() {
  const manifestCandidates = [
    process.env.STUDYHUB_XINJIAOYU_RUNTIME,
    resolve(libRoot, "xinjiaoyu/.xinjiaoyu/browser-runtime/runtime.json"),
    resolve(here, "../browser-runtime/runtime.json"),
  ];
  for (const manifestPath of manifestCandidates) {
    if (!manifestPath) continue;
    try {
      await access(manifestPath);
      return { runtimeManifest: manifestPath };
    } catch {
      // Fall back to an installed Chromium-family browser.
    }
  }

  const executablePath = await firstExisting([
    process.env.STUDYHUB_BROWSER,
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    process.env.PROGRAMFILES
      ? resolve(process.env.PROGRAMFILES, "Google/Chrome/Application/chrome.exe")
      : undefined,
    process.env.LOCALAPPDATA
      ? resolve(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe")
      : undefined,
  ]);
  return { executablePath };
}

async function changyan(action, input) {
  const sessionPath = input.sessionPath;
  if (action === "session.statusAll") {
    const account = await loadAccount(sessionPath);
    return {
      changyan: publicSession(account.changyan, "changyan", account.sso),
      zhixue: publicSession(account.zhixue, "zhixue", account.sso),
    };
  }
  if (action === "session.status") {
    const account = await loadAccount(sessionPath);
    return publicSession(account.changyan, "changyan", account.sso);
  }
  if (action === "session.refresh") {
    const account = await refreshChangyanAccount(sessionPath, true);
    return publicSession(account.changyan, "changyan", account.sso);
  }
  if (action === "session.login") {
    const [{ AccountSession }, { AuthClient }, { ZhixueAuthClient }] = await Promise.all([
      moduleAt("changyan/dist/account-session.js"),
      moduleAt("changyan/dist/auth-client.js"),
      moduleAt("changyan/dist/zhixue-auth-client.js"),
    ]);
    const { solveChangyanCaptcha } = await import(new URL("./xinjiaoyu-login.bundle.cjs", import.meta.url));
    const runtime = await xinjiaoyuBrowserRuntime();
    const auth = new AuthClient();
    const result = await auth.login({
      username: required(input.username, "username"),
      password: required(input.password, "password"),
      captchaSolver: (challenge) => solveChangyanCaptcha({
        ...runtime,
        userDataDir: required(input.captchaProfileDir, "captchaProfileDir"),
        challenge,
      }),
    });
    const sso = await auth.extendForZhixue(result.sso);
    const zhixue = await new ZhixueAuthClient().login(sso);
    const account = AccountSession.create(sso, result.changyan, zhixue);
    await account.save(required(sessionPath, "sessionPath"));
    return {
      changyan: publicSession(account.changyan, "changyan", account.sso),
      zhixue: publicSession(account.zhixue, "zhixue", account.sso),
    };
  }

  let account = await loadAccount(sessionPath);
  if (!hasMinimumValidity(account.changyan)) account = await refreshChangyanAccount(sessionPath);
  const session = account.changyan;
  const study = session.api().study;
  if (action === "subjects.list") {
    return Promise.all((await study.subjects.all).map((subject) => subject.metadata));
  }
  if (action === "materials.page") {
    const page = await study.subject(required(input.subjectCode, "subjectCode")).materials.page(object(input.query));
    return { ...page, items: await Promise.all(page.items.map((material) => material.metadata)) };
  }
  if (action === "materials.details") {
    const material = study.material(required(input.materialId, "materialId"));
    const [metadata, preview, remoteMd5, downloadUrl] = await Promise.all([
      material.metadata,
      optional(material.preview),
      optional(material.remoteMd5),
      optional(material.downloadUrl),
    ]);
    return { metadata, preview, remoteMd5, downloadUrl };
  }
  if (action === "materials.download") {
    return study.material(required(input.materialId, "materialId"))
      .downloadTo(required(input.outputDirectory, "outputDirectory"));
  }
  throw new Error(`Unsupported Changyan action: ${action}`);
}

async function zhixue(action, input) {
  const sessionPath = input.sessionPath;
  if (action === "session.status") {
    const account = await loadAccount(sessionPath);
    return publicSession(account.zhixue, "zhixue", account.sso);
  }
  if (action === "session.refresh") {
    const account = await refreshZhixueAccount(sessionPath, true);
    return publicSession(account.zhixue, "zhixue", account.sso);
  }

  let account = await loadAccount(sessionPath);
  if (!hasMinimumValidity(account.zhixue)) account = await refreshZhixueAccount(sessionPath);
  const session = account.zhixue;
  const api = session.api();
  if (action === "subjects.list") return api.homeworks.subjects;
  if (action === "homeworks.page") {
    const page = await api.homeworks.page(object(input.query));
    return { ...page, items: await Promise.all(page.items.map((homework) => homework.metadata)) };
  }
  if (action === "homeworks.details") {
    const homework = api.homework(required(input.homeworkId, "homeworkId"));
    const [metadata, details, submission, attachments, preview, report, reportDetails, h5Page] = await Promise.all([
      homework.metadata,
      homework.details,
      homework.submission,
      homework.attachments,
      optional(homework.preview),
      optional(homework.report),
      optional(homework.reportDetails),
      optional(homework.h5Page),
    ]);
    return {
      metadata,
      details,
      submission,
      preview,
      report,
      reportDetails,
      attachments: await Promise.all(attachments.map(async (attachment) => ({
        ...(await attachment.metadata),
        previewImageUrls: await attachment.previewImageUrls,
      }))),
      h5Page: h5Page ? { ...h5Page.toJSON(), url: h5Page.url } : undefined,
    };
  }
  if (action === "homeworks.downloadAttachments") {
    return api.homework(required(input.homeworkId, "homeworkId"))
      .downloadAttachmentsTo(required(input.outputDirectory, "outputDirectory"));
  }
  if (action === "attachments.download") {
    return api.attachment(object(input.attachment))
      .downloadTo(required(input.outputDirectory, "outputDirectory"));
  }
  throw new Error(`Unsupported Zhixue action: ${action}`);
}

async function xinjiaoyu(action, input) {
  const sessionPath = input.sessionPath;
  if (action === "session.status") return publicSession(await loadXinjiaoyu(sessionPath), "xinjiaoyu");
  if (action === "session.login") {
    const { loginWithBrowser } = await import(new URL("./xinjiaoyu-login.bundle.cjs", import.meta.url));
    const runtime = await xinjiaoyuBrowserRuntime();
    const data = await loginWithBrowser({
      ...runtime,
      userDataDir: required(input.browserProfileDir, "browserProfileDir"),
      username: required(input.username, "username"),
      password: required(input.password, "password"),
      headless: input.headless !== false,
    });
    const { Session } = await moduleAt("xinjiaoyu/dist/session.js");
    const session = Session.from(data);
    await session.save(required(sessionPath, "sessionPath"));
    return publicSession(session, "xinjiaoyu");
  }

  const session = await loadXinjiaoyu(sessionPath);
  const api = session.api({ rateLimit: object(input.rateLimit) });
  if (action === "subjects.list") return api.subjects.all;
  if (action === "subjects.details") {
    const subject = await api.subjects.byId(required(input.subjectId, "subjectId"));
    const [types, books, catalog] = await Promise.all([
      subject.types,
      subject.books,
      subject.catalog(typeof input.textbookId === "string" ? input.textbookId : undefined),
    ]);
    return { subject: subject.info, types, books, catalog };
  }
  if (action === "questions.page" || action === "questions.rawPage") {
    const subject = await api.subjects.byId(required(input.subjectId, "subjectId"));
    return action.endsWith("rawPage")
      ? subject.questions.rawPage(object(input.query))
      : subject.questions.page(object(input.query));
  }
  if (action === "questions.export") {
    const subject = await api.subjects.byId(required(input.subjectId, "subjectId"));
    const limit = Number(input.limit ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("limit must be between 1 and 1000");
    const questions = [];
    for await (const question of subject.questions.take(limit, object(input.query))) questions.push(question);
    const outputPath = required(input.outputPath, "outputPath");
    await mkdir(dirname(outputPath), { recursive: true });
    const result = {
      schemaVersion: 2,
      source: "xinjiaoyu",
      downloadedAt: new Date().toISOString(),
      subject: subject.info,
      requestedCount: limit,
      count: questions.length,
      questions,
    };
    await writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
    return { outputPath, count: questions.length };
  }
  throw new Error(`Unsupported Xinjiaoyu action: ${action}`);
}

async function dispatch(request) {
  const service = required(request.service, "service");
  const action = required(request.action, "action");
  const input = object(request.input);
  if (service === "changyan") return changyan(action, input);
  if (service === "zhixue") return zhixue(action, input);
  if (service === "xinjiaoyu") return xinjiaoyu(action, input);
  throw new Error(`Unsupported service: ${service}`);
}

let raw = "";
for await (const chunk of process.stdin) raw += chunk;

try {
  const result = await dispatch(JSON.parse(raw));
  process.stdout.write(JSON.stringify({ ok: true, result }));
} catch (error) {
  process.stdout.write(JSON.stringify({
    ok: false,
    error: {
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
      code: error && typeof error === "object" && "code" in error ? error.code : undefined,
      status: error && typeof error === "object" && "status" in error ? error.status : undefined,
    },
  }));
}
