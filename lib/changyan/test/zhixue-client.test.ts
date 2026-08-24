import assert from "node:assert/strict";
import test from "node:test";
import { ZhixueSession } from "../src/zhixue-session.js";

function session(): ZhixueSession {
  return new ZhixueSession({
    token: "cas-token",
    accountId: "parent",
    studentId: "student",
    classId: "class",
    schoolId: "school",
    createdAt: "2026-08-22T00:00:00.000Z",
    expiresAt: "2026-08-23T00:00:00.000Z",
  });
}

test("Zhixue homework handles are lazy and list metadata is hydrated", async () => {
  const calls: Array<{ url: URL; body: Record<string, unknown>; headers: Headers }> = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url, body, headers: new Headers(init?.headers) });
    return Response.json({
      code: "000000",
      result: {
        totalPages: 1,
        totalElements: 1,
        page: 1,
        size: 10,
        content: [{
          id: "student-homework",
          hwId: "homework",
          title: "资料作业",
          hwType: 107,
          hwTypeName: "习惯练习",
          subjectCode: "06",
          subjectName: "化学",
          classId: "class",
          commit: false,
          homeworkState: { stateCode: 5, stateName: "作答" },
        }],
      },
    });
  };
  const client = session().api({ fetch, now: () => 123 });
  const constructed = client.homework("homework");
  assert.equal(calls.length, 0);
  assert.equal(client.homework("homework"), constructed);

  const page = await client.homeworks.page();
  assert.equal(page.items[0], constructed);
  assert.deepEqual(await constructed.metadata, {
    id: "homework",
    studentHomeworkId: "student-homework",
    title: "资料作业",
    subject: { code: "06", name: "化学" },
    type: { code: 107, name: "习惯练习" },
    classId: "class",
    state: { bucket: "active", code: 5, name: "作答", submitted: false },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.headers.get("authorization"), "cas-token");
  assert.equal(calls[0]?.headers.get("user-agent"), "okhttp/3.12.12");
  assert.equal(calls[0]?.headers.get("x-client-type"), "android");
  assert.equal(calls[0]?.headers.get("authbizcode"), "0001");
  assert.deepEqual(calls[0]?.body.base, {
    appId: "OAXI57PG",
    appVersion: "1.8.2588",
    packageName: "com.iflytek.elpmobile.smartlearning",
    sucAccessDeviceId: "b1d5931f855bbe31ed8eb7ba3b9ebfcb",
    sucClientType: "android",
    sysType: "Android",
    sysVersion: "CB-C6-STU",
    udid: "",
  });
  assert.deepEqual(calls[0]?.body.params, { createTime: 123, page: 1, size: 10, status: 0 });

  const h5 = await constructed.h5Page;
  assert.equal(h5?.kind, "habit");
  assert.equal(h5?.route, "/reply");
  assert.equal(calls.length, 1, "hydrated list metadata is enough to construct the H5 page");
  const fragment = new URL(h5!.url).hash;
  const query = new URLSearchParams(fragment.slice(fragment.indexOf("?") + 1));
  assert.equal(query.get("deviceType"), "H5");
  assert.equal(query.get("token"), "cas-token");
  assert.equal(query.get("hwId"), "homework");
  assert.equal(query.get("stuHwId"), "student-homework");
  assert.equal(query.get("studentId"), "student");
  assert.equal(JSON.stringify(h5).includes("cas-token"), false);
  assert.equal(h5!.urlWithoutToken.includes("token="), false);
});

test("Zhixue selects original answer and report H5 entry routes from list state", async () => {
  const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as { params: { status: number } };
    const completed = body.params.status === 1;
    return Response.json({ code: "000000", result: {
      totalPages: 1,
      totalElements: 1,
      page: 1,
      size: 10,
      content: [{
        id: completed ? "completed-stu-hw" : "active-stu-hw",
        hwId: completed ? "completed-hw" : "active-hw",
        title: completed ? "已完成作业" : "待完成作业",
        hwType: 105,
        classId: "class",
        commit: completed,
        homeworkState: completed
          ? { stateCode: 4, stateName: "查看" }
          : { stateCode: 5, stateName: "作答" },
      }],
    } });
  };
  const client = session().api({ fetch });
  const active = (await client.homeworks.page({ bucket: "active" })).items[0]!;
  const completed = (await client.homeworks.page({ bucket: "completed" })).items[0]!;

  const answer = await active.h5Page;
  assert.equal(answer?.kind, "answer");
  assert.equal(answer?.route, "/briefInfo");
  assert.match(answer!.url, /answerSheet\/reply\.html#\/briefInfo\?/);
  assert.match(answer!.urlFor({ layout: "tablet" }), /#\/briefInfoHD\?/);

  const report = await completed.h5Page;
  assert.equal(report?.kind, "report");
  assert.equal(report?.route, "/summary");
  assert.match(report!.url, /homeworkReport\/homework-report\.html#\/summary\?/);
});

test("clock homework attachments combine preview metadata and conversion images", async () => {
  const paths: string[] = [];
  const requests = new Map<string, { body: Record<string, unknown>; headers: Headers }>();
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    paths.push(path);
    requests.set(path, {
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      headers: new Headers(init?.headers),
    });
    if (path.endsWith("/detail")) {
      return Response.json({ code: "000000", result: {
        id: "homework", stuHwId: "student-homework", title: "课件", hwType: 107, classId: "class", questions: [],
      } });
    }
    if (path.endsWith("/attachment/list")) return Response.json({ code: "000000", result: [] });
    if (path.endsWith("/answer/preview")) {
      return Response.json({ code: "000000", result: { hwTopicAttachments: [{
        id: "file", name: "讲义.docx", path: "https://cdn.example/lesson.docx", size: 12, convertedId: "converted",
      }] } });
    }
    if (path.endsWith("/convert/query")) {
      return Response.json({ code: "000000", result: { convertedPaths: ["https://cdn.example/1.png"] } });
    }
    throw new Error(`Unexpected request ${path} ${String(init?.body)}`);
  };
  const homework = session().api({ fetch }).homework("homework");
  const attachments = await homework.attachments;
  assert.equal(attachments.length, 1);
  assert.deepEqual(await attachments[0]!.metadata, {
    id: "file",
    name: "讲义.docx",
    url: "https://cdn.example/lesson.docx",
    sizeBytes: 12,
    convertedId: "converted",
  });
  assert.deepEqual(await attachments[0]!.previewImageUrls, ["https://cdn.example/1.png"]);
  assert.deepEqual(paths, [
    "/hw/homework/attachment/list",
    "/hw/answer/homework/detail",
    "/hw/clock/answer/preview",
    "/hw/common/attachment/convert/query",
  ]);
  const detail = requests.get("/hw/answer/homework/detail")!;
  assert.deepEqual(detail.body.base, {
    appId: "APP", extend: {}, packageName: "", sysType: "", sysVersion: "", udid: "",
  });
  assert.equal(detail.headers.get("origin"), "https://mhw.zhixue.com");
  assert.equal(detail.headers.get("x-requested-with"), "com.iflytek.elpmobile.smartlearning");
  assert.match(detail.headers.get("referer")!, /answerSheet\/reply\.html$/);

  const preview = requests.get("/hw/clock/answer/preview")!;
  const previewBase = preview.body.base as Record<string, unknown>;
  assert.equal(previewBase.Authorization, "cas-token");
  assert.equal(previewBase.sucUserToken, "cas-token");
  assert.equal(previewBase.userId, "student");
  assert.match(preview.headers.get("referer")!, /learningTask\/topic\.html$/);
});
