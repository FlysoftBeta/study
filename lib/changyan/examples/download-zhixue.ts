import { resolve } from "node:path";
import { AccountSession, AuthClient, ZhixueAuthClient } from "../src/index.js";

const sessionPath = resolve(process.env.CHANGYAN_SESSION ?? ".changyan/account-session.json");
const outputDirectory = resolve(process.env.ZHIXUE_OUTPUT_DIR ?? "downloads/zhixue");

const auth = new ZhixueAuthClient();
const account = await AccountSession.update(sessionPath, async (saved) => {
  if (Date.parse(saved.zhixue.expiresAt) - Date.now() > 5 * 60_000) return saved;
  const sso = await new AuthClient().extendForZhixue(saved.sso);
  const session = await auth.renew(sso, saved.zhixue);
  return saved.withSso(sso).withZhixue(session);
});
const session = account.zhixue;

const client = session.api();
const page = await client.homeworks.page({ bucket: "active", pageSize: 20 });
let selected: { homework: (typeof page.items)[number]; attachment: Awaited<(typeof page.items)[number]["attachments"]>[number] } | undefined;
for (const homework of page.items) {
  const attachments = await homework.attachments;
  if (attachments[0]) {
    selected = { homework, attachment: attachments[0] };
    break;
  }
}
if (!selected) throw new Error("No downloadable attachment in the first active-homework page");

const [homework, attachment] = await Promise.all([
  selected.homework.metadata,
  selected.attachment.metadata,
]);
const result = await selected.attachment.downloadTo(outputDirectory);

console.log(JSON.stringify({
  totalActiveHomeworks: page.totalItems,
  homework,
  attachment,
  download: { path: result.path, bytes: result.bytes, md5: result.md5 },
}, null, 2));
