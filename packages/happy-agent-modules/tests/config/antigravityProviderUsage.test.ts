import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import {
    fetchAntigravityProviderUsage,
    parseAntigravityProviderUsageOutput,
    parseAntigravityUsage,
    resolveAntigravityExecutable,
} from "../../sources/config/impl/harnessUsage.js";
import type { ProviderSignInObservation } from "../../sources/config/index.js";
import { ProviderUsageModule } from "../../sources/providerUsage/index.js";
import { testConfigRootedAt } from "../support/configModule.js";

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "happy-antigravity-usage-"));
    roots.push(directory);
    return directory;
}

async function stubExecutable(directory: string, name: string, script: string): Promise<string> {
    await mkdir(directory, { recursive: true });
    const path = join(directory, name);
    await writeFile(path, `#!/bin/sh\n${script}\n`, "utf8");
    await chmod(path, 0o755);
    return path;
}

describe("Antigravity subscription usage", () => {
    it("maps remaining percentages to usedPercent and parses optional ISO reset timestamps across model buckets", () => {
        const capturedAt = 1_797_489_600_000;
        const tsv = [
            "Gemini Models\tWeekly Limit Remaining\t84%\t2026-12-20T11:12:31Z",
            "Gemini Models\tFive Hour Limit Remaining\t89%\t2026-12-17T10:02:54Z",
            "Claude and GPT models\tWeekly Limit Remaining\t100%\t",
            "Claude and GPT models\tFive Hour Limit Remaining\t100%\t",
        ].join("\n");

        expect(parseAntigravityUsage(tsv)).toEqual([
            {
                scope: "Gemini Models",
                window: "Weekly Limit Remaining",
                remainingPercent: 84,
                resetsAt: "2026-12-20T11:12:31Z",
            },
            {
                scope: "Gemini Models",
                window: "Five Hour Limit Remaining",
                remainingPercent: 89,
                resetsAt: "2026-12-17T10:02:54Z",
            },
            {
                scope: "Claude and GPT models",
                window: "Weekly Limit Remaining",
                remainingPercent: 100,
                resetsAt: null,
            },
            {
                scope: "Claude and GPT models",
                window: "Five Hour Limit Remaining",
                remainingPercent: 100,
                resetsAt: null,
            },
        ]);

        const usage = parseAntigravityProviderUsageOutput(tsv, {
            capturedAt,
            providerId: "antigravity",
        });
        const fiveHourReset = Date.parse("2026-12-17T10:02:54Z");
        const weeklyReset = Date.parse("2026-12-20T11:12:31Z");

        expect(usage).toEqual({
            providerId: "antigravity",
            vendor: "antigravity",
            capturedAt,
            planName: null,
            exhausted: false,
            windows: {
                fiveHour: {
                    usedPercent: 11,
                    resetsAt: fiveHourReset,
                    startsAt: fiveHourReset - 18_000_000,
                    durationMs: 18_000_000,
                },
                weekly: {
                    usedPercent: 16,
                    resetsAt: weeklyReset,
                    startsAt: weeklyReset - 604_800_000,
                    durationMs: 604_800_000,
                },
                monthly: null,
            },
            groups: [
                {
                    id: "gemini_models",
                    label: "Gemini Models",
                    windows: {
                        fiveHour: {
                            usedPercent: 11,
                            resetsAt: fiveHourReset,
                            startsAt: fiveHourReset - 18_000_000,
                            durationMs: 18_000_000,
                        },
                        weekly: {
                            usedPercent: 16,
                            resetsAt: weeklyReset,
                            startsAt: weeklyReset - 604_800_000,
                            durationMs: 604_800_000,
                        },
                        monthly: null,
                    },
                },
                {
                    id: "claude_and_gpt_models",
                    label: "Claude and GPT models",
                    windows: {
                        fiveHour: {
                            usedPercent: 0,
                            resetsAt: null,
                            startsAt: null,
                            durationMs: 18_000_000,
                        },
                        weekly: {
                            usedPercent: 0,
                            resetsAt: null,
                            startsAt: null,
                            durationMs: 604_800_000,
                        },
                        monthly: null,
                    },
                },
            ],
            credits: null,
        });
    });

    it("keeps Gemini Models as the primary bucket regardless of line order and ignores malformed lines", () => {
        const tsv = [
            "Model Family\tWindow\tRemaining\tResets",
            "Claude and GPT models\tFive Hour Limit Remaining\t75.5%\t2026-12-17T12:00:00Z",
            "Claude and GPT models\tWeekly Limit Remaining\t100%",
            "Gemini Models\tFive Hour Limit Remaining\t0%\t2026-12-17T09:00:00Z",
            "Gemini Models\tUnknown Window\t50%\t2026-12-17T09:00:00Z",
            "Gemini Models\tWeekly Limit Remaining\t120%\t2026-12-20T09:00:00Z",
            "Gemini Models\tWeekly Limit Remaining\t-5%\t2026-12-20T09:00:00Z",
            "malformed line without tabs",
        ].join("\r\n");

        const usage = parseAntigravityProviderUsageOutput(tsv, {
            capturedAt: 1_797_489_600_000,
            providerId: "antigravity",
        });

        expect(usage?.groups?.map((group) => group.id)).toEqual([
            "gemini_models",
            "claude_and_gpt_models",
        ]);
        expect(usage?.windows.fiveHour?.usedPercent).toBe(100);
        expect(usage?.windows.weekly).toBeNull();
        // Only Gemini Models is at 0% remaining; Claude and GPT models still has 75.5% left.
        expect(usage?.exhausted).toBe(false);
        expect(usage?.groups?.[1]?.windows.fiveHour?.usedPercent).toBe(24.5);
        expect(usage?.groups?.[1]?.windows.weekly).toEqual({
            usedPercent: 0,
            resetsAt: null,
            startsAt: null,
            durationMs: 604_800_000,
        });
    });

    it("marks the reading exhausted only when every reported bucket has a full window", () => {
        const exhausted = parseAntigravityProviderUsageOutput(
            [
                "Gemini Models\tFive Hour Limit Remaining\t0%\t2026-12-17T10:02:54Z",
                "Gemini Models\tWeekly Limit Remaining\t40%\t2026-12-20T11:12:31Z",
                "Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-21T00:00:00Z",
            ].join("\n"),
            { capturedAt: 1_797_489_600_000, providerId: "antigravity" },
        );
        expect(exhausted?.exhausted).toBe(true);
        expect(
            parseAntigravityProviderUsageOutput("noise only\n\n", {
                capturedAt: 1,
                providerId: "antigravity",
            }),
        ).toBeNull();
    });

    it.skipIf(process.platform === "win32")(
        "discovers ~/.local/bin/agy under a launchd-style short PATH and handles signed-out and missing CLIs cleanly",
        async () => {
            const home = await temporaryDirectory();
            const localAgy = await stubExecutable(
                join(home, ".local", "bin"),
                "agy",
                'printf "Gemini Models\\tFive Hour Limit Remaining\\t89%%\\t2026-12-17T10:02:54Z\\nGemini Models\\tWeekly Limit Remaining\\t84%%\\t2026-12-20T11:12:31Z\\n"',
            );
            const isolatedEnv: NodeJS.ProcessEnv = {
                HOME: home,
                PATH: "/usr/bin:/bin",
                HAPPY_AGENT_PROGRAM_DIRECTORIES: "",
            };

            expect(resolveAntigravityExecutable(isolatedEnv)).toBe(localAgy);

            const config = await testConfigRootedAt(
                await temporaryDirectory(),
                "[harnesses.antigravity]\n",
                {
                    environment: isolatedEnv,
                },
            );
            expect(config.hasProviderUsageSource("antigravity")).toBe(true);

            const module = new ProviderUsageModule(config);
            const ctx = createRootContext().named("antigravity-usage-test");
            try {
                const entry = await module.refresh(ctx, "antigravity");
                expect(entry?.signIn).toBe("signed_in");
                expect(entry?.error).toBeNull();
                expect(entry?.usage?.vendor).toBe("antigravity");
                expect(entry?.usage?.windows.fiveHour?.usedPercent).toBe(11);
                expect(entry?.usage?.windows.weekly?.usedPercent).toBe(16);
                expect(entry?.usage?.groups?.[0]?.windows.fiveHour?.capturedAt).toBeTypeOf(
                    "number",
                );
            } finally {
                await module.close();
            }

            // Signed-out CLI output returns null and notifies onSignIn("signed_out").
            const signedOutAgy = await stubExecutable(
                join(home, "signed-out"),
                "agy",
                'echo "Error: authentication required. Run agy to log in." >&2; exit 1',
            );
            const observations: ProviderSignInObservation[] = [];
            const signedOutUsage = await fetchAntigravityProviderUsage({
                command: signedOutAgy,
                env: isolatedEnv,
                onSignIn: (signIn) => observations.push(signIn),
            });
            expect(signedOutUsage).toBeNull();
            expect(observations).toEqual(["signed_out"]);

            // Missing CLI binary returns null and notifies onSignIn("signed_out").
            const missingObservations: ProviderSignInObservation[] = [];
            const missingUsage = await fetchAntigravityProviderUsage({
                command: join(home, "does-not-exist", "agy"),
                env: isolatedEnv,
                onSignIn: (signIn) => missingObservations.push(signIn),
            });
            expect(missingUsage).toBeNull();
            expect(missingObservations).toEqual(["signed_out"]);
        },
    );
});
