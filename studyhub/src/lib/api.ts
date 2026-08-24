import { invoke } from "@tauri-apps/api/core";

export type ApiService = "changyan" | "zhixue" | "xinjiaoyu";
export type ManagedSessionPaths = Record<ApiService, string>;

export async function apiCall<T>(
  service: ApiService,
  action: string,
  input: Record<string, unknown> = {},
): Promise<T> {
  return invoke<T>("api_call", { service, action, input });
}

export function managedSessionPaths(): Promise<ManagedSessionPaths> {
  return invoke<ManagedSessionPaths>("managed_session_paths");
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "发生未知错误，请稍后重试。";
}
