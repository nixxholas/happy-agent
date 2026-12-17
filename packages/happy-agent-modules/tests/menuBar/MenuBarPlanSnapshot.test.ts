import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

const SWIFT_TEST_SOURCE = `
import Foundation

func check(_ condition: @autoclosure () -> Bool, _ message: String, line: Int = #line) {
    if !condition() {
        fputs("Assertion failed on line \\(line): \\(message)\\n", stderr)
        exit(1)
    }
}

func runTests() throws {
    let fiveHourResetMs: Int64 = 1_797_498_174_000
    let weeklyResetMs: Int64 = 1_797_765_151_000
    let now = Date(timeIntervalSince1970: 1_797_489_600)

    let configPayload: [String: Any] = [
        "config": [
            "providers": [
                "codex": ["name": "Current CLI"],
                "antigravity": ["name": "Antigravity"],
                "agy_work": ["name": "Work"],
            ],
        ],
    ]

    // 1. Cold start before first reading arrives: Antigravity gets a placeholder row in place.
    let initialUsage: [String: Any] = [
        "providers": [
            [
                "providerId": "codex",
                "type": "codex",
                "enabled": true,
                "checkedAt": NSNull(),
                "refreshing": true,
                "usage": NSNull(),
            ],
            [
                "providerId": "antigravity",
                "type": "antigravity",
                "enabled": true,
                "checkedAt": NSNull(),
                "refreshing": true,
                "usage": NSNull(),
            ],
        ],
        "day": [:],
    ]

    var book = PlanBook()
    guard let initialRead = DaemonSnapshotReader.plans(usageBody: initialUsage, configBody: configPayload) else {
        check(false, "Expected initial plans to decode")
        return
    }
    let initialVendors = book.update(initialRead.0, now: now)
    check(initialVendors.map(\\.type) == ["codex", "antigravity"], "Expected codex and antigravity vendor sections")
    check(initialVendors[1].name == "Antigravity", "Expected Antigravity vendor header name")
    check(initialVendors[1].plans.count == 1 && initialVendors[1].plans[0].isPlaceholder, "Expected Antigravity placeholder before first reading")

    // 2. First reading arrives with Gemini Models (89% 5h left, 84% week left) and untouched Claude and GPT models (100% left, null resetsAt).
    let measuredUsage: [String: Any] = [
        "providers": [
            [
                "providerId": "codex",
                "type": "codex",
                "enabled": true,
                "checkedAt": 1_797_489_600_100 as Int64,
                "refreshing": false,
                "usage": [
                    "providerId": "codex",
                    "vendor": "codex",
                    "planName": "Pro",
                    "exhausted": false,
                    "windows": [
                        "fiveHour": ["usedPercent": 8, "resetsAt": fiveHourResetMs],
                        "weekly": ["usedPercent": 22, "resetsAt": weeklyResetMs],
                        "monthly": NSNull(),
                    ],
                ],
            ],
            [
                "providerId": "antigravity",
                "type": "antigravity",
                "enabled": true,
                "checkedAt": 1_797_489_600_100 as Int64,
                "refreshing": false,
                "usage": [
                    "providerId": "antigravity",
                    "vendor": "antigravity",
                    "planName": NSNull(),
                    "exhausted": false,
                    "windows": [
                        "fiveHour": ["usedPercent": 11, "resetsAt": fiveHourResetMs],
                        "weekly": ["usedPercent": 16, "resetsAt": weeklyResetMs],
                        "monthly": NSNull(),
                    ],
                    "groups": [
                        [
                            "id": "gemini_models",
                            "label": "Gemini Models",
                            "windows": [
                                "fiveHour": ["usedPercent": 11, "resetsAt": fiveHourResetMs],
                                "weekly": ["usedPercent": 16, "resetsAt": weeklyResetMs],
                                "monthly": NSNull(),
                            ],
                        ],
                        [
                            "id": "claude_and_gpt_models",
                            "label": "Claude and GPT models",
                            "windows": [
                                "fiveHour": ["usedPercent": 0, "resetsAt": NSNull()],
                                "weekly": ["usedPercent": 0, "resetsAt": NSNull()],
                                "monthly": NSNull(),
                            ],
                        ],
                    ],
                ],
            ],
            [
                "providerId": "agy_work",
                "type": "antigravity",
                "enabled": true,
                "checkedAt": 1_797_489_600_100 as Int64,
                "refreshing": false,
                "usage": [
                    "providerId": "agy_work",
                    "vendor": "antigravity",
                    "planName": NSNull(),
                    "exhausted": false,
                    "windows": [
                        "fiveHour": ["usedPercent": 25, "resetsAt": fiveHourResetMs],
                        "weekly": ["usedPercent": 40, "resetsAt": weeklyResetMs],
                        "monthly": NSNull(),
                    ],
                    "groups": [
                        [
                            "id": "gemini_models",
                            "label": "Gemini Models",
                            "windows": [
                                "fiveHour": ["usedPercent": 25, "resetsAt": fiveHourResetMs],
                                "weekly": ["usedPercent": 40, "resetsAt": weeklyResetMs],
                                "monthly": NSNull(),
                            ],
                        ],
                    ],
                ],
            ],
        ],
        "day": [:],
    ]

    guard let measuredRead = DaemonSnapshotReader.plans(usageBody: measuredUsage, configBody: configPayload) else {
        check(false, "Expected measured plans to decode")
        return
    }
    let measuredVendors = book.update(measuredRead.0, now: now)
    let agyVendor = measuredVendors[1]
    check(agyVendor.columns == [.session, .week], "Expected Session and Week columns for Antigravity")
    check(agyVendor.plans.count == 3, "Expected two bucket rows for default Antigravity plus one for Work")

    let geminiRow = agyVendor.plans[0]
    check(geminiRow.name == "Gemini Models", "Expected Gemini Models row title, got \\(geminiRow.name)")
    check(Int(geminiRow.windows[0].remainingPercent.rounded()) == 89, "Expected 89% remaining for 5h (never inverted)")
    check(Int(geminiRow.windows[1].remainingPercent.rounded()) == 84, "Expected 84% remaining for Week (never inverted)")
    check(geminiRow.limiting?.kind == .week, "Expected tighter Week window (16% used vs 11% used) to be limiting")
    check(geminiRow.limiting?.resetsAt != nil, "Expected limiting window reset date")
    let geminiTooltip = PlanRowView.tooltip(geminiRow)
    check(geminiTooltip.contains("Session: 89% left, resets "), "Expected 89% left in tooltip: \\(geminiTooltip)")
    check(geminiTooltip.contains("Week: 84% left, resets "), "Expected 84% left in tooltip: \\(geminiTooltip)")

    let secondaryRow = agyVendor.plans[1]
    check(secondaryRow.name == "Claude and GPT models", "Expected secondary bucket row title")
    check(Int(secondaryRow.windows[0].remainingPercent.rounded()) == 100, "Expected 100% remaining on untouched 5h")
    check(Int(secondaryRow.windows[1].remainingPercent.rounded()) == 100, "Expected 100% remaining on untouched Week")
    check(secondaryRow.limiting?.resetsAt == nil, "Expected untouched bucket to have nil reset timestamp")
    let secondaryTooltip = PlanRowView.tooltip(secondaryRow)
    check(secondaryTooltip == "Claude and GPT models\\nSession: 100% left\\nWeek: 100% left", "Unexpected untouched tooltip: \\(secondaryTooltip)")

    let workRow = agyVendor.plans[2]
    check(workRow.name == "Work · Gemini Models", "Expected custom account prefix on secondary Antigravity harness, got \\(workRow.name)")

    // 3. Reconnect with null usage after 5h reset has passed: PlanBook keeps both bucket rows and renews the passed 5h window to 100% left.
    let afterFiveHourReset = Date(timeIntervalSince1970: Double(fiveHourResetMs) / 1000 + 60)
    guard let reconnectRead = DaemonSnapshotReader.plans(usageBody: initialUsage, configBody: configPayload) else {
        check(false, "Expected reconnect plans to decode")
        return
    }
    let carriedVendors = book.update(reconnectRead.0, now: afterFiveHourReset)
    let carriedGemini = carriedVendors[1].plans[0]
    check(carriedVendors[1].plans.map(\\.name) == ["Gemini Models", "Claude and GPT models"], "Expected both bucket rows preserved across reconnect")
    check(Int(carriedGemini.windows[0].remainingPercent.rounded()) == 100, "Expected expired 5h window to renew to 100% remaining")
    check(carriedGemini.windows[0].resetsAt == nil, "Expected expired 5h window reset cleared")
    check(Int(carriedGemini.windows[1].remainingPercent.rounded()) == 84, "Expected unexpired weekly window retained at 84% remaining")
}

try runTests()
print("SWIFT_PLAN_SNAPSHOT_TESTS_OK")
`;

