import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiModule } from "../../sources/api/ApiModule.js";
import { ProviderUsageModule } from "../../sources/providerUsage/index.js";
import { testConfigRootedAt } from "../support/configModule.js";

const cleanups: (() => Promise<void>)[] = [];
const token = "t".repeat(43);

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.restoreAllMocks();
});

describe("API Antigravity plan usage routes and event journal", () => {
    it.skipIf(process.platform === "win32")(
        "serves Antigravity subscription limits on GET /v0/usage, refreshes via POST /v0/usage/refresh, and emits provider.usage.updated",
        async () => {
            const root = await mkdtemp(join(tmpdir(), "api-antigravity-usage-"));
            cleanups.push(() => rm(root, { recursive: true, force: true }));

            const binDir = join(root, ".local", "bin");
            await mkdir(binDir, { recursive: true });
            const agyBin = join(binDir, "agy");
            await writeFile(
                agyBin,
                [
                    "#!/bin/sh",
                    'printf "Gemini Models\\tWeekly Limit Remaining\\t84%%\\t2026-12-20T11:12:31Z\\n"',
                    'printf "Gemini Models\\tFive Hour Limit Remaining\\t89%%\\t2026-12-17T10:02:54Z\\n"',
                    'printf "Claude and GPT models\\tWeekly Limit Remaining\\t100%%\\t\\n"',
                    'printf "Claude and GPT models\\tFive Hour Limit Remaining\\t100%%\\t\\n"',
                ].join("\n"),
                "utf8",
            );
            await chmod(agyBin, 0o755);

            const config = await testConfigRootedAt(
                join(root, "install"),
                [`[api]`, `token = "${token}"`, `[harnesses.antigravity]`].join("\n"),
                {
                    environment: {
                        HOME: root,
                        PATH: "/usr/bin:/bin",
                        HAPPY_AGENT_PROGRAM_DIRECTORIES: "",
                    },
                },
            );
            const providerUsage = new ProviderUsageModule(config);
            cleanups.push(() => providerUsage.close());

            const context = createRootContext().named("api-antigravity-usage-test");
            const subscribe = () => () => undefined;
            const passive = new Proxy({}, { get: () => subscribe });
            const profile = { name: "Test", photo: null, version: 1, createdAt: 0, updatedAt: 0 };
            const usage = {
                onEvent: subscribe,
                readWindowUsage: vi.fn(async () => [{}, {}, {}, {}]),
            };

            const api = new ApiModule(
                passive as never,
                config,
                {
                    subscribe,
                    activeRunId: () => undefined,
                    latestAgentEvent: async () => undefined,
                } as never,
                { onUpdated: subscribe, status: () => ({}) } as never,
                passive as never,
                {
                    onEvent: subscribe,
                    settings: async () => ({}),
                    list: async () => [],
                    forAgent: async () => undefined,
                } as never,
                {
                    onEvent: subscribe,
                    list: async () => ({ projects: [] }),
                    listAgents: async () => [],
                } as never,
                {
                    onEvent: subscribe,
                    listPage: async () => ({ workspaces: [] }),
                    listAgents: async () => [],
                } as never,
                passive as never,
                passive as never,
                passive as never,
                {
                    onPending: subscribe,
                    onAppend: subscribe,
                    onToolSpawn: subscribe,
                    runningRun: async () => undefined,
                } as never,
                passive as never,
                { onEvent: subscribe, listPage: async () => ({ requests: [] }) } as never,
                usage as never,
                providerUsage,
                passive as never,
                { onIntegrationUpdated: subscribe, integration: async () => ({}) } as never,
                {
                    onEvent: subscribe,
                    get: async () => profile,
                    ensure: async () => profile,
                } as never,
                { onProcessEvent: subscribe, listProcesses: async () => [] } as never,
                passive as never,
                passive as never,
                {
                    enabled: false,
                    onProfileUpdated: subscribe,
                    onDraftUpdated: subscribe,
                    authenticationMethods: () => [],
                } as never,
                passive as never,
                { onUpdated: subscribe, get: async () => ({}) } as never,
            );
            cleanups.push(() => api.close());

            await api.beforeStart(context, {
                config: async () => undefined,
                childOf: async () => [],
                parentOf: async () => null,
            } as never);
            await api.markReady();

            const call = async <T>(
                method: "GET" | "POST",
                path: string,
                body?: unknown,
                expectedStatus = 200,
            ): Promise<T> => {
                const socket = new Socket();
                try {
                    const payload = body === undefined ? "" : JSON.stringify(body);
                    const stream = Readable.from(payload.length > 0 ? [Buffer.from(payload)] : []);
                    const request = Object.assign(stream, {
                        method,
                        url: path,
                        headers: {
                            authorization: `Bearer ${token}`,
                            ...(body === undefined
                                ? {}
                                : {
                                      "content-type": "application/json",
                                      "content-length": String(Buffer.byteLength(payload)),
                                  }),
                        },
                        socket,
                    }) as unknown as IncomingMessage;
                    const response = new ServerResponse(request);
                    const end = vi.spyOn(response, "end").mockImplementation(() => response);
                    await api.handleRequest(context, request, response);
                    const parsed = JSON.parse(String(end.mock.calls[0]?.[0])) as T;
                    expect(response.statusCode, JSON.stringify(parsed)).toBe(expectedStatus);
                    return parsed;
                } finally {
                    socket.destroy();
                }
            };

            const refresh = await call<{ started: string[]; skipped: unknown[] }>(
                "POST",
                "/v0/usage/refresh",
                { providerIds: ["antigravity"], force: true },
                202,
            );
            expect(refresh).toEqual({ started: ["antigravity"], skipped: [] });

            // Wait for the background refresh to settle and emit provider.usage.updated.
            const deadline = Date.now() + 5_000;
            let settledEntry: Record<string, unknown> | undefined;
            while (Date.now() < deadline) {
                const snapshot = await call<{ providers: Record<string, unknown>[] }>(
                    "GET",
                    "/v0/usage",
                );
                const antigravity = snapshot.providers.find(
                    (entry) => entry["providerId"] === "antigravity",
                );
                if (antigravity?.["refreshing"] === false && antigravity["usage"] !== null) {
                    settledEntry = antigravity;
                    break;
                }
                await new Promise((resolve) => setTimeout(resolve, 15));
            }

            expect(settledEntry).toBeDefined();
            expect(settledEntry).toMatchObject({
                providerId: "antigravity",
                type: "antigravity",
                enabled: true,
                signIn: "signed_in",
                error: null,
                refreshError: null,
                refreshing: false,
                usage: {
                    providerId: "antigravity",
                    vendor: "antigravity",
                    planName: null,
                    exhausted: false,
                    windows: {
                        fiveHour: {
                            usedPercent: 11,
                            resetsAt: Date.parse("2026-12-17T10:02:54Z"),
                            durationMs: 18_000_000,
                        },
                        weekly: {
                            usedPercent: 16,
                            resetsAt: Date.parse("2026-12-20T11:12:31Z"),
                            durationMs: 604_800_000,
                        },
                        monthly: null,
                    },
                    groups: [
                        {
                            id: "gemini_models",
                            label: "Gemini Models",
                            windows: {
                                fiveHour: { usedPercent: 11 },
                                weekly: { usedPercent: 16 },
                                monthly: null,
                            },
                        },
                        {
                            id: "claude_and_gpt_models",
                            label: "Claude and GPT models",
                            windows: {
                                fiveHour: { usedPercent: 0, resetsAt: null, startsAt: null },
                                weekly: { usedPercent: 0, resetsAt: null, startsAt: null },
                                monthly: null,
                            },
                        },
                    ],
                },
            });

            const journal = await call<{
                events: { type: string; payload: Record<string, unknown> }[];
            }>("GET", "/v0/events");
            const usageEvents = journal.events.filter(
                (event) =>
                    event.type === "provider.usage.updated" &&
                    event.payload["providerId"] === "antigravity",
            );
            expect(usageEvents.map((event) => event.payload["refreshing"])).toEqual([true, false]);
            expect(usageEvents[1]?.payload["usage"]).toEqual(settledEntry?.["usage"]);
        },
    );
});
