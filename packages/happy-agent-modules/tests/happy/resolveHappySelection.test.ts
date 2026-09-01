import { describe, expect, it } from "vitest";

import {
    happyInboundMessageId,
    resolveHappySelection,
    runSingleFlight,
} from "../../sources/happy/HappyModule.js";

const selection = {
    effort: "xhigh",
    modelId: "gpt-5.6-sol",
    permissionMode: "full_access" as const,
    providerId: "codex",
};

describe("resolving a Happy message model", () => {
    it("canonicalizes a unique provider-scoped model suffix", () => {
        expect(
            resolveHappySelection(
                [
                    {
                        effortLevels: ["high", "xhigh"],
                        id: "openai/gpt-5.6-sol",
                        providerId: "codex",
                    },
                ],
                selection,
            ),
        ).toEqual({ ...selection, modelId: "openai/gpt-5.6-sol" });
    });

    it("rejects an ambiguous model suffix", () => {
        expect(() =>
            resolveHappySelection(
                [
                    {
                        effortLevels: ["xhigh"],
                        id: "openai/gpt-5.6-sol",
                        providerId: "codex",
                    },
                    {
                        effortLevels: ["xhigh"],
                        id: "local/gpt-5.6-sol",
                        providerId: "codex",
                    },
                ],
                selection,
            ),
        ).toThrow("That model is not available in this Rig.");
    });
});

describe("identifying inbound Happy messages", () => {
    it("maps remote identities to stable distinct Agent Base identities", () => {
        const first = happyInboundMessageId("happy:remote-message-1");

        expect(first).toMatch(/^[a-z][a-z0-9]{31}$/);
        expect(happyInboundMessageId("happy:remote-message-1")).toBe(first);
        expect(happyInboundMessageId("happy:remote-message-2")).not.toBe(first);
    });

    it("collapses concurrent attachment work and permits a retry after failure", async () => {
        const pending = new Map<string, Promise<string>>();
        let calls = 0;
        const operation = async () => {
            calls += 1;
            await Promise.resolve();
            return "attached";
        };

        await expect(
            Promise.all(
                Array.from(
                    { length: 32 },
                    async () => await runSingleFlight(pending, "agent-1", operation),
                ),
            ),
        ).resolves.toEqual(Array.from({ length: 32 }, () => "attached"));
        expect(calls).toBe(1);
        expect(pending.size).toBe(0);

        await expect(
            runSingleFlight(pending, "agent-2", async () => {
                throw new Error("connection failed");
            }),
        ).rejects.toThrow("connection failed");
        await expect(runSingleFlight(pending, "agent-2", operation)).resolves.toBe("attached");
        expect(calls).toBe(2);
    });
});
