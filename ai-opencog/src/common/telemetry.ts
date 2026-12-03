// *****************************************************************************
// Copyright (C) 2024 Eclipse Foundation and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * What the cognitive services actually did, recorded as they do it.
 *
 * The monitoring and analytics services used to report figures drawn from a
 * random number generator. They read this recorder instead: every reasoning
 * call, learning run, pattern, cache lookup and piece of user feedback is
 * reported here by the code that performed it, and a figure nobody has
 * reported is zero with a sample count of zero, never a plausible guess.
 */

const MAX_EVENTS = 5000;

export interface ReasoningStats {
    engineId: string;
    totalInferences: number;
    failedInferences: number;
    /** Share of inferences that completed without an error. */
    successRate: number;
    averageLatency: number;
    averageConfidence: number;
    /** Inferences a user rated; `accuracy` is the share of those rated helpful. */
    ratedInferences: number;
    accuracy: number;
}

export interface LearningStats {
    algorithmId: string;
    runs: number;
    sampleSize: number;
    /** Total time spent training, in milliseconds. */
    trainingTime: number;
    /** Mean measured accuracy over the runs that measured one. */
    accuracy: number;
    accuracyRuns: number;
    /** Mean share of the starting loss removed by training, over the runs that reported both losses. */
    convergenceRate: number;
    convergenceRuns: number;
    /** How far training accuracy exceeds validation accuracy, where both were measured. */
    overfittingRisk: number;
}

export interface UserStats {
    userId: string;
    feedbackCount: number;
    helpfulCount: number;
    acceptedCount: number;
    ratingSum: number;
    ratedCount: number;
}

interface ReasoningRecord {
    count: number;
    failures: number;
    latencySum: number;
    confidenceSum: number;
    confidenceCount: number;
    rated: number;
    helpful: number;
}

interface LearningRecord {
    runs: number;
    samples: number;
    trainingTime: number;
    accuracySum: number;
    accuracyRuns: number;
    convergenceSum: number;
    convergenceRuns: number;
    trainingAccuracy?: number;
    validationAccuracy?: number;
    history: Array<{ timestamp: number; convergence: number }>;
}

function push<T>(list: T[], item: T): void {
    list.push(item);
    if (list.length > MAX_EVENTS) {
        list.splice(0, list.length - MAX_EVENTS);
    }
}

export class CognitiveTelemetry {

    readonly startedAt = Date.now();
    private reasoning = new Map<string, ReasoningRecord>();
    private learning = new Map<string, LearningRecord>();
    private users = new Map<string, UserStats>();
    private patterns = new Set<string>();
    private gauges = new Map<string, number>();
    private cacheHits = 0;
    private cacheMisses = 0;
    private operationTotals = { count: 0, failed: 0, latency: 0 };
    /** Timestamps of recent events by category, for per-minute rates. */
    private events = new Map<string, number[]>();
    /** Recent operations of any kind: when, how long, and whether they failed. */
    private operations: Array<{ timestamp: number; latency: number; failed: boolean }> = [];

    reset(): void {
        this.reasoning.clear();
        this.learning.clear();
        this.users.clear();
        this.patterns.clear();
        this.gauges.clear();
        this.events.clear();
        this.operations = [];
        this.cacheHits = 0;
        this.cacheMisses = 0;
        this.operationTotals = { count: 0, failed: 0, latency: 0 };
    }

    // ----- recording ------------------------------------------------------------

    private mark(category: string, timestamp = Date.now()): void {
        let list = this.events.get(category);
        if (!list) {
            this.events.set(category, list = []);
        }
        push(list, timestamp);
    }

    recordOperation(latencyMs: number, failed = false): void {
        this.operationTotals.count++;
        this.operationTotals.failed += failed ? 1 : 0;
        this.operationTotals.latency += latencyMs;
        push(this.operations, { timestamp: Date.now(), latency: latencyMs, failed });
        this.mark('operation');
    }

    recordReasoning(engineId: string, outcome: { latencyMs: number; success: boolean; confidence?: number }): void {
        let r = this.reasoning.get(engineId);
        if (!r) {
            this.reasoning.set(engineId, r = { count: 0, failures: 0, latencySum: 0, confidenceSum: 0, confidenceCount: 0, rated: 0, helpful: 0 });
        }
        r.count++;
        r.latencySum += outcome.latencyMs;
        if (!outcome.success) {
            r.failures++;
        } else if (typeof outcome.confidence === 'number' && Number.isFinite(outcome.confidence)) {
            r.confidenceSum += outcome.confidence;
            r.confidenceCount++;
        }
        this.mark('reasoning');
        this.recordOperation(outcome.latencyMs, !outcome.success);
    }

