#!/usr/bin/env node
import { resolve } from "node:path";
import { BrowserAuthClient } from "../browser-auth-client.js";
import { BrowserRuntime } from "../browser-runtime.js";
import { parseArgs, stringArg } from "./args.js";

const args = parseArgs();
const username = process.env.XINJIAOYU_USERNAME;
const password = process.env.XINJIAOYU_PASSWORD;
if (!username || !password) {
  throw new Error("Set XINJIAOYU_USERNAME and XINJIAOYU_PASSWORD before login");
}

const profile = resolve(
  stringArg(args, "profile")
    ?? process.env.XINJIAOYU_BROWSER_PROFILE
    ?? ".xinjiaoyu/browser-profile",
);
const runtimeOptions = {
  userDataDir: profile,
  headless: !args.has("headed"),
};
const executablePath = stringArg(args, "browser") ?? process.env.XINJIAOYU_BROWSER;
const runtime = executablePath
  ? await BrowserRuntime.initialize({ ...runtimeOptions, executablePath })
  : await BrowserRuntime.fromManifest(
    resolve(
      stringArg(args, "runtime")
        ?? process.env.XINJIAOYU_BROWSER_RUNTIME
        ?? ".xinjiaoyu/browser-runtime/runtime.json",
    ),
    runtimeOptions,
  );

const session = await new BrowserAuthClient(runtime).login({ username, password });
const output = resolve(stringArg(args, "out") ?? ".xinjiaoyu/session.json");
await session.save(output);
console.log(`Session saved to ${output}`);
