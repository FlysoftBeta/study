import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, unlink } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ChangyanAuthError, ChangyanError } from "./errors.js";
import type {
  ZhixueAttachmentDownloadResult,
  ZhixueAttachmentInfo,
  ZhixueClientOptions,
  ZhixueHomeworkDetails,
  ZhixueHomeworkInfo,
  ZhixueHomeworkListOptions,
  ZhixueHomeworkPageInfo,
  ZhixueHomeworkPageKind,
  ZhixueHomeworkPageUrlOptions,
  ZhixueHomeworkReport,
  ZhixueHomeworkReportDetails,
  ZhixuePage,
  ZhixueSubjectInfo,
  ZhixueSubmissionInfo,
} from "./types.js";
import type { ZhixueSession } from "./zhixue-session.js";

const HOMEWORK_BASE_URL = "https://mhw.zhixue.com";

type RequestTemplate = "native" | "native-rich" | "webview-answer" | "webview-report" | "webview-habit-rich";

interface RawHomework extends Record<string, unknown> {
  id?: string;
  stuHwId?: string;
  hwId?: string;
  title?: string;
  description?: string;
  subjectCode?: string;
  subjectName?: string;
  hwType?: number;
  hwTypeName?: string;
  hwQueryType?: string;
  schoolId?: string;
  classId?: string;
  gradeCode?: string;
  phaseCode?: string;
  createTime?: number;
  updateTime?: number;
  beginTime?: number;
  endTime?: number;
  endDateTime?: number;
  submittedTime?: number;
  submittedDuration?: number;
  stuScore?: number;
  totalScore?: number;
  status?: number;
  commit?: boolean;
  completeStatus?: number;
  correctStatus?: number;
  homeworkState?: { stateCode?: number; stateName?: string };
  isAllowMakeup?: boolean;
  questions?: Array<Record<string, unknown>>;
  publishAnswerType?: number;
  showAnswer?: boolean;
  reviseType?: number;
}

interface RawAttachment extends Record<string, unknown> {
  id?: string;
  attachmentId?: string;
  name?: string;
  path?: string;
  url?: string;
  extensionName?: string;
  size?: number;
  convertedId?: string;
  createTime?: number;
  imgAttachmentList?: Array<{ path?: string; url?: string }>;
}

/** Read-only Zhixue homework client bound to one parent/student CAS session. */
export class ZhixueClient {
  readonly homeworks: ZhixueHomeworks;
  private readonly repository: ZhixueRepository;

  constructor(readonly session: ZhixueSession, options: ZhixueClientOptions = {}) {
    this.repository = new ZhixueRepository(session, options);
    this.homeworks = ZhixueHomeworks.create(this.repository);
  }

  /** Construct a lazy homework resource from its hwId. No request is made. */
  homework(id: string): ZhixueHomework {
    return this.repository.homework(id);
  }

  /** Wrap attachment metadata from a report as a downloadable resource. No request is made. */
  attachment(metadata: ZhixueAttachmentInfo): ZhixueAttachment {
    return this.repository.attachment(metadata);
  }
}

export class ZhixueHomeworks {
  private constructor(private readonly repository: ZhixueRepository) {}

  /** @internal */
  static create(repository: ZhixueRepository): ZhixueHomeworks {
    return new ZhixueHomeworks(repository);
  }

  /** Subjects for which the current student has homework. */
  get subjects(): Promise<ZhixueSubjectInfo[]> {
    return this.repository.subjects();
  }

  page(options: ZhixueHomeworkListOptions = {}): Promise<ZhixuePage<ZhixueHomework>> {
    return this.repository.homeworkPage(options);
  }
}

export class ZhixueHomework {
  private metadataPromise?: Promise<ZhixueHomeworkInfo>;
  private detailsPromise?: Promise<ZhixueHomeworkDetails>;
  private attachmentsPromise?: Promise<ZhixueAttachment[]>;

  private constructor(
    readonly id: string,
    private readonly repository: ZhixueRepository,
  ) {
    if (!id.trim()) throw new Error("homework id must not be empty");
  }

  /** @internal */
  static create(id: string, repository: ZhixueRepository): ZhixueHomework {
    return new ZhixueHomework(id, repository);
  }

  /** List metadata when available, otherwise the homework detail response. */
  get metadata(): Promise<ZhixueHomeworkInfo> {
    this.metadataPromise ??= this.details;
    return this.metadataPromise;
  }

