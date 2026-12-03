/**
 * Copyright (c) 2024 Cognitive Intelligence Ventures.
 * 
 * This program and the accompanying materials are made available under the
 * terms of the Eclipse Public License v. 2.0 which is available at
 * http://www.eclipse.org/legal/epl-2.0.
 * 
 * SPDX-License-Identifier: EPL-2.0
 */

import { injectable } from '@theia/core/shared/inversify';
import { systemSnapshot, telemetry } from './telemetry';

export interface ResourceMetrics {
    memoryUsage: {
        atomSpace: number;
        learningModels: number;
        cache: number;
        total: number;
    };
    performance: {
        queryLatency: number;
        reasoningLatency: number;
        learningLatency: number;
        throughput: number;
    };
    utilization: {
        cpuUsage: number;
        memoryUtilization: number;
        diskUsage: number;
        networkBandwidth: number;
    };
}

export interface OptimizationStrategy {
    name: string;
    type: 'memory' | 'performance' | 'network' | 'processing';
    enabled: boolean;
    parameters: Record<string, any>;
    priority: number;
}

export interface ResourceThresholds {
    memoryWarning: number;
    memoryCritical: number;
    latencyWarning: number;
    latencyCritical: number;
    cpuWarning: number;
    cpuCritical: number;
}

export type StoreKind = 'atomSpace' | 'cache' | 'learningModels';

export interface ReclaimResult {
    itemsRemoved: number;
    bytesFreed: number;
}

/**
 * Something that holds memory and can give some back. The resource manager
 * frees memory only through these: with none registered it frees nothing.
 */
export interface ReclaimableStore {
    /** The bytes the store holds now. */
    estimateBytes(): number | Promise<number>;
    /**
     * Free at least `targetBytes` if the store can. A target of 0 asks only for
     * what is already dead weight (expired entries and the like).
     */
    reclaim(targetBytes: number): ReclaimResult | Promise<ReclaimResult>;
}

let injectedCoreCount: number | undefined;

/** Tell the manager how many cores the machine has, where the platform does not say (Node: os.cpus().length). */
export function setAvailableCoreCount(count: number | undefined): void {
    injectedCoreCount = count !== undefined && count >= 1 ? Math.floor(count) : undefined;
}

/**
 * Resource management for the cognitive system.
 *
 * Every figure it reports is measured: latencies and throughput from the shared
 * telemetry recorder, CPU and memory utilisation from the system probe, and the
 * memory held by the AtomSpace, the cache and the learning models from the
 * stores registered with it. What has no source is 0, never a guess. A caller
 * that measures something itself can supply it through `updateMetrics`.
 */
@injectable()
export class ResourceManager {
    private readonly stores = new Map<StoreKind, ReclaimableStore>();
    private readonly storeBytes = new Map<StoreKind, number>();
    /** Figures a caller supplied through updateMetrics; they stand in for sources this manager lacks. */
    private supplied: Partial<ResourceMetrics> = {};
    private optimizationStrategies: Map<string, OptimizationStrategy> = new Map();
    private thresholds: ResourceThresholds;
    private monitoringEnabled = true;
    private monitoringInterval?: NodeJS.Timeout;
    private lastCleanup = Date.now();
    private readonly cleanupInterval = 300000; // 5 minutes
    private optimizing = false;

    constructor() {
        this.thresholds = {
            memoryWarning: 400 * 1024 * 1024, // 400MB (80% of 500MB target)
            memoryCritical: 500 * 1024 * 1024, // 500MB (target threshold)
            latencyWarning: 80, // 80ms (80% of 100ms target)
            latencyCritical: 100, // 100ms (target threshold)
            cpuWarning: 8, // 8% (80% of 10% target)
            cpuCritical: 10 // 10% (target threshold)
        };

        this.initializeOptimizationStrategies();
        this.startMonitoring();
    }

