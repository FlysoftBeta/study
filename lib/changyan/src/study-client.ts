import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, unlink } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { APIClient } from "./api-client.js";
import { ChangyanError } from "./errors.js";
import type {
  DownloadResult,
  StudyMaterialInfo,
  StudyMaterialListOptions,
  StudyMaterialType,
  StudyPage,
  StudySubjectInfo,
} from "./types.js";

const GROUP = {
  materials: "f93f1aca22d347039fce412efea90c8d",
  files: "51a521bd781245e49f2d9eacd42c29e8",
  preview: "80f129f1288e40efab6a9343198bcd9d",
} as const;

const TYPE_CODE: Record<StudyMaterialType, number> = {
  all: -1,
  courseware: 2,
  document: 1,
  video: 3,
  audio: 4,
  image: 5,
  other: 0,
};

interface RawStudySubject {
  subjectName: string;
  subjectCode: string;
  hasUnCompleteTask: boolean;
}

interface RawStudyMaterial {
  resourceId: string;
  resourceName: string;
  extension?: string;
  resourceLength?: number;
  resourceMd5?: string;
  resourceType?: number;
  resourceUrl?: string;
  previewUrl?: string;
  previewForMobile?: string;
  thumbUrl?: string;
  subjectCode?: string;
  subjectName?: string;
  creator?: string;
  uploader?: string;
  sharePersonId?: string;
  sharePersonName?: string;
  shareTime?: number;
  learnState?: number;
  learnPhase?: number;
  learnTaskId?: string;
  taskId?: string;
  taskEndTime?: number;
}

/** Entry point for the read-only class-material APIs. */
export class StudyClient {
  readonly subjects: StudySubjects;
  private readonly repository: StudyRepository;

  constructor(api: APIClient) {
    this.repository = new StudyRepository(api);
    this.subjects = StudySubjects.create(this.repository);
  }

  /** Construct a lazy subject resource. No request is made here. */
  subject(code: string): StudySubject {
    return this.repository.subject(code);
  }

  /** Construct a lazy material resource. No request is made here. */
  material(id: string): StudyMaterial {
    return this.repository.material(id);
  }
}

/** Lazy access to the subjects available to the current student. */
export class StudySubjects {
  private constructor(private readonly repository: StudyRepository) {}

  /** @internal */
  static create(repository: StudyRepository): StudySubjects {
    return new StudySubjects(repository);
  }

  /** Fetch all subjects once; later reads reuse the same result. */
  get all(): Promise<StudySubject[]> {
    return this.repository.allSubjects();
  }

  /** Resolve a subject by its display name or code. */
  async byName(nameOrCode: string): Promise<StudySubject | undefined> {
    const subjects = await this.all;
    for (const subject of subjects) {
      const metadata = await subject.metadata;
      if (metadata.name === nameOrCode || metadata.code === nameOrCode) return subject;
    }
    return undefined;
  }
}

/** A subject handle. Constructing it does not access the network. */
export class StudySubject {
  readonly materials: StudyMaterials;
  private metadataPromise?: Promise<StudySubjectInfo>;

  private constructor(
    readonly code: string,
    private readonly repository: StudyRepository,
  ) {
    if (!code.trim()) throw new Error("subject code must not be empty");
    this.materials = StudyMaterials.create(repository, code);
  }

  /** @internal */
  static create(code: string, repository: StudyRepository): StudySubject {
    return new StudySubject(code, repository);
  }

  /** Fetch subject metadata. The result is cached on this object. */
  get metadata(): Promise<StudySubjectInfo> {
    this.metadataPromise ??= this.repository.subjectMetadata(this.code);
    return this.metadataPromise;
  }

  /** @internal Reuse metadata that arrived as part of the subject list. */
  hydrate(metadata: StudySubjectInfo): void {
    this.metadataPromise ??= Promise.resolve(metadata);
  }
}

/** Lazy paginated access to the materials for one subject. */
export class StudyMaterials {
  private constructor(
    private readonly repository: StudyRepository,
    readonly subjectCode: string,
  ) {}

  /** @internal */
  static create(repository: StudyRepository, subjectCode: string): StudyMaterials {
    return new StudyMaterials(repository, subjectCode);
  }

  page(options: StudyMaterialListOptions = {}): Promise<StudyPage<StudyMaterial>> {
    return this.repository.materialPage(this.subjectCode, options);
  }
}

/** A material handle. Constructing it does not access the network. */
export class StudyMaterial {
  private metadataPromise?: Promise<StudyMaterialInfo>;

  private constructor(
    readonly id: string,
    private readonly repository: StudyRepository,
  ) {
    if (!id.trim()) throw new Error("material id must not be empty");
  }

  /** @internal */
  static create(id: string, repository: StudyRepository): StudyMaterial {
    return new StudyMaterial(id, repository);
  }