  /** Full homework definition, including question groups. */
  get details(): Promise<ZhixueHomeworkDetails> {
    this.detailsPromise ??= this.repository.homeworkDetails(this.id);
    return this.detailsPromise;
  }

  /** Current student's submission state and counters. */
  get submission(): Promise<ZhixueSubmissionInfo> {
    return this.repository.submission(this.id);
  }

  /** Assigned files. Clock-task files are resolved through its preview descriptor. */
  get attachments(): Promise<ZhixueAttachment[]> {
    this.attachmentsPromise ??= this.repository.attachments(this);
    return this.attachmentsPromise;
  }

  /** Clock-task preview metadata; undefined for other homework types. */
  get preview(): Promise<Record<string, unknown> | undefined> {
    return this.repository.preview(this);
  }

  /** Normal or spoken homework report selected from the homework type. */
  get report(): Promise<ZhixueHomeworkReport> {
    return this.repository.report(this);
  }

  /** Question-level report. Spoken-homework question details were not captured. */
  get reportDetails(): Promise<ZhixueHomeworkReportDetails | undefined> {
    return this.repository.reportDetails(this);
  }

  /**
   * Original Zhixue H5 entry selected from homework type and submission state.
   * The getter is lazy; unsupported spoken homework currently returns undefined.
   */
  get h5Page(): Promise<ZhixueHomeworkPage | undefined> {
    return this.repository.homeworkPageEntry(this);
  }

  /** Original free-form homework entry, regardless of current list bucket. */
  get answerPage(): Promise<ZhixueHomeworkPage> {
    return this.repository.homeworkPageEntry(this, "answer").then(requirePage);
  }

  /** Original standard homework report entry. */
  get reportPage(): Promise<ZhixueHomeworkPage> {
    return this.repository.homeworkPageEntry(this, "report").then(requirePage);
  }

  /** Original habit/clock-task entry. */
  get habitPage(): Promise<ZhixueHomeworkPage> {
    return this.repository.homeworkPageEntry(this, "habit").then(requirePage);
  }

  async downloadAttachmentsTo(outputDirectory: string): Promise<ZhixueAttachmentDownloadResult[]> {
    return Promise.all((await this.attachments).map((attachment) => attachment.downloadTo(outputDirectory)));
  }

  /** @internal */
  hydrate(metadata: ZhixueHomeworkInfo): void {
    this.metadataPromise ??= Promise.resolve(metadata);
  }
}

/** A directly openable original Zhixue H5 page. JSON serialization never includes the CAS JWT. */
export class ZhixueHomeworkPage implements ZhixueHomeworkPageInfo {
  readonly query: Readonly<Record<string, string>>;
  #token: string;

  private constructor(
    readonly kind: ZhixueHomeworkPageKind,
    readonly documentUrl: string,
    readonly route: string,
    query: Record<string, string>,
    token: string,
    readonly expiresAt: string,
  ) {
    this.query = Object.freeze({ ...query });
    this.#token = token;
  }

  /** @internal */
  static create(
    kind: ZhixueHomeworkPageKind,
    documentUrl: string,
    route: string,
    query: Record<string, string>,
    token: string,
    expiresAt: string,
  ): ZhixueHomeworkPage {
    return new ZhixueHomeworkPage(kind, documentUrl, route, query, token, expiresAt);
  }

  /** Authenticated phone-layout URL. The JWT is in the fragment, so it is not sent with the HTML request. */
  get url(): string {
    return this.urlFor();
  }

  /** Same route without a JWT, useful for logging and diagnostics. It cannot load private homework data. */
  get urlWithoutToken(): string {
    return this.urlFor({ authenticated: false });
  }

