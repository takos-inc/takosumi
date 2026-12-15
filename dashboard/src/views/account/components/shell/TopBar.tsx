/** Product navigation and the current account. */
import UserMenu from "../auth/UserMenu.tsx";
import WorkspaceSwitcher from "./WorkspaceSwitcher.tsx";
import PrimaryNavigation from "./Sidebar.tsx";

export default function TopBar() {
  return (
    <header class="topbar">
      <div class="topbar-inner">
        <PrimaryNavigation />
        <div class="topbar-actions">
          <WorkspaceSwitcher />
          <UserMenu />
        </div>
      </div>
    </header>
  );
}
