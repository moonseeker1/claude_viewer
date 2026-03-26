/**
 * Application configuration types for claude-devtools.
 *
 * Defines the AppConfig persisted to disk and loaded on startup.
 */

// =============================================================================
// Application Configuration Types
// =============================================================================

/**
 * Application configuration settings.
 * Persisted to disk and loaded on startup.
 */
export interface AppConfig {
  /** General application settings */
  general: {
    /** Application theme */
    theme: 'dark' | 'light' | 'system';
    /** Optional custom Claude root folder (auto-detected when null) */
    claudeRootPath: string | null;
    /** Whether to auto-expand AI response groups when opening a transcript or receiving new messages */
    autoExpandAIGroups: boolean;
  };
  /** Display and UI settings */
  display: {
    /** Whether to show timestamps in message views */
    showTimestamps: boolean;
    /** Whether to use compact display mode */
    compactMode: boolean;
    /** Whether to enable syntax highlighting in code blocks */
    syntaxHighlighting: boolean;
  };
  /** Session-related settings */
  sessions: {
    /** Pinned sessions per project. Key is projectId, value is array of pinned sessions */
    pinnedSessions: Record<string, { sessionId: string; pinnedAt: number }[]>;
    /** Hidden sessions per project. Key is projectId, value is array of hidden sessions */
    hiddenSessions: Record<string, { sessionId: string; hiddenAt: number }[]>;
  };
}
