export interface SessionData {
  token: string;
  accessToken: string;
  cookie?: string;
  clientSessionId?: string;
  safeCode?: string;
  userAgent?: string;
  acceptLanguage?: string;
  secChUa?: string;
  secChUaMobile?: string;
  secChUaPlatform?: string;
  capturedAt?: string;
}

export interface SessionInit {
  token?: string;
  authorization?: string;
  accessToken?: string;
  accesstoken?: string;
  cookie?: string;
  clientSessionId?: string;
  safeCode?: string;
  userAgent?: string;
  acceptLanguage?: string;
  secChUa?: string;
  secChUaMobile?: string;
  secChUaPlatform?: string;
  capturedAt?: string;
}

export interface APIClientOptions {
  baseUrl?: string;
  stageId?: string;
  rateLimit?: Partial<RateLimitOptions>;
  fetch?: typeof globalThis.fetch;
}

export interface RateLimitOptions {
  concurrency: number;
  minIntervalMs: number;
  jitterMs: number;
  maxRetries: number;
  retryBaseMs: number;
}

export interface Subject {
  id: string;
  name: string;
  stage: string;
}

export interface QuestionType {
  id: string;
  name: string;
  isSubjective: boolean;
  children: QuestionType[];
}

export interface Textbook {
  id: string;
  name: string;
  edition?: string;
  grade?: string;
  semester?: string;
}

export interface CatalogItem {
  id: string;
  title: string;
  children: CatalogItem[];
}

export interface QuestionQuery {
  page?: number;
  pageSize?: number;
  search?: string;
  textbookId?: string;
  difficultyIds?: string[];
  sortOrder?: "newest" | "oldest";
}

export interface Page<T> {
  page: number;
  pageSize: number;
  pageCount: number;
  /** Total matching items reported by the search backend. */
  total: number;
  /** Items accessible through the paginated endpoint (currently capped by the service). */
  accessibleTotal: number;
  items: T[];
}

export interface RawTagInfo {
  tagId: string;
  tagName: string;
  tagDimensionId: string;
  tagDimensionName: string;
  tagSystemId: string;
  tagSystemName: string;
  tagLevel: number;
  [key: string]: unknown;
}

export interface RawSourceInfo {
  sourceId: string;
  sourceName?: string;
  sourceFullNote?: string;
  sourceShortNote?: string;
  [key: string]: unknown;
}

/** Raw service shape returned by rawPage()/takeRaw(). */
export interface RawQuestion {
  id: string;
  content: string;
  optionsList: string[];
  answer: string;
  decipherment: string;
  answerExplanation: string[];
  listeningText: string;
  chineseText: string;
  typeId: string;
  typeName: string;
  secondTypeId: string | null;
  secondTypeName: string;
  difficultyId: string;
  difficultyName: string;
  isSubjective: boolean;
  childrenQuestions: RawQuestion[] | null;
  tagFeatureInfo: RawTagInfo[];
  sourceFeatureInfo: RawSourceInfo[];
  questionAudio: string | null;
  questionVideo: string | null;
  [key: string]: unknown;
}

export interface QuestionTag {
  id: string;
  name: string;
  category: string;
}

export interface QuestionSource {
  id: string;
  name: string;
  note: string;
}

export interface Question {
  id: string;
  questionType: {
    id: string;
    name: string;
    subtype?: { id: string; name: string };
  };
  difficulty: { id: string; name: string };
  isSubjective: boolean;
  stemHtml: string;
  optionsHtml: string[];
  answerHtml: string;
  analysisHtml: string;
  listeningTextHtml?: string;
  /** Modern-Chinese translation/reference text supplied for poetry and classical Chinese. */
  translationHtml?: string;
  children: Question[];
  tags: QuestionTag[];
  sources: QuestionSource[];
  mediaUrls: string[];
}

export interface SubjectQuestionExport {
  schemaVersion: 2;
  source: "xinjiaoyu";
  downloadedAt: string;
  subject: Subject;
  requestedCount: number;
  count: number;
  questions: Question[];
}