    /** Register the store whose memory is reported, and reclaimed, under `kind`. */
    registerStore(kind: StoreKind, store: ReclaimableStore): void {
        this.stores.set(kind, store);
        this.storeBytes.delete(kind);
    }

    unregisterStore(kind: StoreKind): void {
        this.stores.delete(kind);
        this.storeBytes.delete(kind);
    }

    /** Read every registered store's size. */
    async refresh(): Promise<ResourceMetrics> {
        for (const [kind, store] of this.stores) {
            try {
                this.storeBytes.set(kind, this.bytes(await store.estimateBytes()));
            } catch {
                // A store that cannot be read keeps its last known size.
            }
        }
        return this.getMetrics();
    }

    private bytes(value: unknown): number {
        return typeof value === 'number' && isFinite(value) && value > 0 ? value : 0;
    }

    /**
     * Free memory held by the AtomSpace store: a fifth of what it holds, 50MB at
     * most. With no AtomSpace store registered nothing is freed, and `reason` says so.
     */
    async optimizeAtomSpaceMemory(): Promise<{
        beforeSize: number;
        afterSize: number;
        atomsRemoved: number;
        memoryFreed: number;
        reason?: string;
    }> {
        const store = this.stores.get('atomSpace');
        if (!store) {
            const size = this.getMetrics().memoryUsage.atomSpace;
            return { beforeSize: size, afterSize: size, atomsRemoved: 0, memoryFreed: 0, reason: 'No AtomSpace store is registered; nothing was removed' };
        }
        const beforeSize = this.bytes(await store.estimateBytes());
        const target = Math.min(beforeSize * 0.2, 50 * 1024 * 1024);
        const result = target > 0 ? await store.reclaim(target) : { itemsRemoved: 0, bytesFreed: 0 };
        const afterSize = this.bytes(await store.estimateBytes());
        this.storeBytes.set('atomSpace', afterSize);
        return {
            beforeSize,
            afterSize,
            atomsRemoved: result?.itemsRemoved || 0,
            // What the store measures before and after; its own count is used only if it cannot be measured.
            memoryFreed: beforeSize > afterSize ? beforeSize - afterSize : this.bytes(result?.bytesFreed)
        };
    }

    /**
     * Assign tasks to cores: highest priority first, each to the core that will be
     * free soonest. A task's estimated completion includes the tasks queued ahead of it on its core.
     */
    async distributeProcessing(tasks: Array<{
        id: string;
        type: 'reasoning' | 'learning' | 'pattern_matching';
        priority: number;
        estimatedTime: number;
    }>): Promise<Array<{
        taskId: string;
        assignedCore: number;
        estimatedCompletion: number;
    }>> {
        const sortedTasks = tasks.slice().sort((a, b) => {
            if (a.priority !== b.priority) {
                return b.priority - a.priority;
            }
            return a.estimatedTime - b.estimatedTime;
        });

        const now = Date.now();
        const busyUntil = this.getAvailableCores().map(() => now);
        const assignments = [];
        for (const task of sortedTasks) {
            let core = 0;
            for (let i = 1; i < busyUntil.length; i++) {
                if (busyUntil[i] < busyUntil[core]) {
                    core = i;
                }
            }
            busyUntil[core] += Math.max(0, task.estimatedTime);
            assignments.push({ taskId: task.id, assignedCore: core, estimatedCompletion: busyUntil[core] });
        }
        return assignments;
    }

    /**
     * Choose the network strategies for the bandwidth in use. Bandwidth is not
     * measured here: it is what a caller supplied through updateMetrics, else 0.
     * No saving is estimated, since none is measured.
     */
    async optimizeNetworkCommunication(): Promise<{
        compressionEnabled: boolean;
        batchingEnabled: boolean;
        connectionPoolSize: number;
        estimatedBandwidthSaving: number;
    }> {
        const currentBandwidth = this.getMetrics().utilization.networkBandwidth;
        const compressionEnabled = currentBandwidth > 1024 * 1024; // > 1MB/s
        const batching = this.optimizationStrategies.get('network_batching');
        const batchingEnabled = batching ? batching.enabled : false;
        const connectionPoolSize = Math.min(Math.max(Math.ceil(currentBandwidth / (1024 * 1024)), 2), 10);
        return {
            compressionEnabled,
            batchingEnabled,
            connectionPoolSize,
            estimatedBandwidthSaving: 0
        };
    }