  /** Fetch complete material metadata, or reuse metadata supplied by a list response. */
  get metadata(): Promise<StudyMaterialInfo> {
    this.metadataPromise ??= this.repository.materialMetadata(this.id);
    return this.metadataPromise;
  }

  /** Exchange the material id for a short-lived CDN URL. */
  get downloadUrl(): Promise<string> {
    return this.repository.downloadUrl(this.id);
  }

  /** Fetch the service's preview descriptor. */
  get preview(): Promise<Record<string, unknown>> {
    return this.repository.preview(this.id);
  }

  /** Fetch the checksum from the dedicated checksum endpoint. */
  get remoteMd5(): Promise<string | undefined> {
    return this.repository.remoteMd5(this.id);
  }

  /** Download, hash, verify, and atomically place this material in a directory. */
  downloadTo(outputDirectory: string): Promise<DownloadResult> {
    return this.repository.download(this, outputDirectory);
  }

  /** @internal Reuse metadata that arrived as part of a list response. */
  hydrate(metadata: StudyMaterialInfo): void {
    this.metadataPromise ??= Promise.resolve(metadata);
  }
}

class StudyRepository {
  private readonly subjectsByCode = new Map<string, StudySubject>();
  private readonly subjectInfoByCode = new Map<string, StudySubjectInfo>();
  private readonly materialsById = new Map<string, StudyMaterial>();
  private subjectsPromise?: Promise<StudySubject[]>;

  constructor(private readonly api: APIClient) {}

  subject(code: string): StudySubject {
    let subject = this.subjectsByCode.get(code);
    if (!subject) {
      subject = StudySubject.create(code, this);
      this.subjectsByCode.set(code, subject);
    }
    return subject;
  }

  material(id: string): StudyMaterial {
    let material = this.materialsById.get(id);
    if (!material) {
      material = StudyMaterial.create(id, this);
      this.materialsById.set(id, material);
    }
    return material;
  }

  allSubjects(): Promise<StudySubject[]> {
    this.subjectsPromise ??= this.fetchSubjects();
    return this.subjectsPromise;
  }

  async subjectMetadata(code: string): Promise<StudySubjectInfo> {
    await this.allSubjects();
    const metadata = this.subjectInfoByCode.get(code);
    if (!metadata) throw new ChangyanError(`Subject not found: ${code}`);
    return metadata;
  }

  async materialPage(
    subjectCode: string,
    options: StudyMaterialListOptions,
  ): Promise<StudyPage<StudyMaterial>> {
    const page = positiveInteger(options.page ?? 1, "page");
    const dates = defaultDateRange(options.startDate, options.endDate);
    const type = TYPE_CODE[options.type ?? "all"];
    const data = await this.api.gateway<{ total: number; data: RawStudyMaterial[] }>({
      path: "/futureclass/studentserver/studentTask/v2/taskListOrderByState",
      groupId: GROUP.materials,
      query: {
        userId: this.api.session.userId,
        subjectCode,
        learnState: options.state === "learned" ? 1 : 0,
        pageNum: page,
        limit: 15,
        thumbSize: "0_0",
        startTime: dates.start,
        endTime: dates.end,
        ...(type !== -1 ? { extension: type } : {}),
      },
    });
    const items = data.data.map((raw) => {
      const metadata = normalizeMaterial(raw);
      const material = this.material(metadata.id);
      material.hydrate(metadata);
      return material;
    });
    return { page, pageSize: 15, total: data.total, items };
  }

  async materialMetadata(id: string): Promise<StudyMaterialInfo> {
    const data = await this.api.gateway<{ total: number; data: RawStudyMaterial[] }>({
      path: "/futureclass/resourceServer/studentTask/learnTaskByResId",
      groupId: GROUP.materials,
      query: { userId: this.api.session.userId, resourceId: id },
    });
    const raw = data.data[0];
    if (!raw) throw new ChangyanError(`Material not found: ${id}`);
    return normalizeMaterial(raw);
  }

  async downloadUrl(id: string): Promise<string> {
    const data = await this.api.gateway<{ fileUrl: string }>({
      path: "/futureclass/studentserver/stuRes/v2/school/getDownloadUrl",
      groupId: GROUP.files,
      // Lists call this resourceId; these file endpoints deliberately call it resId.
      query: { userId: this.api.session.userId, resId: id, platform: "changyan" },
    });
    if (!data.fileUrl) throw new ChangyanError(`No download URL for material ${id}`);
    return data.fileUrl;
  }

  preview(id: string): Promise<Record<string, unknown>> {
    return this.api.gateway({
      path: "/futureclass/studentserver/stuRes/v2/school/getPreviewUrl",
      groupId: GROUP.preview,
      query: { userId: this.api.session.userId, resId: id },
    });
  }

