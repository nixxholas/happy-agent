import { describe, expect, it } from "vitest";

import { resolveHappySelection } from "../../sources/happy/HappyModule.js";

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
