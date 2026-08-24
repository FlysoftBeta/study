import { BookOpenText, FileStack, GraduationCap, Home, LibraryBig, Settings } from "lucide-react";
import clsx from "clsx";
import { useEffect } from "react";
import { useAppStore, type AppPage } from "./store/app-store";
import { managedSessionPaths } from "./lib/api";
import { HomePage } from "./pages/HomePage";
import { ChangyanPage } from "./pages/ChangyanPage";
import { ZhixuePage } from "./pages/ZhixuePage";
import { XinjiaoyuPage } from "./pages/XinjiaoyuPage";
import { SettingsPage } from "./pages/SettingsPage";
import "./App.css";

const navItems: Array<{ page: AppPage; label: string; icon: typeof Home }> = [
  { page: "home", label: "概览", icon: Home },
  { page: "changyan", label: "班级资料", icon: FileStack },
  { page: "zhixue", label: "智学作业", icon: GraduationCap },
  { page: "xinjiaoyu", label: "新教育题库", icon: LibraryBig },
];

function App() {
  const page = useAppStore((state) => state.page);
  const setPage = useAppStore((state) => state.setPage);
  const setSessionPaths = useAppStore((state) => state.setSessionPaths);

  useEffect(() => {
    void managedSessionPaths().then(setSessionPaths).catch(() => {
      // Individual API calls surface data-directory errors with more context.
    });
  }, [setSessionPaths]);

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <button className="brand" onClick={() => setPage("home")} aria-label="返回概览">
          <span className="brand__mark"><BookOpenText size={24} /></span>
          <span><strong>StudyHub</strong><small>学习工作台</small></span>
        </button>
        <nav className="nav-list" aria-label="主导航">
          <span className="nav-label">工作区</span>
          {navItems.map(({ page: itemPage, label, icon: Icon }) => (
            <button key={itemPage} className={clsx("nav-item", page === itemPage && "nav-item--active")} onClick={() => setPage(itemPage)}>
              <Icon size={18} /><span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar__footer">
          <button className={clsx("nav-item", page === "settings" && "nav-item--active")} onClick={() => setPage("settings")}>
            <Settings size={18} /><span>账号与设置</span>
          </button>
          <div className="local-chip"><span />仅在本机运行</div>
        </div>
      </aside>
      <main className="main-content">
        {page === "home" && <HomePage />}
        {page === "changyan" && <ChangyanPage />}
        {page === "zhixue" && <ZhixuePage />}
        {page === "xinjiaoyu" && <XinjiaoyuPage />}
        {page === "settings" && <SettingsPage />}
      </main>
    </div>
  );
}

export default App;
