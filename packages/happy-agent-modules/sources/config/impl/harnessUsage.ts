import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

import type { ProviderUsage, ProviderUsageWindow } from "@slopus/happy-providers";

import { execFileHidden } from "../../utils/hiddenChildProcess.js";

/** Share of one quota window a foreign agent says is left. */
export interface HarnessUsageWindow {
    /** Which models the window covers, in the agent's words, such as "Gemini Models". */
    readonly scope: string;
    /** The window, in the agent's words, such as "Weekly Limit Remaining". */
    readonly window: string;
    readonly remainingPercent: number;
    /** ISO time the window resets, or null when unreported. */
    readonly resetsAt: string | null;
}

/** One model-bucket quota group reported by a multi-bucket vendor such as Antigravity. */
export interface ProviderUsageWindowGroup {
    readonly id: string;
    readonly label: string;
    readonly windows: {
        readonly fiveHour: ProviderUsageWindow | null;
        readonly weekly: ProviderUsageWindow | null;
        readonly monthly: ProviderUsageWindow | null;
    };
}

export type ConfiguredProviderUsageVendor = ProviderUsage["vendor"] | "antigravity";

declare module "@slopus/happy-providers" {
    interface ProviderUsage {
        readonly groups?: readonly ProviderUsageWindowGroup[];
    }
}

/**
 * Normalized account usage across every vendor Happy reads, widening the published
 * `@slopus/happy-providers` interface with Antigravity's per-bucket window groups.
 */
export type ConfiguredProviderUsage = ProviderUsage;

export interface ReadAntigravityUsageOptions {
    readonly command?: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
}

export interface FetchAntigravityProviderUsageOptions extends ReadAntigravityUsageOptions {
    readonly env?: NodeJS.ProcessEnv;
    readonly now?: () => number;
    readonly onSignIn?: (signIn: "signed_out") => void;
    readonly providerId?: string;
}

const USAGE_TIMEOUT_MS = 60_000;
const FIVE_HOUR_MS = 5 * 60 * 60 * 1_000;
const WEEKLY_MS = 7 * 24 * 60 * 60 * 1_000;
const MONTHLY_MS = 30 * 24 * 60 * 60 * 1_000;
const SIGNED_OUT_PATTERN = /please sign in|authentication required|not logged in/iu;

/**
 * Resolve the `agy` executable the daemon should run: an explicit harness command first, then
 * `AGY_BIN`, then `PATH`, and finally Antigravity's standard standalone and package-manager
 * install locations so a daemon launched by Desktop with launchd's short `PATH` still finds
 * `~/.local/bin/agy`. Returns `null` when no executable is present on disk.
 */
export function resolveAntigravityExecutable(
    environment: Readonly<NodeJS.ProcessEnv>,
    configuredCommand?: string,
    platform: NodeJS.Platform = process.platform,
): string | null {
    const explicit = configuredCommand?.trim() || environment["AGY_BIN"]?.trim();
    if (explicit !== undefined && explicit.length > 0) {
        if (explicit.includes("/") || explicit.includes("\\") || isAbsolute(explicit)) {
            return isExecutableFile(explicit, platform) ? explicit : null;
        }
        return findOnPath(explicit, environment, platform);
    }
    const fromPath = findOnPath("agy", environment, platform);
    if (fromPath !== null) return fromPath;
    for (const candidate of standardAntigravityCandidates(environment, platform)) {
        if (isExecutableFile(candidate, platform)) return candidate;
    }
    return null;
}

/**
 * Antigravity's own quota, from `agy -p /usage`: one tab-separated row per window, naming the
 * models it covers, the window, the share left, and when it resets. The command reads the
 * signed-in account's quota without running a model. `AGY_BIN` names another `agy`, as it does
 * for the adapter.
 */
export async function readAntigravityUsage(
    environment: NodeJS.ProcessEnv,
    options: ReadAntigravityUsageOptions = {},
): Promise<readonly HarnessUsageWindow[]> {
    const stdout = await execAntigravityUsage(environment, options);
    return parseAntigravityUsage(stdout);
}

/**
 * Read one Antigravity account's subscription usage into the daemon's normalized `ProviderUsage`
 * shape. Returns `null` when `agy` is missing, signed out, or reports no recognizable quota
 * windows, and notifies `onSignIn("signed_out")` only on definite missing-CLI or sign-out output.
 */
