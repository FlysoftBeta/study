#!/usr/bin/env node
import { mkdir, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Session } from "../session.js";
import type { SubjectQuestionExport } from "../types.js";
import { numberArg, parseArgs, stringArg } from "./args.js";

const SUBJECT_SLUGS: Record<string, string> = {
  语文: "chinese",
  数学: "math",
  英语: "english",
  物理: "physics",
  化学: "chemistry",
  生物: "biology",
  政治: "politics",
  历史: "history",
  地理: "geography",
};

const args = parseArgs();
const limit = numberArg(args, "limit", 200);
const pageSize = numberArg(args, "page-size", 20);
const outputDirectory = resolve(stringArg(args, "out") ?? "data/questions");
const wantedSubject = stringArg(args, "subject");
const sessionPath = resolve(stringArg(args, "session") ?? ".xinjiaoyu/session.json");
const session = Session.fromEnv() ?? (await Session.load(sessionPath));
const client = session.api();

await mkdir(outputDirectory, { recursive: true });
const available = await client.subjects.all;
const selected = wantedSubject
  ? available.filter(
      (subject) =>
        subject.name === wantedSubject || subject.id === wantedSubject,
    )
  : available.filter((subject) => subject.name in SUBJECT_SLUGS);
if (selected.length === 0) throw new Error(`没有找到学科 ${wantedSubject ?? ""}`.trim());

for (const subjectInfo of selected) {
  const subject = await client.subjects.byId(subjectInfo.id);
  const questions = [];
  const seen = new Set<string>();
  console.log(`[${subjectInfo.name}] 开始抓取，分页大小 ${pageSize}...`);
  for await (const question of subject.questions.take(limit, { pageSize })) {
    if (seen.has(question.id)) continue;
    seen.add(question.id);
    questions.push(question);
    if (questions.length % pageSize === 0 || questions.length === limit) {
      console.log(`[${subjectInfo.name}] ${questions.length}/${limit}`);
    }
  }

  const document: SubjectQuestionExport = {
    schemaVersion: 2,
    source: "xinjiaoyu",
    downloadedAt: new Date().toISOString(),
    subject: subjectInfo,
    requestedCount: limit,
    count: questions.length,
    questions: questions.slice(0, limit),
  };
  const slug = SUBJECT_SLUGS[subjectInfo.name] ?? subjectInfo.id;
  const destination = resolve(outputDirectory, `${subjectInfo.id}-${slug}.json`);
  const temporary = `${destination}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`);
  await rename(temporary, destination);
  console.log(`[${subjectInfo.name}] 已写入 ${destination}`);
}