    /** A user's verdict on an inference: the only ground truth there is for reasoning accuracy. */
    recordReasoningFeedback(engineId: string, helpful: boolean): void {
        let r = this.reasoning.get(engineId);
        if (!r) {
            this.reasoning.set(engineId, r = { count: 0, failures: 0, latencySum: 0, confidenceSum: 0, confidenceCount: 0, rated: 0, helpful: 0 });
        }
        r.rated++;
        if (helpful) {
            r.helpful++;
        }
    }

    recordLearning(algorithmId: string, run: {
        samples?: number;
        trainingTimeMs?: number;
        accuracy?: number;
        validationAccuracy?: number;
        initialLoss?: number;
        finalLoss?: number;
    } = {}): void {
        let l = this.learning.get(algorithmId);
        if (!l) {
            this.learning.set(algorithmId, l = { runs: 0, samples: 0, trainingTime: 0, accuracySum: 0, accuracyRuns: 0, convergenceSum: 0, convergenceRuns: 0, history: [] });
        }
        l.runs++;
        l.samples += run.samples ?? 0;
        l.trainingTime += run.trainingTimeMs ?? 0;
        if (typeof run.accuracy === 'number' && Number.isFinite(run.accuracy)) {
            l.accuracySum += run.accuracy;
            l.accuracyRuns++;
            l.trainingAccuracy = run.accuracy;
        }
        if (typeof run.validationAccuracy === 'number' && Number.isFinite(run.validationAccuracy)) {
            l.validationAccuracy = run.validationAccuracy;
        }
        if (typeof run.initialLoss === 'number' && typeof run.finalLoss === 'number' && run.initialLoss > 0) {
            const convergence = Math.min(1, Math.max(0, 1 - run.finalLoss / run.initialLoss));
            l.convergenceSum += convergence;
            l.convergenceRuns++;
            push(l.history, { timestamp: Date.now(), convergence });
        }
        this.mark('learning');
    }

    /** A model's accuracy on held-out data, set against its training accuracy to gauge overfitting. */
    recordValidation(algorithmId: string, validationAccuracy: number): void {
        const l = this.learning.get(algorithmId);
        if (l && Number.isFinite(validationAccuracy)) {
            l.validationAccuracy = validationAccuracy;
        }
    }

    recordPatterns(keys: string[]): void {
        for (const key of keys) {
            this.patterns.add(key);
        }
    }

    recordCache(hit: boolean): void {
        if (hit) { this.cacheHits++; } else { this.cacheMisses++; }
    }

    recordUserFeedback(userId: string, feedback: { helpful?: boolean; rating?: number; outcome?: string; actionTaken?: string }): void {
        let u = this.users.get(userId);
        if (!u) {
            this.users.set(userId, u = { userId, feedbackCount: 0, helpfulCount: 0, acceptedCount: 0, ratingSum: 0, ratedCount: 0 });
        }
        u.feedbackCount++;
        if (feedback.helpful) {
            u.helpfulCount++;
        }
        if (feedback.outcome === 'accepted' || feedback.actionTaken === 'applied' || feedback.actionTaken === 'accepted') {
            u.acceptedCount++;
        }
        if (typeof feedback.rating === 'number' && Number.isFinite(feedback.rating)) {
            u.ratingSum += feedback.rating;
            u.ratedCount++;
        }
    }

    setGauge(name: string, value: number): void {
        this.gauges.set(name, value);
    }

    // ----- reading ------------------------------------------------------------------

    gauge(name: string): number | undefined {
        return this.gauges.get(name);
    }

    /** Events of a category in the last `windowMs`, scaled to a rate per minute. */
    ratePerMinute(category: string, windowMs = 60_000, now = Date.now()): number {
        const list = this.events.get(category) || [];
        const since = now - windowMs;
        let count = 0;
        for (let i = list.length - 1; i >= 0 && list[i] >= since; i--) {
            count++;
        }
        return count * 60_000 / windowMs;
    }

    /** Latency and error rate of everything recorded in the last `windowMs`. */
    recentOperations(windowMs = 60_000, now = Date.now()): { count: number; averageLatency: number; errorRate: number } {
        const since = now - windowMs;
        let count = 0, latency = 0, failed = 0;
        for (let i = this.operations.length - 1; i >= 0 && this.operations[i].timestamp >= since; i--) {
            count++;
            latency += this.operations[i].latency;
            failed += this.operations[i].failed ? 1 : 0;
        }
        return { count, averageLatency: count ? latency / count : 0, errorRate: count ? failed / count : 0 };
    }