export async function fetchAntigravityProviderUsage(
    options: FetchAntigravityProviderUsageOptions = {},
): Promise<ConfiguredProviderUsage | null> {
    const environment = options.env ?? process.env;
    const now = options.now ?? Date.now;
    try {
        const stdout = await execAntigravityUsage(environment, options);
        if (SIGNED_OUT_PATTERN.test(stdout)) {
            options.onSignIn?.("signed_out");
            return null;
        }
        return parseAntigravityProviderUsage(parseAntigravityUsage(stdout), {
            capturedAt: now(),
            providerId: options.providerId ?? "antigravity",
        });
    } catch (error: unknown) {
        const errno = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
        if (errno?.code === "ENOENT") {
            options.onSignIn?.("signed_out");
            return null;
        }
        const combined = `${errno?.stdout ?? ""}\n${errno?.stderr ?? ""}\n${errno?.message ?? ""}`;
        if (SIGNED_OUT_PATTERN.test(combined)) {
            options.onSignIn?.("signed_out");
        }
        return null;
    }
}

async function execAntigravityUsage(
    environment: NodeJS.ProcessEnv,
    options: ReadAntigravityUsageOptions,
): Promise<string> {
    const fallback =
        options.command?.trim() ||
        environment["AGY_BIN"]?.trim() ||
        (process.platform === "win32" ? "agy.exe" : "agy");
    const binary = resolveAntigravityExecutable(environment, options.command) ?? fallback;
    return await new Promise<string>((resolve, reject) => {
        const child = execFileHidden(
            binary,
            ["-p", "/usage"],
            {
                env: environment,
                timeout: options.timeoutMs ?? USAGE_TIMEOUT_MS,
                maxBuffer: 1024 * 1024,
                ...(options.signal === undefined ? {} : { signal: options.signal }),
            },
            (error, stdout, stderr) => {
                if (error === null) {
                    resolve(stdout);
                    return;
                }
                reject(Object.assign(error, { stdout, stderr }));
            },
        );
        child.stdin?.end();
    });
}

export function parseAntigravityUsage(output: string): readonly HarnessUsageWindow[] {
    const windows: HarnessUsageWindow[] = [];
    for (const line of output.split(/\r?\n/u)) {
        const rawColumns = line.split("\t");
        if (rawColumns.length !== 3 && rawColumns.length !== 4) continue;
        const scope = rawColumns[0]?.trim() ?? "";
        const window = rawColumns[1]?.trim() ?? "";
        const remaining = rawColumns[2]?.trim() ?? "";
        const resetsAt = rawColumns[3]?.trim() ?? "";
        const match = /^(\d+(?:\.\d+)?)\s*%?$/u.exec(remaining);
        if (scope === "" || window === "" || match === null) continue;
        const percent = Number.parseFloat(match[1]!);
        if (!Number.isFinite(percent) || percent < 0 || percent > 100) continue;
        const parsedReset = resetsAt === "" ? Number.NaN : Date.parse(resetsAt);
        windows.push({
            scope,
            window,
            remainingPercent: percent,
            resetsAt: Number.isFinite(parsedReset) ? resetsAt : null,
        });
    }
    return windows;
}

/**
 * Convert Antigravity's remaining-percentage TSV rows into a normalized `ConfiguredProviderUsage`
 * reading, keeping `Gemini Models` as the primary top-level `windows` pair while exposing every
 * reported model bucket in `groups`.
 */
export function parseAntigravityProviderUsage(
    rows: readonly HarnessUsageWindow[],
    context: { readonly capturedAt: number; readonly providerId: string },
): ConfiguredProviderUsage | null {
    const buckets = new Map<
        string,
        {
            id: string;
            label: string;
            windows: {
                fiveHour: ProviderUsageWindow | null;
                weekly: ProviderUsageWindow | null;
                monthly: ProviderUsageWindow | null;
            };
        }
    >();

    for (const row of rows) {
        const slot = classifyAntigravityWindow(row.window);
        if (slot === null) continue;
        const id = bucketId(row.scope);
        if (id.length === 0) continue;
        let bucket = buckets.get(id);
        if (bucket === undefined) {
            bucket = {
                id,
                label: row.scope,
                windows: { fiveHour: null, weekly: null, monthly: null },
            };
            buckets.set(id, bucket);
        }
        const clampedRemaining = Math.min(Math.max(row.remainingPercent, 0), 100);
        const usedPercent = Math.round((100 - clampedRemaining) * 100) / 100;
        const parsedReset = row.resetsAt === null ? Number.NaN : Date.parse(row.resetsAt);
        const resetsAt = Number.isFinite(parsedReset) ? parsedReset : null;
        bucket.windows[slot.kind] = {
            usedPercent,
            resetsAt,
            startsAt: resetsAt === null ? null : resetsAt - slot.durationMs,
            durationMs: slot.durationMs,
        };
    }

    const validGroups = [...buckets.values()].filter(
        (group) =>
            group.windows.fiveHour !== null ||
            group.windows.weekly !== null ||
            group.windows.monthly !== null,
    );
    if (validGroups.length === 0) return null;

    // Gemini Models is Antigravity's primary bucket: always list Gemini buckets first while
    // keeping every bucket's relative order stable.
    const groups: ProviderUsageWindowGroup[] = [
        ...validGroups.filter((group) => isPrimaryGeminiBucket(group.label)),
        ...validGroups.filter((group) => !isPrimaryGeminiBucket(group.label)),
    ];
    const primary = groups[0]!;
    const exhausted = groups.every(isGroupExhausted);

    return {
        providerId: context.providerId,
        vendor: "antigravity" as ProviderUsage["vendor"],
        capturedAt: context.capturedAt,
        planName: null,
        exhausted,
        windows: {
            fiveHour: primary.windows.fiveHour,
            weekly: primary.windows.weekly,
            monthly: primary.windows.monthly,
        },
        groups,
        credits: null,
    };
}

