export interface SessionData {
  token: string;
  userId: string;
  expiresAt?: string;
  createdAt?: string;
}

export interface SsoSessionData {
  tgt: string;
  at: string;
  userId: string;
  loginName?: string;
}

export interface AccountSessionData {
  version: 2;
  sso: SsoSessionData;
  changyan: SessionData;
  zhixue: ZhixueSessionData;
}

export interface APIClientOptions {
  fetch?: typeof globalThis.fetch;
  gatewayUrl?: string;
  timeoutMs?: number;
  now?: () => number;
  nonce?: () => string;
}

export interface CaptchaSeccode {
  captchaOutput: string;
  genTime: string;
  lotNumber: string;
  passToken: string;
}

export interface CaptchaChallenge {
  captchaId: string;
  challenge: string;
  loadUrl: string;
  verifyUrl: string;
  apiServers: string[];
  staticServers: string[];
}

export type CaptchaSolver = (challenge: CaptchaChallenge) => Promise<CaptchaSeccode>;

export interface LoginOptions {
  username: string;
  password?: string;
  encryptedPassword?: string;
  captchaSolver?: CaptchaSolver;
}

export interface StudySubjectInfo {
  code: string;
  name: string;
  hasPendingMaterials: boolean;
}

export interface StudyMaterialInfo {
  id: string;
  name: string;
  extension?: string;
  sizeBytes?: number;
  md5?: string;
  resourceType?: number;
  sourceUrl?: string;
  previewUrl?: string;
  mobilePreviewUrl?: string;
  thumbnailUrl?: string;
  subject?: { code?: string; name?: string };
  sharedBy?: { id?: string; name?: string };
  sharedAt?: number;
  learningState?: "pending" | "learned" | "unknown";
  learningPhase?: "before-class" | "in-class" | "after-class" | "unknown";
  learningTaskId?: string;
  taskId?: string;
  taskEndsAt?: number;
}

export type StudyMaterialType =
  | "all"
  | "courseware"
  | "document"
  | "video"
  | "audio"
  | "image"
  | "other";

export interface StudyMaterialListOptions {
  state?: "pending" | "learned";
  type?: StudyMaterialType;
  page?: number;
  startDate?: string;
  endDate?: string;
}

export interface StudyPage<T> {
  page: number;
  pageSize: 15;
  total: number;
  items: T[];
}

export interface DownloadResult {
  material: StudyMaterialInfo;
  path: string;
  bytes: number;
  md5: string;
  verified: boolean;
}

export interface ZhixueSessionData {
  token: string;
  accountId: string;
  studentId: string;
  studentName?: string;
  classId?: string;
  schoolId?: string;
  gradeCode?: string;
  phaseCode?: string;
  cookies?: Record<string, string>;
  createdAt: string;
  expiresAt: string;
}

export interface ZhixueClientOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  now?: () => number;
}

export interface ZhixueSubjectInfo {
  code: string;
  name: string;
  sort?: number;
}

export type ZhixueHomeworkBucket = "active" | "completed";

export interface ZhixueHomeworkListOptions {
  bucket?: ZhixueHomeworkBucket;
  page?: number;
  pageSize?: number;
  before?: number;
}

export interface ZhixuePage<T> {
  page: number;
  pageSize: number;
  totalPages: number;
  totalItems: number;
  items: T[];
}

export interface ZhixueHomeworkInfo {
  id: string;
  studentHomeworkId?: string;
  title: string;
  description?: string;
  subject?: { code?: string; name?: string };
  type?: { code?: number; name?: string; queryType?: string };
  schoolId?: string;
  classId?: string;
  gradeCode?: string;
  phaseCode?: string;
  createdAt?: number;
  updatedAt?: number;
  startsAt?: number;
  endsAt?: number;
  submittedAt?: number;
  submittedDurationSeconds?: number;
  score?: number;
  totalScore?: number;
  state?: {
    bucket?: ZhixueHomeworkBucket;
    code?: number;
    name?: string;
    submitted?: boolean;
    completionCode?: number;
    correctionCode?: number;
  };
  allowMakeup?: boolean;
}

export interface ZhixueHomeworkDetails extends ZhixueHomeworkInfo {
  questions: Array<Record<string, unknown>>;
  publishAnswerType?: number;
  showAnswer?: boolean;
  reviseType?: number;
}

export interface ZhixueSubmissionInfo {
  id: string;
  homeworkId: string;
  status?: number;
  committed?: boolean;
  beganAt?: number;
  endsAt?: number;
  score?: number;
  totalScore?: number;
  correctedQuestions?: number;
  totalQuestions?: number;
}

export interface ZhixueAttachmentInfo {
  id?: string;
  name: string;
  url: string;
  extension?: string;
  sizeBytes?: number;
  convertedId?: string;
  previewImageUrls?: string[];
  createdAt?: number;
}

export interface ZhixueAttachmentDownloadResult {
  attachment: ZhixueAttachmentInfo;
  path: string;
  bytes: number;
  md5: string;
}

export interface ZhixueHomeworkReport {
  kind: "standard" | "spoken";
  homeworkId: string;
  studentHomeworkId?: string;
  title?: string;
  studentScore?: number;
  totalScore?: number;
  scoreRate?: number;
  averageScore?: number;
  maximumScore?: number;
  rank?: number;
  submittedAt?: number;
  submittedDurationSeconds?: number;
  attachments: ZhixueAttachmentInfo[];
  questions: Array<Record<string, unknown>>;
}

export interface ZhixueHomeworkReportDetails {
  title?: string;
  description?: string;
  showAnswers?: boolean;
  questionAttachments: ZhixueAttachmentInfo[];
  answerAttachments: ZhixueAttachmentInfo[];
  questions: Array<Record<string, unknown>>;
}

export type ZhixueHomeworkPageKind = "answer" | "report" | "habit";

export interface ZhixueHomeworkPageUrlOptions {
  /** Include the current CAS JWT. Enabled by default so the URL can be opened directly. */
  authenticated?: boolean;
  /** Select the original phone layout or the wider HD/tablet layout. */
  layout?: "mobile" | "tablet";
}

export interface ZhixueHomeworkPageInfo {
  kind: ZhixueHomeworkPageKind;
  documentUrl: string;
  route: string;
  /** H5 route parameters. The CAS JWT is deliberately not exposed here. */
  query: Readonly<Record<string, string>>;
  expiresAt: string;
}
