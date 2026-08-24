export class ChangyanError extends Error {
  constructor(message: string, readonly code?: string | number, readonly status?: number) {
    super(message);
    this.name = "ChangyanError";
  }
}

export class ChangyanAuthError extends ChangyanError {
  constructor(message = "畅言会话已失效，需要重新登录。", code?: string | number) {
    super(message, code);
    this.name = "ChangyanAuthError";
  }
}
