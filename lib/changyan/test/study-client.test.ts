import assert from "node:assert/strict";
import test from "node:test";
import { Session } from "../src/session.js";

function session(): Session {
  return new Session({ token: "token", userId: "user" });
}

test("subject and material handles are lazy, stable, and cache metadata", async () => {
  const calls: URL[] = [];
  const headers: Headers[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(url);
    headers.push(new Headers(init?.headers));
    if (url.pathname.endsWith("taskSubjectList")) {
      return Response.json({
        code: 200,
        message: "SUCCESS",
        data: { total: 1, data: [{ subjectCode: "01", subjectName: "语文", hasUnCompleteTask: true }] },
      });
    }
    return Response.json({
      code: 200,
      message: "SUCCESS",
      data: {
        total: 1,
        data: [{ resourceId: "resource-1", resourceName: "资料", extension: "docx" }],
      },
    });
  };
  const study = session().api({ fetch }).study;
  const subject = study.subject("01");
  const material = study.material("resource-1");
  assert.equal(calls.length, 0);
  assert.equal(study.subject("01"), subject);
  assert.equal(study.material("resource-1"), material);

  assert.deepEqual(await subject.metadata, {
    code: "01",
    name: "语文",
    hasPendingMaterials: true,
  });
  assert.equal(calls.length, 1);
  assert.equal(headers[0]?.get("user-agent"), "ShieldAndroidSDK");
  assert.equal(headers[0]?.get("s-auth-appid"), "YFil5acT");
  assert.equal(await subject.metadata, await subject.metadata);
  assert.equal(calls.length, 1);

  assert.deepEqual(await material.metadata, { id: "resource-1", name: "资料", extension: "docx" });
  assert.equal(calls.length, 2);
  assert.match(calls[1]!.pathname, /learnTaskByResId$/);
  assert.equal(calls[1]!.searchParams.get("resourceId"), "resource-1");
  await material.metadata;
  assert.equal(calls.length, 2);
});

test("material pages expose useful metadata without a second detail request", async () => {
  const calls: URL[] = [];
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(url);
    return Response.json({
      code: 200,
      message: "SUCCESS",
      data: {
        total: 1,
        data: [{
          resourceId: "resource-1",
          resourceName: "资料",
          extension: "docx",
          resourceLength: 42,
          resourceMd5: "abc",
          learnState: 0,
          learnPhase: 2,
          unusedServerField: "intentionally omitted from the client model",
        }],
      },
    });
  };
  const study = session().api({
    fetch,
    now: () => 1_787_356_548_000,
    nonce: () => "nonce",
  }).study;
  const page = await study.subject("01").materials.page({
    startDate: "2026-02-22",
    endDate: "2026-08-22",
  });
  assert.deepEqual(await page.items[0]!.metadata, {
    id: "resource-1",
    name: "资料",
    extension: "docx",
    sizeBytes: 42,
    md5: "abc",
    learningState: "pending",
    learningPhase: "after-class",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.searchParams.get("subjectCode"), "01");
  assert.equal(calls[0]!.searchParams.get("learnState"), "0");
  assert.equal(calls[0]!.searchParams.has("extension"), false);
});

test("downloadUrl maps the public id to the non-intuitive resId query", async () => {
  let called: URL | undefined;
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    called = new URL(input instanceof Request ? input.url : String(input));
    return Response.json({
      code: 200,
      message: "SUCCESS",
      data: { fileUrl: "https://cdn.example/file.docx" },
    });
  };
  const material = session().api({ fetch }).study.material("resource-1");
  assert.equal(called, undefined);
  assert.equal(await material.downloadUrl, "https://cdn.example/file.docx");
  assert.equal(called?.searchParams.get("resId"), "resource-1");
  assert.equal(called?.searchParams.has("resourceId"), false);
  assert.equal(called?.searchParams.get("platform"), "changyan");
});