describe("macOS Swift menu bar plan snapshot", () => {
    it.skipIf(process.platform !== "darwin")(
        "decodes Antigravity model-bucket groups, preserves remaining percentages, and keeps rows stable in PlanBook",
        async () => {
            const scratch = await mkdtemp(join(tmpdir(), "happy-swift-menubar-test-"));
            roots.push(scratch);
            const moduleCache = join(scratch, "module-cache");
            await mkdir(moduleCache, { recursive: true });

            const nativeRoot = resolve(
                dirname(fileURLToPath(import.meta.url)),
                "../../sources/menuBar/native",
            );
            const swiftSources = (await readdir(nativeRoot))
                .filter((name) => name.endsWith(".swift") && name !== "main.swift")
                .map((name) => join(nativeRoot, name));
            const mainFile = join(scratch, "main.swift");
            const binary = join(scratch, "plan-snapshot-tests");
            await writeFile(mainFile, SWIFT_TEST_SOURCE, "utf8");

            await execFileAsync(
                "swiftc",
                [
                    "-module-cache-path",
                    moduleCache,
                    "-swift-version",
                    "5",
                    "-o",
                    binary,
                    ...swiftSources,
                    mainFile,
                ],
                { timeout: 120_000 },
            );

            const { stdout } = await execFileAsync(binary, [], { timeout: 15_000 });
            expect(stdout.trim()).toBe("SWIFT_PLAN_SNAPSHOT_TESTS_OK");
        },
        120_000,
    );
});
