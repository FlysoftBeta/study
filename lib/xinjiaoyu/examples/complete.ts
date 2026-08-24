import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  BrowserAuthClient,
  BrowserRuntime,
  Session,
  XinjiaoyuAuthError,
} from "../src/index.js";
import { loadEnvFile } from "node:process";

try {
  loadEnvFile();
} catch (error) {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
    throw error;
}

const temporaryDirectory =
  process.env.XINJIAOYU_TEMP_DIR ?? "/tmp/xinjiaoyu-example";
const sessionPath =
  process.env.XINJIAOYU_SESSION_PATH ??
  join(temporaryDirectory, "session.json");
const profilePath =
  process.env.XINJIAOYU_BROWSER_PROFILE ??
  join(temporaryDirectory, "browser-profile");
const runtimeManifest = resolve(
  process.env.XINJIAOYU_BROWSER_RUNTIME ??
    ".xinjiaoyu/browser-runtime/runtime.json",
);
const subjectName = process.env.XINJIAOYU_SUBJECT ?? "语文";
const limit = Number(process.env.XINJIAOYU_LIMIT ?? 10);
const outputPath =
  process.env.XINJIAOYU_OUTPUT_PATH ??
  join(temporaryDirectory, `${subjectName}-questions.json`);

if (!Number.isInteger(limit) || limit <= 0) {
  throw new Error("XINJIAOYU_LIMIT must be a positive integer");
}

await mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });

async function login(): Promise<Session> {
  const username = process.env.XINJIAOYU_USERNAME;
  const password = process.env.XINJIAOYU_PASSWORD;
  if (!username || !password) {
    throw new Error(
      "No reusable Session was found. Set XINJIAOYU_USERNAME and XINJIAOYU_PASSWORD to login.",
    );
  }

  const runtime = await BrowserRuntime.fromManifest(runtimeManifest, {
    userDataDir: profilePath,
    headless: false,
  });
  const session = await new BrowserAuthClient(runtime).login({
    username,
    password,
  });
  await session.save(sessionPath);
  console.log(`Authenticated; Session saved to ${sessionPath}`);
  return session;
}

async function loadSession(): Promise<Session | undefined> {
  try {
    const session = await Session.load(sessionPath);
    console.log(`Reusing Session from ${sessionPath}`);
    return session;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`Stored Session is unusable: ${String(error)}`);
    }
    return undefined;
  }
}

let session = await loadSession();
let api = session?.api();
let subjects;

if (api) {
  try {
    // This lightweight request also verifies that the saved Session is still valid.
    subjects = await api.subjects.all;
  } catch (error) {
    if (!(error instanceof XinjiaoyuAuthError)) throw error;
    console.log("Stored Session expired; authenticating again...");
    session = undefined;
    api = undefined;
  }
}

if (!session || !api) {
  session = await login();
  api = session.api();
  subjects = await api.subjects.all;
}

const subjectInfo = subjects?.find(
  (item) => item.name === subjectName || item.id === subjectName,
);
if (!subjectInfo) {
  throw new Error(`Subject not found: ${subjectName}`);
}

const subject = await api.subjects.byId(subjectInfo.id);
const questions = [];
for await (const question of subject.questions.take(limit, {
  pageSize: Math.min(limit, 20),
})) {
  questions.push(question);
}

const output = {
  downloadedAt: new Date().toISOString(),
  subject: subject.info,
  count: questions.length,
  questions,
};
await writeFile(outputPath, `${JSON.stringify(output, null, 2)}\n`);
console.log(
  `Downloaded ${questions.length} ${subject.info.name} questions to ${outputPath}`,
);
