export class XinjiaoyuError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly status?: number,
  ) {
    super(message);
    this.name = "XinjiaoyuError";
  }
}

export class XinjiaoyuAuthError extends XinjiaoyuError {
  constructor(message = "新教育会话已失效，请重新执行 headed 浏览器认证。", code?: number) {
    super(message, code);
    this.name = "XinjiaoyuAuthError";
  }
}