export function parseAntigravityProviderUsageOutput(
    output: string,
    context: { readonly capturedAt: number; readonly providerId: string },
): ConfiguredProviderUsage | null {
    return parseAntigravityProviderUsage(parseAntigravityUsage(output), context);
}

function classifyAntigravityWindow(label: string): {
    readonly kind: "fiveHour" | "weekly" | "monthly";
    readonly durationMs: number;
} | null {
    if (/five[\s-]*hour|\b5\s*h(?:our)?s?\b|session/iu.test(label)) {
        return { kind: "fiveHour", durationMs: FIVE_HOUR_MS };
    }
    if (/week|seven[\s-]*day|\b7\s*d(?:ay)?s?\b/iu.test(label)) {
        return { kind: "weekly", durationMs: WEEKLY_MS };
    }
    if (/month|thirty[\s-]*day|\b30\s*d(?:ay)?s?\b/iu.test(label)) {
        return { kind: "monthly", durationMs: MONTHLY_MS };
    }
    return null;
}

function bucketId(scope: string): string {
    return scope
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, "_")
        .replace(/^_+|_+$/gu, "");
}

function isPrimaryGeminiBucket(label: string): boolean {
    return /^gemini\b/iu.test(label.trim());
}

function isGroupExhausted(group: ProviderUsageWindowGroup): boolean {
    const { fiveHour, weekly, monthly } = group.windows;
    return (
        (fiveHour !== null && fiveHour.usedPercent >= 100) ||
        (weekly !== null && weekly.usedPercent >= 100) ||
        (monthly !== null && monthly.usedPercent >= 100)
    );
}

function findOnPath(
    program: string,
    environment: Readonly<NodeJS.ProcessEnv>,
    platform: NodeJS.Platform,
): string | null {
    const names =
        platform === "win32" && !/\.(?:exe|cmd|bat)$/iu.test(program)
            ? [`${program}.exe`, `${program}.cmd`, program]
            : [program];
    for (const directory of (environment["PATH"] ?? "").split(delimiter)) {
        if (directory.length === 0) continue;
        for (const name of names) {
            const candidate = join(directory, name);
            if (isExecutableFile(candidate, platform)) return candidate;
        }
    }
    return null;
}

function standardAntigravityCandidates(
    environment: Readonly<NodeJS.ProcessEnv>,
    platform: NodeJS.Platform,
): readonly string[] {
    const home = environment["HOME"]?.trim() || environment["USERPROFILE"]?.trim() || homedir();
    if (platform === "win32") {
        const localAppData = environment["LOCALAPPDATA"]?.trim();
        const appData = environment["APPDATA"]?.trim();
        return [
            ...(localAppData ? [join(localAppData, "agy", "bin", "agy.exe")] : []),
            join(home, ".antigravity", "bin", "agy.exe"),
            ...(appData ? [join(appData, "npm", "agy.cmd")] : []),
        ];
    }
    const configuredDirs = environment["HAPPY_AGENT_PROGRAM_DIRECTORIES"];
    const programDirs =
        configuredDirs !== undefined
            ? configuredDirs.split(delimiter).filter((directory) => isAbsolute(directory))
            : ["/opt/homebrew/bin", "/usr/local/bin"];
    return [
        join(home, ".local", "bin", "agy"),
        join(home, ".antigravity", "bin", "agy"),
        ...programDirs.map((directory) => join(directory, "agy")),
    ];
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
    try {
        if (!statSync(path).isFile()) return false;
        if (platform !== "win32") accessSync(path, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}
