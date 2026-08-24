import { useQuery } from "@tanstack/react-query";
import { apiCall, type ApiService } from "../lib/api";
import type { ChangyanAccountStatus, SessionStatus } from "../lib/types";
import { useAppStore } from "../store/app-store";

export function useSessionStatus(service: ApiService) {
  const sessionPath = useAppStore((state) => state.sessionPaths[service]);
  const isChangyanAccount = service === "changyan" || service === "zhixue";
  const query = useQuery<SessionStatus | ChangyanAccountStatus, Error, SessionStatus>({
    queryKey: isChangyanAccount
      ? ["changyan-account", "session", sessionPath]
      : [service, "session", sessionPath],
    queryFn: () => isChangyanAccount
      ? apiCall<ChangyanAccountStatus>("changyan", "session.statusAll", { sessionPath })
      : apiCall<SessionStatus>(service, "session.status", { sessionPath }),
    select: (status) => isChangyanAccount
      ? (status as ChangyanAccountStatus)[service]
      : status as SessionStatus,
    enabled: Boolean(sessionPath),
    retry: false,
    staleTime: 60_000,
  });
  return { sessionPath, ...query };
}
