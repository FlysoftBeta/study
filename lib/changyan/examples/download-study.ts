import { resolve } from "node:path";
import { AccountSession, Session } from "../src/index.js";

const harPath = resolve(
  process.env.CHANGYAN_HAR ?? "discoveries/classstudy/classstudy.har",
);
const outputDirectory = resolve(
  process.env.CHANGYAN_OUTPUT_DIR ?? "downloads/classstudy-ts",
);
const subjectName = process.env.CHANGYAN_SUBJECT ?? "语文";

const session = process.env.CHANGYAN_SESSION
  ? (await AccountSession.load(resolve(process.env.CHANGYAN_SESSION))).changyan
  : await Session.fromHar(harPath);
const study = session.api().study;
const subject = await study.subjects.byName(subjectName);
if (!subject) throw new Error(`Subject not found: ${subjectName}`);

const subjectMetadata = await subject.metadata;
const page = await subject.materials.page({ state: "pending" });
const candidates = (await Promise.all(page.items.map(async (material) => ({
  material,
  metadata: await material.metadata,
})))).filter(({ metadata }) => (metadata.sizeBytes ?? 0) > 0);
if (!candidates.length) {
  throw new Error(`No downloadable material in first ${subjectMetadata.name} page`);
}
const selected = candidates.reduce((smallest, item) =>
  (item.metadata.sizeBytes ?? Infinity) < (smallest.metadata.sizeBytes ?? Infinity) ? item : smallest
);
const result = await selected.material.downloadTo(outputDirectory);
console.log(JSON.stringify({
  subject: subjectMetadata,
  total: page.total,
  material: selected.metadata,
  download: { path: result.path, bytes: result.bytes, md5: result.md5, verified: result.verified },
}, null, 2));
