import type { ProviderUsageWindow } from "@slopus/happy-providers";

import type { ConfiguredProviderUsage, ProviderUsageWindowGroup } from "../config/index.js";

/**
 * Where an account stands, judged only from the vendor's latest reading and the clock.
 *
 * - `measured`: no full window stands in the way, so the reading is what the vendor last said.
 * - `blocked`: a full window resets at `resetsAt`, and nothing about the account can change
 *   before then.
 * - `resetPassed`: the full window that blocked the account reset at `resetAt`, and no vendor
 *   reading since has said where the account stands now. The old numbers are not current, and
 *   the account is not known to work either.
 */
export type ProviderAccountState =
    | { readonly kind: "measured" }
    | { readonly kind: "blocked"; readonly resetsAt: number }
    | { readonly kind: "resetPassed"; readonly resetAt: number };

/**
 * The state of the account whose latest reading is `usage`.
 *
 * With several full windows on one quota pool the account works again only once the last one
 * resets, so it stays blocked until then. On a multi-bucket account (`usage.groups` with more than
 * one model bucket), independent buckets spend separately: the whole account is blocked only while
 * every bucket has a full window, until the earliest bucket resets. A full window still on the
 * reading after its reset has not been measured since; a vendor that measured it again either names
 * the next reset or reports it no longer full. An exhausted account whose full window is unknown
 * has no reset to wait for and counts as measured.
 */
export function providerAccountState(
    usage: ConfiguredProviderUsage | null,
    now: number,
): ProviderAccountState {
    if (usage === null) return { kind: "measured" };

    let passedResetAt: number | null = null;
    for (const window of windowsOf(usage)) {
        if (window === null || window.usedPercent < 100 || window.resetsAt === null) continue;
        if (window.resetsAt <= now) {
            passedResetAt = Math.max(passedResetAt ?? window.resetsAt, window.resetsAt);
        }
    }
    if (passedResetAt !== null) return { kind: "resetPassed", resetAt: passedResetAt };

    if (usage.groups !== undefined && usage.groups.length > 1) {
        let earliestGroupReset: number | null = null;
        for (const group of usage.groups) {
            const groupReset = blockingResetOfGroup(group);
            if (groupReset === null) return { kind: "measured" };
            earliestGroupReset = Math.min(earliestGroupReset ?? groupReset, groupReset);
        }
        return earliestGroupReset === null
            ? { kind: "measured" }
            : { kind: "blocked", resetsAt: earliestGroupReset };
    }

    let resetAt: number | null = null;
    for (const window of windowsOf(usage)) {
        if (window === null || window.usedPercent < 100 || window.resetsAt === null) continue;
        resetAt = Math.max(resetAt ?? window.resetsAt, window.resetsAt);
    }
    if (resetAt === null) return { kind: "measured" };
    return { kind: "blocked", resetsAt: resetAt };
}

/**
 * The reset instant that warrants a post-reset recheck: the blocking or passed reset when one
 * exists, or, on a multi-bucket account where one bucket is full while another still works, the
 * earliest future reset among full buckets.
 */
export function recheckResetOf(usage: ConfiguredProviderUsage | null, now: number): number | null {
    const state = providerAccountState(usage, now);
    if (state.kind === "blocked") return state.resetsAt;
    if (state.kind === "resetPassed") return state.resetAt;
    if (usage === null) return null;
    let earliestFutureFullReset: number | null = null;
    for (const window of windowsOf(usage)) {
        if (window === null || window.usedPercent < 100 || window.resetsAt === null) continue;
        if (window.resetsAt > now) {
            earliestFutureFullReset = Math.min(
                earliestFutureFullReset ?? window.resetsAt,
                window.resetsAt,
            );
        }
    }
    return earliestFutureFullReset;
}

export function windowsOf(usage: ConfiguredProviderUsage): (ProviderUsageWindow | null)[] {
    return [
        usage.windows.fiveHour,
        usage.windows.weekly,
        usage.windows.monthly,
        usage.windows.fableWeekly ?? null,
        ...(usage.groups?.flatMap((group) => [
            group.windows.fiveHour,
            group.windows.weekly,
            group.windows.monthly,
        ]) ?? []),
    ];
}

function blockingResetOfGroup(group: ProviderUsageWindowGroup): number | null {
    let resetAt: number | null = null;
    for (const window of [group.windows.fiveHour, group.windows.weekly, group.windows.monthly]) {
        if (window === null || window.usedPercent < 100 || window.resetsAt === null) continue;
        resetAt = Math.max(resetAt ?? window.resetsAt, window.resetsAt);
    }
    return resetAt;
}