    /**
     * Current resource metrics, measured now. Store sizes that are read
     * asynchronously are as of the last refresh.
     */
    getMetrics(): ResourceMetrics {
        for (const [kind, store] of this.stores) {
            try {
                const size = store.estimateBytes();
                if (typeof size === 'number') {
                    this.storeBytes.set(kind, this.bytes(size));
                } else {
                    Promise.resolve(size).then(value => this.storeBytes.set(kind, this.bytes(value)), () => undefined);
                }
            } catch {
                // keep the last known size
            }
        }
        const memory = { ...this.initializeMetrics().memoryUsage, ...(this.supplied.memoryUsage || {}) };
        for (const kind of ['atomSpace', 'cache', 'learningModels'] as StoreKind[]) {
            if (this.stores.has(kind)) {
                memory[kind] = this.storeBytes.get(kind) ?? 0;
            }
        }
        if (this.stores.size > 0 || !this.supplied.memoryUsage) {
            memory.total = memory.atomSpace + memory.cache + memory.learningModels;
        }

        const operations = telemetry.recentOperations();
        let inferences = 0, reasoningTime = 0;
        for (const id of telemetry.reasoningEngines()) {
            const stats = telemetry.reasoningStats(id);
            inferences += stats.totalInferences;
            reasoningTime += stats.averageLatency * stats.totalInferences;
        }
        let runs = 0, trainingTime = 0;
        for (const id of telemetry.learningAlgorithms()) {
            const stats = telemetry.learningStats(id);
            runs += stats.runs;
            trainingTime += stats.trainingTime;
        }
        const system = systemSnapshot();

        return {
            memoryUsage: memory,
            performance: {
                queryLatency: operations.averageLatency,
                reasoningLatency: inferences ? reasoningTime / inferences : 0,
                learningLatency: runs ? trainingTime / runs : 0,
                throughput: operations.count / 60,
                ...(this.supplied.performance || {})
            },
            utilization: {
                cpuUsage: system.cpuPercent ?? 0,
                memoryUtilization: system.memoryUsedMb !== undefined && system.memoryTotalMb
                    ? system.memoryUsedMb / system.memoryTotalMb * 100 : 0,
                // Neither is measured by anything this manager can read.
                diskUsage: 0,
                networkBandwidth: 0,
                ...(this.supplied.utilization || {})
            }
        };
    }

    /**
     * Supply figures the caller measured itself. They stand in for what this
     * manager has no source for, and override its own readings of the same group
     * until `clearSuppliedMetrics`. Memory of a kind with a registered store is always read from the store.
     */
    updateMetrics(newMetrics: Partial<ResourceMetrics>): void {
        this.supplied = { ...this.supplied, ...newMetrics };
        this.checkThresholds();
    }

    clearSuppliedMetrics(): void {
        this.supplied = {};
    }

    /**
     * Set resource thresholds
     */
    setThresholds(thresholds: Partial<ResourceThresholds>): void {
        this.thresholds = { ...this.thresholds, ...thresholds };
    }

    /**
     * Enable or disable an optimization strategy
     */
    setOptimizationStrategy(name: string, enabled: boolean, parameters?: Record<string, any>): void {
        const strategy = this.optimizationStrategies.get(name);
        if (strategy) {
            strategy.enabled = enabled;
            if (parameters) {
                strategy.parameters = { ...strategy.parameters, ...parameters };
            }
        }
    }

