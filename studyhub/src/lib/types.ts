export interface SessionStatus {
  kind: "changyan" | "zhixue" | "xinjiaoyu";
  userId?: string;
  loginName?: string;
  accountId?: string;
  studentId?: string;
  studentName?: string;
  classId?: string;
  schoolId?: string;
  createdAt?: string;
  expiresAt?: string;
  capturedAt?: string;
  expired?: boolean;
  renewable?: boolean;
  hasCookie?: boolean;
  hasSigningSession?: boolean;
}

export interface ChangyanAccountStatus {
  changyan: SessionStatus;
  zhixue: SessionStatus;
}

export interface StudySubject {
  code: string;
  name: string;
  hasPendingMaterials: boolean;
}

export interface StudyMaterial {
  id: string;
  name: string;
  extension?: string;
  sizeBytes?: number;
  md5?: string;
  resourceType?: number;
  thumbnailUrl?: string;
  subject?: { code?: string; name?: string };
  sharedBy?: { id?: string; name?: string };
  sharedAt?: number;
  learningState?: "pending" | "learned" | "unknown";
  learningPhase?: "before-class" | "in-class" | "after-class" | "unknown";
  taskEndsAt?: number;
}

export interface StudyPage {
  page: number;
  pageSize: number;
  total: number;
  items: StudyMaterial[];
}

export interface ZhixueSubject {
  code: string;
  name: string;
}

export interface Homework {
  id: string;
  studentHomeworkId?: string;
  title: string;
  description?: string;
  subject?: { code?: string; name?: string };
  type?: { code?: number; name?: string };
  createdAt?: number;
  startsAt?: number;
  endsAt?: number;
  submittedAt?: number;
  score?: number;
  totalScore?: number;
  state?: {
    bucket?: "active" | "completed";
    name?: string;
    submitted?: boolean;
  };
}

export interface HomeworkPage {
  page: number;
  pageSize: number;
  totalPages: number;
  totalItems: number;
  items: Homework[];
}

export interface Attachment {
  id?: string;
  name: string;
  url: string;
  extension?: string;
  sizeBytes?: number;
  convertedId?: string;
  previewImageUrls?: string[];
}

export interface HomeworkDetails {
  metadata: Homework;
  details: Homework & { questions: Record<string, unknown>[] };
  submission: Record<string, unknown>;
  preview?: Record<string, unknown>;
  report?: {
    kind: "standard" | "spoken";
    studentScore?: number;
    totalScore?: number;
    scoreRate?: number;
    rank?: number;
    questions: Record<string, unknown>[];
  };
  reportDetails?: Record<string, unknown>;
  attachments: Attachment[];
  h5Page?: { kind: string; url: string; expiresAt: string };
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

export interface Question {
  id: string;
  questionType: { id: string; name: string; subtype?: { id: string; name: string } };
  difficulty: { id: string; name: string };
  isSubjective: boolean;
  stemHtml: string;
  optionsHtml: string[];
  answerHtml: string;
  analysisHtml: string;
  listeningTextHtml?: string;
  translationHtml?: string;
  children: Question[];
  tags: Array<{ id: string; name: string; category: string }>;
  sources: Array<{ id: string; name: string; note: string }>;
  mediaUrls: string[];
}

export interface QuestionPage {
  page: number;
  pageSize: number;
  pageCount: number;
  total: number;
  accessibleTotal: number;
  items: Question[];
}
