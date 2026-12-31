import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ADAPTER_TYPE, DEFAULT_COMMAND } from "../shared/constants.js";

const execFileAsync = promisify(execFile);

function asString(v, fallback = "") {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : fallback;
}

export function resolveAgyCommand(config = {}) {
  const configured = asString(config.command) || asString(config.agyCommand);
  if (configured) return configured;
  const localBin = path.join(os.homedir(), ".local", "bin", DEFAULT_COMMAND);
  if (fs.existsSync(localBin)) return localBin;
  return DEFAULT_COMMAND;
}

export function buildAgyPath(existingPath = "") {
  const home = os.homedir();
  const extra = [
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const parts = existingPath.split(":").filter(Boolean);
  for (const dir of extra) {
    if (!parts.includes(dir)) parts.push(dir);
  }
  return parts.join(":");
}

export async function testEnvironment(ctx = {}) {
  const config = ctx.config ?? {};
  const command = resolveAgyCommand(config);
  const checks = [];
  const env = {
    ...process.env,
    PATH: buildAgyPath(process.env.PATH || ""),
  };

  try {
    const { stdout, stderr } = await execFileAsync(command, ["--help"], {
      env,
      timeout: 15_000,
      maxBuffer: 512 * 1024,
    });
    const out = `${stdout}\n${stderr}`;
    const hasStreamJson = out.includes("stream-json");
    checks.push({
      level: "info",
      code: "antigravity_cli_found",
      message: `Antigravity CLI reachable at "${command}".`,
    });
    if (!hasStreamJson) {
      checks.push({
        level: "warn",
        code: "antigravity_stream_json_unverified",
        message: "CLI `--help` output did not mention `stream-json`; live transcript parsing may degrade.",
      });
    }
  } catch (err) {
    checks.push({
      level: "error",
      code: "antigravity_cli_missing",
      message: `Failed to execute Antigravity CLI "${command}": ${err instanceof Error ? err.message : String(err)}`,
      hint: "Install the Antigravity CLI (`agy`) or set `adapterConfig.command` to its absolute path.",
    });
    return {
      adapterType: ADAPTER_TYPE,
      status: "fail",
      checks,
      testedAt: new Date().toISOString(),
    };
  }

  const cwd = asString(config.cwd);
  if (cwd) {
    if (fs.existsSync(cwd) && fs.statSync(cwd).isDirectory()) {
      checks.push({
        level: "info",
        code: "antigravity_cwd_ok",
        message: `Working directory exists: ${cwd}`,
      });
    } else {
      checks.push({
        level: "error",
        code: "antigravity_cwd_missing",
        message: `Configured working directory does not exist: ${cwd}`,
      });
    }
  }

  const model = asString(config.model);
  if (model) {
    checks.push({
      level: "info",
      code: "antigravity_model_configured",
      message: `Configured model: ${model}`,
    });
  }

  const hasErrors = checks.some((c) => c.level === "error");
  const hasWarnings = checks.some((c) => c.level === "warn");

  return {
    adapterType: ADAPTER_TYPE,
    status: hasErrors ? "fail" : hasWarnings ? "warn" : "pass",
    checks,
    testedAt: new Date().toISOString(),
  };
}