    reasoningEngines(): string[] {
        return Array.from(this.reasoning.keys()).sort();
    }

    reasoningStats(engineId: string): ReasoningStats {
        const r = this.reasoning.get(engineId);
        const count = r?.count ?? 0;
        return {
            engineId,
            totalInferences: count,
            failedInferences: r?.failures ?? 0,
            successRate: count ? (count - r!.failures) / count : 0,
            averageLatency: count ? r!.latencySum / count : 0,
            averageConfidence: r?.confidenceCount ? r.confidenceSum / r.confidenceCount : 0,
            ratedInferences: r?.rated ?? 0,
            accuracy: r?.rated ? r.helpful / r.rated : 0
        };
    }

    learningAlgorithms(): string[] {
        return Array.from(this.learning.keys()).sort();
    }

    learningStats(algorithmId: string): LearningStats {
        const l = this.learning.get(algorithmId);
        const overfit = l && l.trainingAccuracy !== undefined && l.validationAccuracy !== undefined
            ? Math.max(0, l.trainingAccuracy - l.validationAccuracy) : 0;
        return {
            algorithmId,
            runs: l?.runs ?? 0,
            sampleSize: l?.samples ?? 0,
            trainingTime: l?.trainingTime ?? 0,
            accuracy: l?.accuracyRuns ? l.accuracySum / l.accuracyRuns : 0,
            accuracyRuns: l?.accuracyRuns ?? 0,
            convergenceRate: l?.convergenceRuns ? l.convergenceSum / l.convergenceRuns : 0,
            convergenceRuns: l?.convergenceRuns ?? 0,
            overfittingRisk: overfit
        };
    }

    learningHistory(algorithmId: string, start = 0, end = Infinity): Array<{ timestamp: number; convergence: number }> {
        return (this.learning.get(algorithmId)?.history || []).filter(p => p.timestamp >= start && p.timestamp <= end);
    }

    userStats(userId: string): UserStats {
        return this.users.get(userId) || { userId, feedbackCount: 0, helpfulCount: 0, acceptedCount: 0, ratingSum: 0, ratedCount: 0 };
    }

    get activePatterns(): number {
        return this.patterns.size;
    }

    /** Every operation recorded since the start (or the last reset), not only the recent window. */
    get operationsTotal(): { count: number; failed: number; averageLatency: number } {
        const { count, failed, latency } = this.operationTotals;
        return { count, failed, averageLatency: count ? latency / count : 0 };
    }

    get cacheLookups(): number {
        return this.cacheHits + this.cacheMisses;
    }

    /** Share of cache lookups that were hits; 0 when there have been none. */
    get cacheHitRate(): number {
        return this.cacheLookups ? this.cacheHits / this.cacheLookups : 0;
    }
}

/** The recorder shared by everything in this process. */
export const telemetry = new CognitiveTelemetry();

// ----- the machine this is running on -------------------------------------------------

export interface SystemSnapshot {
    /** Percent of one core used by this process since the previous snapshot; undefined where it cannot be measured (a browser). */
    cpuPercent?: number;
    /** Memory this process holds, in megabytes. */
    memoryUsedMb?: number;
    /** Total memory of the machine (Node) or the heap limit (browser), in megabytes. */
    memoryTotalMb?: number;
    /** Milliseconds since this process (Node) or page (browser) started. */
    uptimeMs: number;
}

let probe: (() => SystemSnapshot) | undefined;

/**
 * Install the way to measure this process. The backend installs one that reads
 * the operating system (see node/system-probe); a browser has none and falls back
 * to what the page can see of itself.
 */
export function setSystemProbe(measure: (() => SystemSnapshot) | undefined): void {
    probe = measure;
}

/** Measure the process this code runs in. Fields that cannot be measured here are left out. */
export function systemSnapshot(): SystemSnapshot {
    if (probe) {
        return probe();
    }
    const perf: any = typeof performance !== 'undefined' ? performance : undefined;
    const memory = perf?.memory;
    return {
        memoryUsedMb: memory ? memory.usedJSHeapSize / (1024 * 1024) : undefined,
        memoryTotalMb: memory ? memory.jsHeapSizeLimit / (1024 * 1024) : undefined,
        uptimeMs: perf ? perf.now() : Date.now() - telemetry.startedAt
    };
}
