import { create } from "zustand";
import { persist } from "zustand/middleware";

export type AppPage = "home" | "changyan" | "zhixue" | "xinjiaoyu" | "settings";
export type SessionKey = "changyan" | "zhixue" | "xinjiaoyu";

interface AppState {
  page: AppPage;
  sessionPaths: Record<SessionKey, string>;
  setPage: (page: AppPage) => void;
  setSessionPaths: (paths: Record<SessionKey, string>) => void;
}

export const useAppStore = create<AppState>()(
  persist(
    (set) => ({
      page: "home",
      sessionPaths: { changyan: "", zhixue: "", xinjiaoyu: "" },
      setPage: (page) => set({ page }),
      setSessionPaths: (sessionPaths) => set({ sessionPaths }),
    }),
    {
      name: "studyhub-preferences",
      partialize: (state) => ({ page: state.page }),
    },
  ),
);
