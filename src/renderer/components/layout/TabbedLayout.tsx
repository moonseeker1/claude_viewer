/**
 * TabbedLayout - Main layout with project-centric sidebar and tabbed content.
 *
 * Layout structure:
 * - Sidebar (280px): Project dropdown + date-grouped sessions
 * - Main content: TabBar + SessionTabContent
 */

import { TabUIProvider } from '@renderer/contexts/TabUIContext';
import { useKeyboardShortcuts } from '@renderer/hooks/useKeyboardShortcuts';
import { useStore } from '@renderer/store';
import { useShallow } from 'zustand/react/shallow';

import { SessionTabContent } from './SessionTabContent';
import { Sidebar } from './Sidebar';
import { TabBar } from './TabBar';

export const TabbedLayout = (): React.JSX.Element => {
  // Enable keyboard shortcuts
  useKeyboardShortcuts();

  const { openTabs, activeTabId } = useStore(
    useShallow((s) => ({
      openTabs: s.openTabs,
      activeTabId: s.activeTabId,
    }))
  );

  const activeTab = openTabs.find((t) => t.id === activeTabId) ?? null;

  return (
    <div className="flex h-screen flex-col bg-claude-dark-bg text-claude-dark-text">
      <div className="flex flex-1 overflow-hidden">
        {/* Sidebar - Project dropdown + Sessions (280px) */}
        <Sidebar />

        {/* Main content area */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <TabBar />
          <div className="flex min-w-0 flex-1 overflow-hidden">
            {openTabs.map((tab) => (
              <div
                key={tab.id}
                className={
                  tab.id === activeTabId ? 'flex min-w-0 flex-1 flex-col overflow-hidden' : 'hidden'
                }
              >
                <TabUIProvider tabId={tab.id}>
                  <SessionTabContent tab={tab} isActive={tab.id === activeTabId} />
                </TabUIProvider>
              </div>
            ))}
            {!activeTab && (
              <div className="flex flex-1 items-center justify-center bg-claude-dark-bg">
                <p className="text-sm text-claude-dark-text-secondary">
                  Select a session from the sidebar to begin
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