  async remoteMd5(id: string): Promise<string | undefined> {
    const data = await this.api.gateway<Array<{ resId: string; md5: string }>>({
      path: "/futureclass/studentserver/stuRes/school/md5",
      groupId: GROUP.preview,
      query: { resId: id },
    });
    return data.find((item) => item.resId === id)?.md5;
  }

  async download(material: StudyMaterial, outputDirectory: string): Promise<DownloadResult> {
    const [metadata, url] = await Promise.all([material.metadata, material.downloadUrl]);
    await mkdir(outputDirectory, { recursive: true });
    const extension = metadata.extension?.replace(/^\./, "") || extensionFromUrl(metadata.sourceUrl);
    const filename = sanitizeFilename(metadata.name) + (extension ? `.${extension}` : "");
    const output = resolve(outputDirectory, filename);
    const temporary = `${output}.${process.pid}.part`;
    const response = await this.api.fetch(url, { redirect: "follow" });
    if (!response.ok || !response.body) {
      throw new ChangyanError(`CDN download failed: HTTP ${response.status}`, undefined, response.status);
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
      const md5 = hash.digest("hex");
      const verified = (!metadata.md5 || md5.toLowerCase() === metadata.md5.toLowerCase())
        && (!metadata.sizeBytes || bytes === metadata.sizeBytes);
      if (!verified) {
        throw new ChangyanError(`Downloaded file verification failed: bytes=${bytes}, md5=${md5}`);
      }
      await rename(temporary, output);
      return { material: metadata, path: output, bytes, md5, verified };
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  private async fetchSubjects(): Promise<StudySubject[]> {
    const raw = await this.api.gateway<{ total: number; data: RawStudySubject[] }>({
      path: "/futureclass/resourceServer/studentTask/taskSubjectList",
      groupId: GROUP.materials,
      query: { userId: this.api.session.userId },
    });
    return raw.data.map((item) => {
      const metadata: StudySubjectInfo = {
        code: item.subjectCode,
        name: item.subjectName,
        hasPendingMaterials: item.hasUnCompleteTask,
      };
      this.subjectInfoByCode.set(metadata.code, metadata);
      const subject = this.subject(metadata.code);
      subject.hydrate(metadata);
      return subject;
    });
  }
}

function normalizeMaterial(raw: RawStudyMaterial): StudyMaterialInfo {
  return {
    id: raw.resourceId,
    name: raw.resourceName,
    ...(raw.extension ? { extension: raw.extension } : {}),
    ...(raw.resourceLength !== undefined ? { sizeBytes: raw.resourceLength } : {}),
    ...(raw.resourceMd5 ? { md5: raw.resourceMd5 } : {}),
    ...(raw.resourceType !== undefined ? { resourceType: raw.resourceType } : {}),
    ...(raw.resourceUrl ? { sourceUrl: raw.resourceUrl } : {}),
    ...(raw.previewUrl ? { previewUrl: raw.previewUrl } : {}),
    ...(raw.previewForMobile ? { mobilePreviewUrl: raw.previewForMobile } : {}),
    ...(raw.thumbUrl ? { thumbnailUrl: raw.thumbUrl } : {}),
    ...((raw.subjectCode || raw.subjectName) ? { subject: {
      ...(raw.subjectCode ? { code: raw.subjectCode } : {}),
      ...(raw.subjectName ? { name: raw.subjectName } : {}),
    } } : {}),
    ...((raw.sharePersonId || raw.sharePersonName) ? { sharedBy: {
      ...(raw.sharePersonId ? { id: raw.sharePersonId } : {}),
      ...(raw.sharePersonName ? { name: raw.sharePersonName } : {}),
    } } : {}),
    ...(raw.shareTime !== undefined ? { sharedAt: raw.shareTime } : {}),
    ...(raw.learnState !== undefined ? { learningState:
      raw.learnState === 0 ? "pending" : raw.learnState === 1 ? "learned" : "unknown" } : {}),
    ...(raw.learnPhase !== undefined ? { learningPhase:
      raw.learnPhase === 0 ? "before-class"
        : raw.learnPhase === 1 ? "in-class"
          : raw.learnPhase === 2 ? "after-class" : "unknown" } : {}),
    ...(raw.learnTaskId ? { learningTaskId: raw.learnTaskId } : {}),
    ...(raw.taskId ? { taskId: raw.taskId } : {}),
    ...(raw.taskEndTime !== undefined ? { taskEndsAt: raw.taskEndTime } : {}),
  };
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function defaultDateRange(start?: string, end?: string): { start: string; end: string } {
  const today = new Date();
  const sixMonthsAgo = new Date(today);
  sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
  return { start: start ?? localDate(sixMonthsAgo), end: end ?? localDate(today) };
}

function localDate(value: Date): string {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function sanitizeFilename(value: string): string {
  return value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim() || "material";
}

function extensionFromUrl(value?: string): string {
  if (!value) return "";
  try {
    const name = basename(new URL(value).pathname);
    return name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  } catch {
    return "";
  }
}