  urlFor(options: ZhixueHomeworkPageUrlOptions = {}): string {
    const authenticated = options.authenticated ?? true;
    const layout = options.layout ?? "mobile";
    const query = new URLSearchParams({
      deviceType: "H5",
      webH5: "true",
      fromDevType: layout === "tablet" ? "1" : "0",
      ...(authenticated ? { token: this.#token } : {}),
      ...this.query,
    });
    const route = this.kind === "answer" && layout === "tablet" ? "/briefInfoHD" : this.route;
    return `${this.documentUrl}#${route}?${query}`;
  }

  toJSON(): ZhixueHomeworkPageInfo {
    return {
      kind: this.kind,
      documentUrl: this.documentUrl,
      route: this.route,
      query: this.query,
      expiresAt: this.expiresAt,
    };
  }
}

export class ZhixueAttachment {
  private previewPromise?: Promise<string[]>;

  private constructor(
    private readonly info: ZhixueAttachmentInfo,
    private readonly repository: ZhixueRepository,
  ) {}

  /** @internal */
  static create(info: ZhixueAttachmentInfo, repository: ZhixueRepository): ZhixueAttachment {
    return new ZhixueAttachment(info, repository);
  }

  get metadata(): Promise<ZhixueAttachmentInfo> {
    return Promise.resolve(this.info);
  }

  get previewImageUrls(): Promise<string[]> {
    this.previewPromise ??= this.info.previewImageUrls
      ? Promise.resolve(this.info.previewImageUrls)
      : this.info.convertedId
        ? this.repository.convertedImages(this.info.convertedId)
        : Promise.resolve([]);
    return this.previewPromise;
  }

  downloadTo(outputDirectory: string): Promise<ZhixueAttachmentDownloadResult> {
    return this.repository.downloadAttachment(this.info, outputDirectory);
  }
}

class ZhixueRepository {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly homeworksById = new Map<string, ZhixueHomework>();
  private subjectsPromise?: Promise<ZhixueSubjectInfo[]>;

  constructor(
    private readonly session: ZhixueSession,
    options: ZhixueClientOptions,
  ) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.now = options.now ?? Date.now;
  }

  homework(id: string): ZhixueHomework {
    let homework = this.homeworksById.get(id);
    if (!homework) {
      homework = ZhixueHomework.create(id, this);
      this.homeworksById.set(id, homework);
    }
    return homework;
  }

  attachment(info: ZhixueAttachmentInfo): ZhixueAttachment {
    return ZhixueAttachment.create(info, this);
  }

  subjects(): Promise<ZhixueSubjectInfo[]> {
    this.subjectsPromise ??= this.post<Array<{ code: string; name: string; sort?: number }>>(
      "/hw/answer/homework/subjects", {}, "native",
    ).then((items) => items.map((item) => ({
      code: item.code,
      name: item.name,
      ...(item.sort !== undefined ? { sort: item.sort } : {}),
    })));
    return this.subjectsPromise;
  }

  async homeworkPage(options: ZhixueHomeworkListOptions): Promise<ZhixuePage<ZhixueHomework>> {
    const page = positiveInteger(options.page ?? 1, "page");
    const pageSize = positiveInteger(options.pageSize ?? 10, "pageSize");
    if (pageSize > 100) throw new Error("pageSize must not exceed 100");
    const bucket = options.bucket ?? "active";
    const result = await this.post<{
      totalPages: number;
      totalElements: number;
      page: number;
      size: number;
      content: RawHomework[];
    }>("/hw/stu/stuHwList", {
      createTime: options.before ?? this.now(),
      page,
      size: pageSize,
      status: bucket === "completed" ? 1 : 0,
    }, "native");
    const items = result.content.map((raw) => {
      if (!raw.hwId) throw new ChangyanError("Zhixue list item has no hwId");
      const homework = this.homework(raw.hwId);
      homework.hydrate(normalizeHomework(raw, bucket));
      return homework;
    });
    return {
      page: result.page,
      pageSize: result.size,
      totalPages: result.totalPages,
      totalItems: result.totalElements,
      items,
    };
  }

  async homeworkDetails(id: string): Promise<ZhixueHomeworkDetails> {
    const raw = await this.post<RawHomework>("/hw/answer/homework/detail", {
      hwId: id,
      studentId: this.session.studentId,
    }, "webview-answer");
    return {
      ...normalizeHomework(raw),
      questions: raw.questions ?? [],
      ...(raw.publishAnswerType !== undefined ? { publishAnswerType: raw.publishAnswerType } : {}),
      ...(raw.showAnswer !== undefined ? { showAnswer: raw.showAnswer } : {}),
      ...(raw.reviseType !== undefined ? { reviseType: raw.reviseType } : {}),
    };
  }

  async submission(id: string): Promise<ZhixueSubmissionInfo> {
    const raw = await this.post<RawHomework>("/hw/answer/stuhomework/get", {
      hwId: id,
      studentId: this.session.studentId,
    }, "webview-answer");
    if (!raw.id) throw new ChangyanError(`Zhixue submission not found: ${id}`);
    return {
      id: raw.id,
      homeworkId: raw.hwId ?? id,
      ...(raw.status !== undefined ? { status: raw.status } : {}),
      ...(raw.commit !== undefined ? { committed: raw.commit } : {}),
      ...(raw.beginTime !== undefined ? { beganAt: raw.beginTime } : {}),
      ...(raw.endTime !== undefined ? { endsAt: raw.endTime } : {}),
      ...(raw.stuScore !== undefined ? { score: raw.stuScore } : {}),
      ...(raw.totalScore !== undefined ? { totalScore: raw.totalScore } : {}),
      ...(typeof raw.totalCorrectedQuesCnt === "number" ? { correctedQuestions: raw.totalCorrectedQuesCnt } : {}),
      ...(typeof raw.totalCorrectQuesCnt === "number" ? { totalQuestions: raw.totalCorrectQuesCnt } : {}),
    };
  }

  async attachments(homework: ZhixueHomework): Promise<ZhixueAttachment[]> {
    const [raw, metadata] = await Promise.all([
      this.post<RawAttachment[]>("/hw/homework/attachment/list", {
        hwId: homework.id,
        studentId: this.session.studentId,
      }, "webview-answer"),
      homework.metadata,
    ]);
    let attachments = raw;
    if (metadata.type?.code === 107) {
      const preview = await this.clockPreview(homework, metadata);
      const clockFiles = preview.hwTopicAttachments;
      if (Array.isArray(clockFiles)) attachments = [...attachments, ...(clockFiles as RawAttachment[])];
    }
    return deduplicateAttachments(attachments.map(normalizeAttachment))
      .map((info) => this.attachment(info));
  }

  async preview(homework: ZhixueHomework): Promise<Record<string, unknown> | undefined> {
    const metadata = await homework.metadata;
    if (metadata.type?.code !== 107) return undefined;
    return this.clockPreview(homework, metadata);
  }

  async report(homework: ZhixueHomework): Promise<ZhixueHomeworkReport> {
    const context = await this.context(homework);
    if (context.type === 110) {
      const raw = await this.post<Record<string, unknown>>("/hwreport/spoken/stuReportOverView", {
        classId: context.classId,
        hwId: homework.id,
        stuHwId: context.studentHomeworkId,
      }, "native-rich");
      const overview = asRecord(raw.stuOverView);
      const title = stringValue(raw.hwTitle);
      const studentScore = numberValue(overview.stuScore);
      const totalScore = numberValue(overview.totalScore);
      const scoreRate = numberValue(overview.stuScoreRate);
      const averageScore = numberValue(raw.avgScore);
      const maximumScore = numberValue(raw.maxScore);
      const rank = numberValue(raw.studentSort);
      const submittedAt = numberValue(overview.submittedTime);
      const submittedDuration = numberValue(overview.submittedDuration);
      return {
        kind: "spoken",
        homeworkId: homework.id,
        studentHomeworkId: context.studentHomeworkId,
        ...(title ? { title } : {}),
        ...(studentScore !== undefined ? { studentScore } : {}),
        ...(totalScore !== undefined ? { totalScore } : {}),
        ...(scoreRate !== undefined ? { scoreRate } : {}),
        ...(averageScore !== undefined ? { averageScore } : {}),
        ...(maximumScore !== undefined ? { maximumScore } : {}),
        ...(rank !== undefined ? { rank } : {}),
        ...(submittedAt !== undefined ? { submittedAt } : {}),
        ...(submittedDuration !== undefined ? { submittedDurationSeconds: submittedDuration } : {}),
        attachments: [],
        questions: arrayOfRecords(raw.answerQuestionTypeList),
      };
    }
    const raw = await this.post<Record<string, unknown>>("/hwreport/student/studentReport", {
      classId: context.classId,
      hwId: homework.id,
      hwType: String(context.type),
      stuHwId: context.studentHomeworkId,
      studentId: this.session.studentId,
    }, "webview-report");
    const title = stringValue(raw.hwTitle);
    const studentScore = numberValue(raw.studentScore);
    const totalScore = numberValue(raw.fullScore);
    const scoreRate = numberValue(raw.scoreRate);
    const averageScore = numberValue(raw.avgScore);
    const maximumScore = numberValue(raw.maxScore);
    const submittedAt = numberValue(raw.submittedTime);
    const submittedDuration = numberValue(raw.submittedDuration);
    return {
      kind: "standard",
      homeworkId: homework.id,
      studentHomeworkId: context.studentHomeworkId,
      ...(title ? { title } : {}),
      ...(studentScore !== undefined ? { studentScore } : {}),
      ...(totalScore !== undefined ? { totalScore } : {}),
      ...(scoreRate !== undefined ? { scoreRate } : {}),
      ...(averageScore !== undefined ? { averageScore } : {}),
      ...(maximumScore !== undefined ? { maximumScore } : {}),
      ...(submittedAt !== undefined ? { submittedAt } : {}),
      ...(submittedDuration !== undefined ? { submittedDurationSeconds: submittedDuration } : {}),
      attachments: arrayOfRecords(raw.videoCourseList).map(normalizeAttachment),
      questions: arrayOfRecords(raw.answerTopicList),
    };
  }

  async reportDetails(homework: ZhixueHomework): Promise<ZhixueHomeworkReportDetails | undefined> {
    const context = await this.context(homework);
    if (context.type === 110) return undefined;
    const raw = await this.post<Record<string, unknown>>("/hwreport/question/getStuReportDetail", {
      classId: context.classId,
      hwId: homework.id,
      hwType: String(context.type),
      stuHwId: context.studentHomeworkId,
      studentId: this.session.studentId,
    }, "webview-report");
    const title = stringValue(raw.hwTitle);
    const description = stringValue(raw.hwDescription);
    return {
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(typeof raw.showAnswerResult === "boolean" ? { showAnswers: raw.showAnswerResult } : {}),
      questionAttachments: arrayOfRecords(raw.questionAttachList).map(normalizeAttachment),
      answerAttachments: arrayOfRecords(raw.answerAttachList).map(normalizeAttachment),
      questions: arrayOfRecords(raw.mainTopics),
    };
  }

  async homeworkPageEntry(
    homework: ZhixueHomework,
    requestedKind?: ZhixueHomeworkPageKind,
  ): Promise<ZhixueHomeworkPage | undefined> {
    let metadata = await homework.metadata;
    if (metadata.type?.code === undefined) metadata = await homework.details;
    const type = metadata.type?.code;
    if (type === undefined) {
      throw new ChangyanError(`Zhixue homework ${homework.id} has no hwType`);
    }
    const kind = requestedKind ?? selectPageKind(metadata, type);
    if (!kind) return undefined;
    const context = await this.pageContext(homework, metadata);
    if (kind === "habit" && type !== 107) {
      throw new ChangyanError(`Zhixue homework ${homework.id} is not a habit homework`);
    }
    if (kind === "answer" && type === 107) {
      throw new ChangyanError(`Zhixue habit homework ${homework.id} uses habitPage`);
    }
    if (type === 110) {
      throw new ChangyanError(`Zhixue spoken homework ${homework.id} has no captured H5 page`);
    }

    const page = h5PageDefinition(kind, HOMEWORK_BASE_URL);
    return ZhixueHomeworkPage.create(
      kind,
      page.documentUrl,
      page.route,
      {
        hwId: homework.id,
        stuHwId: context.studentHomeworkId,
        studentId: this.session.studentId,
        classId: context.classId,
        hwType: String(context.type),
      },
      this.session.token,
      this.session.expiresAt,
    );
  }

  async convertedImages(convertedId: string): Promise<string[]> {
    const raw = await this.post<{ convertedPaths?: string[] }>("/hw/common/attachment/convert/query", {
      id: convertedId,
    }, "webview-habit-rich");
    return raw.convertedPaths ?? [];
  }

  async downloadAttachment(
    attachment: ZhixueAttachmentInfo,
    outputDirectory: string,
  ): Promise<ZhixueAttachmentDownloadResult> {
    await mkdir(outputDirectory, { recursive: true });
    const inferredExtension = attachment.extension ?? extensionFromUrl(attachment.url);
    const hasExtension = basename(attachment.name).includes(".");
    const filename = sanitizeFilename(attachment.name) + (!hasExtension && inferredExtension ? `.${inferredExtension}` : "");
    const output = resolve(outputDirectory, filename);
    const temporary = `${output}.${process.pid}.part`;
    const response = await this.fetchImpl(attachment.url, {
      headers: downloadHeaders(this.session, attachment),
      redirect: "follow",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok || !response.body) {
      throw new ChangyanError(`Zhixue attachment download failed: HTTP ${response.status}`, undefined, response.status);
    }
    const hash = createHash("md5");
    let bytes = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
        meter,
        createWriteStream(temporary, { mode: 0o600 }),
      );
      if (attachment.sizeBytes !== undefined && attachment.sizeBytes !== bytes) {
        throw new ChangyanError(`Zhixue attachment size mismatch: expected=${attachment.sizeBytes}, actual=${bytes}`);
      }
      await rename(temporary, output);
      return { attachment, path: output, bytes, md5: hash.digest("hex") };
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  private async context(homework: ZhixueHomework): Promise<{
    studentHomeworkId: string;
    classId: string;
    type: number;
  }> {
    let metadata = await homework.metadata;
    if (!metadata.studentHomeworkId || !metadata.classId || metadata.type?.code === undefined) {
      metadata = await homework.details;
    }
    if (!metadata.studentHomeworkId || !metadata.classId || metadata.type?.code === undefined) {
      throw new ChangyanError(`Zhixue homework ${homework.id} lacks report identifiers`);
    }
    return {
      studentHomeworkId: metadata.studentHomeworkId,
      classId: metadata.classId,
      type: metadata.type.code,
    };
  }

  private async pageContext(
    homework: ZhixueHomework,
    initialMetadata: ZhixueHomeworkInfo,
  ): Promise<{ studentHomeworkId: string; classId: string; type: number }> {
    let metadata = initialMetadata;
    if (!metadata.studentHomeworkId || !metadata.classId || metadata.type?.code === undefined) {
      metadata = await homework.details;
    }
    const studentHomeworkId = metadata.studentHomeworkId;
    const classId = metadata.classId ?? this.session.classId;
    const type = metadata.type?.code;
    if (!studentHomeworkId || !classId || type === undefined) {
      throw new ChangyanError(`Zhixue homework ${homework.id} lacks H5 page identifiers`);
    }
    return { studentHomeworkId, classId, type };
  }

  private async clockPreview(
    homework: ZhixueHomework,
    metadata: ZhixueHomeworkInfo,
  ): Promise<Record<string, unknown>> {
    const studentHomeworkId = metadata.studentHomeworkId ?? (await homework.details).studentHomeworkId;
    if (!studentHomeworkId) throw new ChangyanError(`Zhixue homework ${homework.id} has no stuHwId`);
    return this.post("/hw/clock/answer/preview", {
      hwId: homework.id,
      stuHwId: studentHomeworkId,
    }, "webview-habit-rich");
  }

  private async post<T>(
    path: string,
    params: Record<string, unknown>,
    template: RequestTemplate,
  ): Promise<T> {
    const response = await this.fetchImpl(`${HOMEWORK_BASE_URL}${path}`, {
      method: "POST",
      headers: requestHeaders(this.session, template),
      body: JSON.stringify({
        base: requestBase(this.session, template),
        params,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const envelope = await response.json() as {
      code?: string;
      message?: string;
      msg?: string;
      result?: T;
    };
    if (envelope.code === "401" || envelope.code === "900004") {
      throw new ChangyanAuthError(envelope.message ?? envelope.msg ?? "Zhixue session expired", envelope.code);
    }
    if (!response.ok || envelope.code !== "000000") {
      throw new ChangyanError(envelope.message ?? envelope.msg ?? "Zhixue request failed", envelope.code, response.status);
    }
    return envelope.result as T;
  }
}

function requestHeaders(session: ZhixueSession, template: RequestTemplate): Record<string, string> {
  if (template === "native" || template === "native-rich") return nativeHeaders(session);
  const referer = template === "webview-answer"
    ? "/zhixuestudent/views/answerSheet/reply.html"
    : template === "webview-report"
      ? "/zhixuestudent/views/homeworkReport/homework-report.html"
      : "/zhixuestudent/views/learningTask/topic.html";
  const { zhixue, device } = session.authConfig;
  return {
    "user-agent": zhixue.webViewUserAgent,
    "sec-ch-ua-platform": '"Android"',
    authorization: session.token,
    sucOriginAppKey: "",
    "X-Device-Id": "undefined",
    "sec-ch-ua": '"Not;A=Brand";v="8", "Chromium";v="150", "Android WebView";v="150"',
    "sec-ch-ua-mobile": "?1",
    sucUserToken: session.token,
    sucAccessDeviceId: device.id,
    "X-Client-Type": "undefined",
    accept: "application/json, text/plain, */*",
    appName: zhixue.packageName,
    "content-type": "application/json",
    sucClientType: "android",
    origin: HOMEWORK_BASE_URL,
    "X-Requested-With": zhixue.packageName,
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
    referer: `${HOMEWORK_BASE_URL}${referer}`,
    "accept-language": "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
    ...cookieHeader(session.cookies),
  };
}

function nativeHeaders(session: ZhixueSession): Record<string, string> {
  const { zhixue, device } = session.authConfig;
  return {
    deviceId: device.id,
    browserVersion: `Android_${zhixue.version}`,
    appName: zhixue.packageName,
    channel: zhixue.channel,
    "X-Client-Type": "android",
    "X-Device-Id": device.id,
    authbizcode: zhixue.authBizCode,
    authguid: randomUUID(),
    authtimestamp: String(Date.now()),
    authtoken: randomBytes(16).toString("hex"),
    authorization: session.token,
    sucOriginAppKey: "",
    sucUserToken: session.token,
    sucAccessDeviceId: device.id,
    sucClientType: "android",
    userId: device.zhixueUserId,
    "content-type": "application/json",
    "user-agent": zhixue.httpUserAgent,
    ...cookieHeader(session.cookies),
  };
}

function requestBase(session: ZhixueSession, template: RequestTemplate): Record<string, unknown> {
  const { zhixue, device } = session.authConfig;
  if (template === "webview-answer" || template === "webview-report") {
    return { appId: "APP", extend: {}, packageName: "", sysType: "", sysVersion: "", udid: "" };
  }
  const base: Record<string, unknown> = {
    appId: zhixue.appId,
    appVersion: zhixue.version,
    packageName: zhixue.packageName,
    sucAccessDeviceId: device.id,
    sucClientType: "android",
    sysType: "Android",
    sysVersion: "CB-C6-STU",
    udid: "",
  };
  if (template === "native-rich" || template === "webview-habit-rich") {
    return {
      Authorization: session.token,
      appId: zhixue.appId,
      appVersion: zhixue.version,
      packageName: zhixue.packageName,
      sucAccessDeviceId: device.id,
      sucClientType: "android",
      sucOriginAppKey: "",
      sucUserToken: session.token,
      sysType: "Android",
      sysVersion: "CB-C6-STU",
      udid: "",
      userId: session.studentId,
      utag: "",
    };
  }
  return base;
}

function cookieHeader(cookies?: Record<string, string>): Record<string, string> {
  if (!cookies || !Object.keys(cookies).length) return {};
  return { cookie: Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; ") };
}

function downloadHeaders(
  session: ZhixueSession,
  attachment: ZhixueAttachmentInfo,
): Record<string, string> {
  const image = /^(png|jpe?g|gif|webp|svg)$/.test(attachment.extension?.toLowerCase() ?? "");
  const { zhixue } = session.authConfig;
  return {
    "user-agent": zhixue.webViewUserAgent,
    "sec-ch-ua-platform": '"Android"',
    "sec-ch-ua": '"Not;A=Brand";v="8", "Chromium";v="150", "Android WebView";v="150"',
    "sec-ch-ua-mobile": "?1",
    accept: image ? "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8" : "*/*",
    "X-Requested-With": zhixue.packageName,
    "Sec-Fetch-Site": "cross-site",
    "Sec-Fetch-Mode": "no-cors",
    "Sec-Fetch-Dest": image ? "image" : "empty",
    "Sec-Fetch-Storage-Access": "active",
    referer: `${HOMEWORK_BASE_URL}/`,
    "accept-language": "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
    ...(!image ? { range: "bytes=0-" } : {}),
  };
}

function requirePage(page: ZhixueHomeworkPage | undefined): ZhixueHomeworkPage {
  if (!page) throw new ChangyanError("Zhixue homework has no supported H5 page");
  return page;
}

function selectPageKind(
  metadata: ZhixueHomeworkInfo,
  type: number,
): ZhixueHomeworkPageKind | undefined {
  if (type === 110) return undefined;
  const state = metadata.state;
  const isReport = state?.bucket === "completed"
    || state?.submitted === true
    || state?.name === "查看"
    || state?.name === "订正";
  if (isReport) return "report";
  if (type === 107) return "habit";
  return type === 105 || type === 111 ? "answer" : undefined;
}

function h5PageDefinition(
  kind: ZhixueHomeworkPageKind,
  baseUrl: string,
): { documentUrl: string; route: string } {
  const root = `${baseUrl}/zhixuestudent/views`;
  switch (kind) {
    case "answer":
      return { documentUrl: `${root}/answerSheet/reply.html`, route: "/briefInfo" };
    case "report":
      return { documentUrl: `${root}/homeworkReport/homework-report.html`, route: "/summary" };
    case "habit":
      return { documentUrl: `${root}/learningTask/topic.html`, route: "/reply" };
  }
}

function normalizeHomework(raw: RawHomework, bucket?: "active" | "completed"): ZhixueHomeworkInfo {
  const id = raw.hwId ?? raw.id;
  if (!id) throw new ChangyanError("Zhixue homework has no hwId");
  return {
    id,
    title: raw.title ?? "Untitled homework",
    ...(raw.stuHwId || (raw.id && raw.id !== id) ? { studentHomeworkId: raw.stuHwId ?? raw.id } : {}),
    ...(raw.description ? { description: raw.description } : {}),
    ...((raw.subjectCode || raw.subjectName) ? { subject: {
      ...(raw.subjectCode ? { code: raw.subjectCode } : {}),
      ...(raw.subjectName ? { name: raw.subjectName } : {}),
    } } : {}),
    ...((raw.hwType !== undefined || raw.hwTypeName || raw.hwQueryType) ? { type: {
      ...(raw.hwType !== undefined ? { code: raw.hwType } : {}),
      ...(raw.hwTypeName ? { name: raw.hwTypeName } : {}),
      ...(raw.hwQueryType ? { queryType: raw.hwQueryType } : {}),
    } } : {}),
    ...(raw.schoolId ? { schoolId: raw.schoolId } : {}),
    ...(raw.classId ? { classId: raw.classId } : {}),
    ...(raw.gradeCode ? { gradeCode: raw.gradeCode } : {}),
    ...(raw.phaseCode ? { phaseCode: raw.phaseCode } : {}),
    ...(raw.createTime !== undefined ? { createdAt: raw.createTime } : {}),
    ...(raw.updateTime !== undefined ? { updatedAt: raw.updateTime } : {}),
    ...(raw.beginTime !== undefined ? { startsAt: raw.beginTime } : {}),
    ...((raw.endTime ?? raw.endDateTime) !== undefined ? { endsAt: raw.endTime ?? raw.endDateTime } : {}),
    ...(raw.submittedTime !== undefined ? { submittedAt: raw.submittedTime } : {}),
    ...(raw.submittedDuration !== undefined ? { submittedDurationSeconds: raw.submittedDuration } : {}),
    ...(raw.stuScore !== undefined ? { score: raw.stuScore } : {}),
    ...(raw.totalScore !== undefined ? { totalScore: raw.totalScore } : {}),
    ...((bucket || raw.status !== undefined || raw.homeworkState || raw.commit !== undefined) ? { state: {
      ...(bucket ? { bucket } : {}),
      ...(raw.homeworkState?.stateCode !== undefined ? { code: raw.homeworkState.stateCode } : {}),
      ...(raw.homeworkState?.stateName ? { name: raw.homeworkState.stateName } : {}),
      ...(raw.commit !== undefined ? { submitted: raw.commit } : {}),
      ...(raw.completeStatus !== undefined ? { completionCode: raw.completeStatus } : {}),
      ...(raw.correctStatus !== undefined ? { correctionCode: raw.correctStatus } : {}),
    } } : {}),
    ...(raw.isAllowMakeup !== undefined ? { allowMakeup: raw.isAllowMakeup } : {}),
  };
}

function normalizeAttachment(raw: RawAttachment): ZhixueAttachmentInfo {
  const url = raw.path ?? raw.url;
  if (!url) throw new ChangyanError("Zhixue attachment has no URL");
  const previewImageUrls = raw.imgAttachmentList
    ?.map((item) => item.path ?? item.url)
    .filter((item): item is string => Boolean(item));
  return {
    name: raw.name ?? (basename(new URL(url).pathname) || "attachment"),
    url,
    ...(raw.id || raw.attachmentId ? { id: raw.id ?? raw.attachmentId } : {}),
    ...(raw.extensionName ? { extension: raw.extensionName } : {}),
    ...(raw.size !== undefined ? { sizeBytes: raw.size } : {}),
    ...(raw.convertedId ? { convertedId: raw.convertedId } : {}),
    ...(previewImageUrls?.length ? { previewImageUrls } : {}),
    ...(raw.createTime !== undefined ? { createdAt: raw.createTime } : {}),
  };
}

function deduplicateAttachments(items: ZhixueAttachmentInfo[]): ZhixueAttachmentInfo[] {
  return [...new Map(items.map((item) => [item.url, item])).values()];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function arrayOfRecords(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> =>
    Boolean(item) && typeof item === "object" && !Array.isArray(item)) : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function sanitizeFilename(value: string): string {
  return value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim() || "attachment";
}

function extensionFromUrl(value: string): string {
  try {
    const name = basename(new URL(value).pathname);
    return name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  } catch {
    return "";
  }
}
