import type { Question, RawQuestion } from "./types.js";

const URL_PATTERN = /(?:src|href)=["']([^"']+)["']/gi;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function mediaUrls(values: string[]): string[] {
  const urls = new Set<string>();
  for (const value of values) {
    if (/^https?:\/\//i.test(value)) urls.add(value);
    for (const match of value.matchAll(URL_PATTERN)) {
      const url = match[1];
      if (url && /^https?:\/\//i.test(url)) urls.add(url);
    }
  }
  return [...urls];
}

/** Convert the verbose service response into the stable, user-facing model. */
export function normalizeQuestion(raw: RawQuestion): Question {
  const optionsHtml = Array.isArray(raw.optionsList) ? raw.optionsList.map(text) : [];
  const analysisParts = [
    text(raw.decipherment),
    ...(Array.isArray(raw.answerExplanation) ? raw.answerExplanation.map(text) : []),
  ].filter(Boolean);
  const children = Array.isArray(raw.childrenQuestions)
    ? raw.childrenQuestions.map(normalizeQuestion)
    : [];
  const listeningTextHtml = text(raw.listeningText);
  const translationHtml = text(raw.chineseText);
  const subtypeId = text(raw.secondTypeId);
  const subtypeName = text(raw.secondTypeName);
  const ownMedia = mediaUrls([
    text(raw.content),
    text(raw.answer),
    ...analysisParts,
    listeningTextHtml,
    translationHtml,
    text(raw.questionAudio),
    text(raw.questionVideo),
    ...optionsHtml,
  ]);

  return {
    id: text(raw.id),
    questionType: {
      id: text(raw.typeId),
      name: text(raw.typeName),
      ...(subtypeId || subtypeName
        ? { subtype: { id: subtypeId, name: subtypeName } }
        : {}),
    },
    difficulty: { id: text(raw.difficultyId), name: text(raw.difficultyName) },
    isSubjective: Boolean(raw.isSubjective),
    stemHtml: text(raw.content),
    optionsHtml,
    answerHtml: text(raw.answer),
    analysisHtml: analysisParts.join("\n"),
    ...(listeningTextHtml ? { listeningTextHtml } : {}),
    ...(translationHtml ? { translationHtml } : {}),
    children,
    tags: (Array.isArray(raw.tagFeatureInfo) ? raw.tagFeatureInfo : []).map((tag) => ({
      id: text(tag.tagId),
      name: text(tag.tagName),
      category: text(tag.tagDimensionName),
    })),
    sources: (Array.isArray(raw.sourceFeatureInfo) ? raw.sourceFeatureInfo : []).map((source) => ({
      id: text(source.sourceId),
      name: text(source.sourceName),
      note: text(source.sourceFullNote) || text(source.sourceShortNote),
    })),
    mediaUrls: [...new Set([...ownMedia, ...children.flatMap((child) => child.mediaUrls)])],
  };
}