    /**
     * Get all optimization strategies
     */
    getOptimizationStrategies(): OptimizationStrategy[] {
        return Array.from(this.optimizationStrategies.values());
    }

    /**
     * Act on the current metrics. Only what was actually done is listed, and the
     * improvement is the difference between the metrics measured before and after.
     */
    async performAutoOptimization(): Promise<{
        actionsPerformed: string[];
        metricsImprovement: Partial<ResourceMetrics>;
    }> {
        const actionsPerformed: string[] = [];
        if (this.optimizing) {
            return { actionsPerformed, metricsImprovement: {} };
        }
        this.optimizing = true;
        try {
            const beforeMetrics = await this.refresh();

            if (beforeMetrics.memoryUsage.total > this.thresholds.memoryWarning) {
                const memoryOpt = await this.optimizeAtomSpaceMemory();
                if (memoryOpt.memoryFreed > 0 || memoryOpt.atomsRemoved > 0) {
                    actionsPerformed.push(`Removed ${memoryOpt.atomsRemoved} atoms, freeing ${Math.round(memoryOpt.memoryFreed / 1024)}KB`);
                }
                for (const kind of ['cache', 'learningModels'] as StoreKind[]) {
                    const freed = await this.reclaimFrom(kind, 0.2);
                    if (freed.itemsRemoved > 0) {
                        actionsPerformed.push(`Reclaimed ${freed.itemsRemoved} entries from ${kind}, freeing ${Math.round(freed.bytesFreed / 1024)}KB`);
                    }
                }
            }

            if (beforeMetrics.performance.queryLatency > this.thresholds.latencyWarning && await this.optimizeQueryPerformance()) {
                actionsPerformed.push('Enabled query caching');
            }

            if (Date.now() - this.lastCleanup > this.cleanupInterval) {
                const cleaned = await this.performCleanup();
                this.lastCleanup = Date.now();
                if (cleaned.itemsRemoved > 0) {
                    actionsPerformed.push(`Cleanup removed ${cleaned.itemsRemoved} expired entries`);
                }
            }

            const afterMetrics = await this.refresh();
            return { actionsPerformed, metricsImprovement: this.calculateMetricsImprovement(beforeMetrics, afterMetrics) };
        } finally {
            this.optimizing = false;
        }
    }

    /**
     * Start monitoring resources
     */
    startMonitoring(): void {
        if (this.monitoringEnabled && !this.monitoringInterval) {
            this.monitoringInterval = setInterval(() => {
                this.updateResourceMetrics();
            }, 5000); // Update every 5 seconds
            // Monitoring must not keep a process alive on its own.
            (this.monitoringInterval as any)?.unref?.();
        }
    }

    /**
     * Stop monitoring resources
     */
    stopMonitoring(): void {
        if (this.monitoringInterval) {
            clearInterval(this.monitoringInterval);
            this.monitoringInterval = undefined;
        }
    }

    /**
     * Dispose resources
     */
    dispose(): void {
        this.stopMonitoring();
        this.optimizationStrategies.clear();
        this.stores.clear();
        this.storeBytes.clear();
    }

    private initializeMetrics(): ResourceMetrics {
        return {
            memoryUsage: {
                atomSpace: 0,
                learningModels: 0,
                cache: 0,
                total: 0
            },
            performance: {
                queryLatency: 0,
                reasoningLatency: 0,
                learningLatency: 0,
                throughput: 0
            },
            utilization: {
                cpuUsage: 0,
                memoryUtilization: 0,
                diskUsage: 0,
                networkBandwidth: 0
            }
        };
    }

