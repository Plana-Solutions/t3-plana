import { splitCliFlag, tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";

const T3CODE_CODEX_LAUNCH_ARGS_ENV = "T3CODE_CODEX_LAUNCH_ARGS";

export const resolveCodexLaunchArgs = (
  launchArgs?: string,
  environment: NodeJS.ProcessEnv = process.env,
) => {
  const override = environment[T3CODE_CODEX_LAUNCH_ARGS_ENV];
  return override?.trim() ? override : launchArgs?.trim() ? launchArgs : "";
};

const codexLaunchArgv = (launchArgs?: string): ReadonlyArray<string> => tokenizeCliArgs(launchArgs);

export const codexUsesStrictConfig = (launchArgs?: string) =>
  codexLaunchArgv(launchArgs).includes("--strict-config");

export const codexAppServerArgs = (launchArgs?: string, strictConfigVersion?: string | null) => {
  const args = codexLaunchArgv(launchArgs);
  // Strict config rejects this key before Codex 0.154. Leave unknown versions untouched.
  const setUnloadDelay =
    !args.includes("--strict-config") ||
    (strictConfigVersion != null &&
      parseSemver(strictConfigVersion) !== null &&
      compareSemverVersions(strictConfigVersion, "0.154.0") >= 0);
  return ["app-server", ...(setUnloadDelay ? ["-c", "thread_unload_delay_secs=0"] : []), ...args];
};

const sharedFlags = new Set(["--config", "-c", "--enable", "--disable", "--profile", "-p"]);
const mcpDisabled = new Set(["apps", "connectors", "plugins"]);
const execDisabled = new Set([...mcpDisabled, "hooks", "codex_hooks"]);

const filterLaunchArgs = (launchArgs: string | undefined, target: "exec" | "mcp") => {
  const args = codexLaunchArgv(launchArgs);
  const kept: string[] = [];
  const disabled = target === "exec" ? execDisabled : mcpDisabled;
  for (let index = 0; index < args.length; index++) {
    const { arg, flag, inline } = splitCliFlag(args[index]!, "cp");
    if (target === "exec" && (arg === "--strict-config" || arg === "--oss")) {
      kept.push(arg);
      continue;
    }
    if (!sharedFlags.has(flag) && !(target === "exec" && flag === "--local-provider")) continue;
    const value = inline ?? args[index + 1];
    if (value === undefined || (inline === undefined && value.startsWith("-"))) continue;
    if (inline === undefined) index++;
    // Codex can apply explicit --enable flags after trailing -c overrides.
    if (flag === "--enable" && disabled.has(value)) continue;
    if (inline === undefined) kept.push(arg, value);
    else kept.push(arg);
  }
  return kept;
};

export const codexExecLaunchArgs = (launchArgs?: string) => filterLaunchArgs(launchArgs, "exec");

export const codexMcpListLaunchArgs = (launchArgs?: string) => filterLaunchArgs(launchArgs, "mcp");
