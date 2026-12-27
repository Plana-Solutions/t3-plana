import { McpServerName } from "@t3tools/contracts";

/** The MCP server name Plana gives each company's Executor connection. */
export const EXECUTOR_MCP_SERVER = McpServerName.make("executor");

// Executor fixes key storage on a data directory's first start; file storage avoids a
// keychain prompt per worktree. Setup and the server's restart must agree.
export const LOCAL_EXECUTOR_SERVICE_ENV = {
  EXECUTOR_KEY_STORAGE: "file",
  EXECUTOR_APPS_PLATFORM: "true",
} as const;

export const localExecutorServiceEnv = (dataDir: string) => ({
  EXECUTOR_DATA_DIR: dataDir,
  ...LOCAL_EXECUTOR_SERVICE_ENV,
  EXECUTOR_ACCESS_TOKEN: undefined,
  EXECUTOR_API_KEY: undefined,
  EXECUTOR_ENCRYPTION_KEY: undefined,
  EXECUTOR_PORT: undefined,
  EXECUTOR_BROWSER_ORIGIN: undefined,
});