    private initializeOptimizationStrategies(): void {
        this.optimizationStrategies.set('memory_compression', {
            name: 'Memory Compression',
            type: 'memory',
            enabled: true,
            parameters: { compressionRatio: 0.7 },
            priority: 1
        });

        this.optimizationStrategies.set('query_caching', {
            name: 'Query Caching',
            type: 'performance',
            enabled: true,
            parameters: { cacheSize: 1000, ttl: 300000 },
            priority: 2
        });

        this.optimizationStrategies.set('lazy_loading', {
            name: 'Lazy Loading',
            type: 'performance',
            enabled: true,
            parameters: { threshold: 100 },
            priority: 3
        });

        this.optimizationStrategies.set('network_batching', {
            name: 'Network Batching',
            type: 'network',
            enabled: true,
            parameters: { batchSize: 10, maxDelay: 100 },
            priority: 4
        });
    }

    /** The machine's cores: what the platform reports, else what was injected, else one. */
    private getAvailableCores(): number[] {
        const reported = typeof navigator !== 'undefined' ? (navigator as any).hardwareConcurrency : undefined;
        const numCores = injectedCoreCount ?? (typeof reported === 'number' && reported >= 1 ? reported : 1);
        return Array.from({ length: numCores }, (_, i) => i);
    }

    /**
     * Turn query caching on if it is off. That is all that can be done from here;
     * latency is re-measured afterwards, not assumed to have improved. Returns whether anything changed.
     */
    private async optimizeQueryPerformance(): Promise<boolean> {
        const cachingStrategy = this.optimizationStrategies.get('query_caching');
        if (cachingStrategy && !cachingStrategy.enabled) {
            cachingStrategy.enabled = true;
            return true;
        }
        return false;
    }

    private async reclaimFrom(kind: StoreKind, share: number): Promise<ReclaimResult> {
        const store = this.stores.get(kind);
        if (!store) {
            return { itemsRemoved: 0, bytesFreed: 0 };
        }
        try {
            const before = this.bytes(await store.estimateBytes());
            const result = await store.reclaim(before * share);
            const after = this.bytes(await store.estimateBytes());
            this.storeBytes.set(kind, after);
            return { itemsRemoved: result?.itemsRemoved || 0, bytesFreed: before > after ? before - after : this.bytes(result?.bytesFreed) };
        } catch {
            return { itemsRemoved: 0, bytesFreed: 0 };
        }
    }

    /** Ask every store to drop what is already dead (a reclaim target of 0). */
    private async performCleanup(): Promise<ReclaimResult> {
        const total = { itemsRemoved: 0, bytesFreed: 0 };
        for (const kind of this.stores.keys()) {
            const freed = await this.reclaimFrom(kind, 0);
            total.itemsRemoved += freed.itemsRemoved;
            total.bytesFreed += freed.bytesFreed;
        }
        return total;
    }

    private updateResourceMetrics(): void {
        this.refresh().then(() => this.checkThresholds(), () => undefined);
    }

    private checkThresholds(): void {
        const metrics = this.getMetrics();
        if (metrics.memoryUsage.total > this.thresholds.memoryCritical) {
            this.performAutoOptimization().catch(() => undefined);
        }
        if (metrics.performance.queryLatency > this.thresholds.latencyCritical) {
            this.optimizeQueryPerformance().catch(() => undefined);
        }
    }

    private calculateMetricsImprovement(before: ResourceMetrics, after: ResourceMetrics): Partial<ResourceMetrics> {
        return {
            memoryUsage: {
                atomSpace: after.memoryUsage.atomSpace - before.memoryUsage.atomSpace,
                learningModels: after.memoryUsage.learningModels - before.memoryUsage.learningModels,
                cache: after.memoryUsage.cache - before.memoryUsage.cache,
                total: after.memoryUsage.total - before.memoryUsage.total
            },
            performance: {
                queryLatency: after.performance.queryLatency - before.performance.queryLatency,
                reasoningLatency: after.performance.reasoningLatency - before.performance.reasoningLatency,
                learningLatency: after.performance.learningLatency - before.performance.learningLatency,
                throughput: after.performance.throughput - before.performance.throughput
            }
        };
    }
}
