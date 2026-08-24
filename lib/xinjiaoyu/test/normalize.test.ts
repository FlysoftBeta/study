import assert from "node:assert/strict";
import test from "node:test";
import { normalizeQuestion } from "../src/normalize.js";
import type { RawQuestion } from "../src/types.js";

test("题目规范化保留 HTML、子题、标签、来源并汇总媒体", () => {
  const child = {
    id: "child",
    content: '<p>子题<img src="https://cdn.example/child.svg"></p>',
    optionsList: ["A", "B"],
    answer: "A",
    decipherment: "解析",
    answerExplanation: [],
    listeningText: "",
    chineseText: "<p>参考译文</p>",
    typeId: "1",
    typeName: "选择题",
    secondTypeId: null,
    secondTypeName: "",
    difficultyId: "2",
    difficultyName: "中档",
    isSubjective: false,
    childrenQuestions: null,
    tagFeatureInfo: [],
    sourceFeatureInfo: [],
    questionAudio: null,
    questionVideo: null,
  } satisfies RawQuestion;
  const root = {
    ...child,
    id: "root",
    content: '<p>材料<img src="https://cdn.example/root.png"></p>',
    childrenQuestions: [child],
    tagFeatureInfo: [
      {
        tagId: "t1",
        tagName: "知识点",
        tagDimensionId: "d1",
        tagDimensionName: "知识",
        tagSystemId: "s1",
        tagSystemName: "高中语文",
        tagLevel: 1,
        typeName: "知识点",
        bookId: null,
      },
    ],
    sourceFeatureInfo: [{ sourceId: "src", sourceName: "测试卷" }],
  } satisfies RawQuestion;

  const normalized = normalizeQuestion(root);
  assert.equal(normalized.children[0]?.answerHtml, "A");
  assert.equal(normalized.children[0]?.analysisHtml, "解析");
  assert.equal(normalized.children[0]?.translationHtml, "<p>参考译文</p>");
  assert.equal(normalized.tags[0]?.name, "知识点");
  assert.equal(normalized.tags[0]?.category, "知识");
  assert.equal(normalized.sources[0]?.name, "测试卷");
  assert.deepEqual(normalized.mediaUrls, [
    "https://cdn.example/root.png",
    "https://cdn.example/child.svg",
  ]);
});
