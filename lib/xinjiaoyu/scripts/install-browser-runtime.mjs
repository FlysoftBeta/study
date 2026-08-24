#!/usr/bin/env node
import { createWriteStream } from "node:fs";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFileSync } from "node:child_process";
import { join, relative, resolve } from "node:path";

const DEFAULT_URL = "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb";

function argument(name) {
  const prefix = `--${name}=`;
  const inline = process.argv.find((value) => value.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const outputDirectory = resolve(
  argument("output")
    ?? process.env.XINJIAOYU_BROWSER_RUNTIME_DIR
    ?? ".xinjiaoyu/browser-runtime",
);
const manifestPath = join(outputDirectory, "runtime.json");
const force = process.argv.includes("--force");

if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error("The bundled installer currently supports Linux x64 only");
}

if (!force) {
  try {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const executablePath = resolve(outputDirectory, manifest.executablePath);
    await access(executablePath);
    console.log(`Browser runtime already exists: ${executablePath}`);
    process.exit(0);
  } catch {
    // Build the missing runtime.
  }
}

await mkdir(outputDirectory, { recursive: true });
const archivePath = join(outputDirectory, `.google-chrome.${process.pid}.deb`);
try {
  const response = await fetch(argument("url") ?? DEFAULT_URL);
  if (!response.ok || !response.body) {
    throw new Error(`Chrome download failed: HTTP ${response.status}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(archivePath, { mode: 0o600 }));
  const packageVersion = execFileSync("dpkg-deb", ["-f", archivePath, "Version"], {
    encoding: "utf8",
  }).trim();
  const installDirectory = join(outputDirectory, `google-chrome-${packageVersion}`);
  if (force) await rm(installDirectory, { recursive: true, force: true });
  await mkdir(installDirectory, { recursive: true });
  execFileSync("dpkg-deb", ["-x", archivePath, installDirectory], { stdio: "inherit" });
  const executablePath = join(installDirectory, "opt/google/chrome/google-chrome");
  const version = execFileSync(executablePath, ["--version"], { encoding: "utf8" }).trim();
  const manifest = {
    executablePath: relative(outputDirectory, executablePath),
    version,
  };
  const temporaryManifest = `${manifestPath}.${process.pid}.tmp`;
  await writeFile(temporaryManifest, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryManifest, manifestPath);
  console.log(`Installed ${version}`);
  console.log(`Manifest: ${manifestPath}`);
} finally {
  await rm(archivePath, { force: true });
}
