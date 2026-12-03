/**
 * Copyright (c) 2024 Cognitive Intelligence Ventures.
 * 
 * This program and the accompanying materials are made available under the
 * terms of the Eclipse Public License v. 2.0 which is available at
 * http://www.eclipse.org/legal/epl-2.0.
 * 
 * SPDX-License-Identifier: EPL-2.0
 */

import { expect } from 'chai';
import { ReclaimableStore, ResourceManager, setAvailableCoreCount } from '../common/resource-manager';
import { setSystemProbe, telemetry } from '../common/telemetry';

/** A real in-memory store: items of known size, the oldest reclaimed first. */
class ItemStore implements ReclaimableStore {
    items: number[];
    constructor(items: number[]) { this.items = items; }
    estimateBytes(): number {
        return this.items.reduce((sum, size) => sum + size, 0);
    }
    reclaim(targetBytes: number): { itemsRemoved: number; bytesFreed: number } {
        let itemsRemoved = 0, bytesFreed = 0;
        while (bytesFreed < targetBytes && this.items.length > 0) {
            bytesFreed += this.items.shift()!;
            itemsRemoved++;
        }
        return { itemsRemoved, bytesFreed };
    }
}
const MB = 1024 * 1024;

describe('ResourceManager', () => {
    let resourceManager: ResourceManager;

    beforeEach(() => {
        telemetry.reset();
        // A fixed reading of the machine, so the figures asserted below are known.
        setSystemProbe(() => ({ cpuPercent: 3, memoryUsedMb: 250, memoryTotalMb: 1000, uptimeMs: 1000 }));
        resourceManager = new ResourceManager();
    });

    afterEach(() => {
        resourceManager.dispose();
        setSystemProbe(undefined);
        setAvailableCoreCount(undefined);
        telemetry.reset();
    });

    it('should initialize with default metrics and thresholds', () => {
        const metrics = resourceManager.getMetrics();
        
        expect(metrics).to.have.property('memoryUsage');
        expect(metrics).to.have.property('performance');
        expect(metrics).to.have.property('utilization');
        
        // No store registered and nothing recorded: there is nothing to report.
        expect(metrics.memoryUsage.total).to.equal(0);
        expect(metrics.performance.queryLatency).to.equal(0);
        // CPU and memory utilisation are what the system probe measured.
        expect(metrics.utilization.cpuUsage).to.equal(3);
        expect(metrics.utilization.memoryUtilization).to.equal(25);
        // Nothing measures these, so they are not made up.
        expect(metrics.utilization.diskUsage).to.equal(0);
        expect(metrics.utilization.networkBandwidth).to.equal(0);
    });

    it('should report latency and throughput from recorded operations', () => {
        telemetry.recordOperation(40);
        telemetry.recordOperation(80);
        telemetry.recordReasoning('pln', { latencyMs: 30, success: true });
        telemetry.recordReasoning('pln', { latencyMs: 50, success: true });

        // A reasoning call is an operation too: four operations, 200ms between them.
        const metrics = resourceManager.getMetrics();
        expect(metrics.performance.queryLatency).to.equal(50);
        expect(metrics.performance.throughput).to.be.closeTo(4 / 60, 1e-9);
        expect(metrics.performance.reasoningLatency).to.equal(40);
    });

    it('should read memory usage from registered stores', async () => {
        resourceManager.registerStore('atomSpace', new ItemStore([10 * MB, 20 * MB]));
        resourceManager.registerStore('cache', new ItemStore([5 * MB]));

        const metrics = await resourceManager.refresh();
        expect(metrics.memoryUsage.atomSpace).to.equal(30 * MB);
        expect(metrics.memoryUsage.cache).to.equal(5 * MB);
        expect(metrics.memoryUsage.learningModels).to.equal(0);
        expect(metrics.memoryUsage.total).to.equal(35 * MB);
    });

    it('should free nothing when no AtomSpace store is registered', async () => {
        resourceManager.updateMetrics({
            memoryUsage: { atomSpace: 100 * MB, learningModels: 0, cache: 0, total: 100 * MB }
        });

        const optimization = await resourceManager.optimizeAtomSpaceMemory();
        expect(optimization.atomsRemoved).to.equal(0);
        expect(optimization.memoryFreed).to.equal(0);
        expect(optimization.afterSize).to.equal(optimization.beforeSize);
        expect(optimization.reason).to.be.a('string');
    });

    it('should optimize AtomSpace memory', async () => {
        // 100 atoms of 1MB each: a fifth of the store is the target.
        const store = new ItemStore(Array.from({ length: 100 }, () => MB));
        resourceManager.registerStore('atomSpace', store);

        const optimization = await resourceManager.optimizeAtomSpaceMemory();
        
        expect(optimization.beforeSize).to.equal(100 * MB);
        expect(optimization.atomsRemoved).to.equal(20);
        expect(optimization.memoryFreed).to.equal(20 * MB);
        expect(optimization.afterSize).to.equal(80 * MB);
        // The atoms are really gone from the store.
        expect(store.items).to.have.length(80);
    });

    it('should distribute processing tasks', async () => {
        const tasks = [
            { id: 'task1', type: 'reasoning' as const, priority: 1, estimatedTime: 1000 },
            { id: 'task2', type: 'learning' as const, priority: 3, estimatedTime: 500 },
            { id: 'task3', type: 'pattern_matching' as const, priority: 2, estimatedTime: 2000 }
        ];

        const assignments = await resourceManager.distributeProcessing(tasks);
        
        expect(assignments).to.have.length(3);
        
        // Should assign high priority task first
        const highPriorityAssignment = assignments.find(a => a.taskId === 'task2');
        expect(highPriorityAssignment).to.exist;
        expect(highPriorityAssignment!.assignedCore).to.be.a('number');
        expect(highPriorityAssignment!.estimatedCompletion).to.be.a('number');
    });

    it('should queue tasks behind one another on the cores there are', async () => {
        setAvailableCoreCount(2);
        const before = Date.now();
        const assignments = await resourceManager.distributeProcessing([
            { id: 'a', type: 'reasoning', priority: 3, estimatedTime: 1000 },
            { id: 'b', type: 'reasoning', priority: 2, estimatedTime: 1000 },
            { id: 'c', type: 'learning', priority: 1, estimatedTime: 500 }
        ]);
        const byId = new Map(assignments.map(a => [a.taskId, a]));

        // Two cores: a and b run side by side, c waits for one of them.
        expect(byId.get('a')!.assignedCore).to.not.equal(byId.get('b')!.assignedCore);
        expect(new Set(assignments.map(a => a.assignedCore)).size).to.equal(2);
        expect(byId.get('c')!.estimatedCompletion - before).to.be.at.least(1500);
    });

    it('should optimize network communication', async () => {
        // Set high network bandwidth to trigger optimization
        resourceManager.updateMetrics({
            utilization: {
                cpuUsage: 0,
                memoryUtilization: 0,
                diskUsage: 0,
                networkBandwidth: 2 * 1024 * 1024 // 2MB/s
            }
        });

        const optimization = await resourceManager.optimizeNetworkCommunication();
        
        expect(optimization.compressionEnabled).to.be.true;
        expect(optimization.batchingEnabled).to.be.true;
        expect(optimization.connectionPoolSize).to.be.greaterThan(1);
        // No saving is measured, so none is claimed.
        expect(optimization.estimatedBandwidthSaving).to.equal(0);
    });

    it('should update resource thresholds', () => {
        const newThresholds = {
            memoryWarning: 150 * 1024 * 1024,
            memoryCritical: 300 * 1024 * 1024
        };

        resourceManager.setThresholds(newThresholds);
        
        // Verify thresholds are updated by triggering a check
        resourceManager.updateMetrics({
            memoryUsage: {
                atomSpace: 200 * 1024 * 1024,
                learningModels: 0,
                cache: 0,
                total: 200 * 1024 * 1024
            }
        });

        // Should not trigger critical threshold with new settings
        const metrics = resourceManager.getMetrics();
        expect(metrics.memoryUsage.total).to.equal(200 * 1024 * 1024);
    });

    it('should manage optimization strategies', () => {
        const strategies = resourceManager.getOptimizationStrategies();
        
        expect(strategies).to.be.an('array');
        expect(strategies.length).to.be.greaterThan(0);
        
        // Should have default strategies
        const memoryCompression = strategies.find(s => s.name === 'Memory Compression');
        expect(memoryCompression).to.exist;
        expect(memoryCompression!.enabled).to.be.true;
        
        // Test disabling a strategy
        resourceManager.setOptimizationStrategy('memory_compression', false);
        
        const updatedStrategies = resourceManager.getOptimizationStrategies();
        const disabledStrategy = updatedStrategies.find(s => s.name === 'Memory Compression');
        expect(disabledStrategy!.enabled).to.be.false;
    });

    it('should perform automatic optimization', async () => {
        // 450 atoms of 1MB: above the 400MB warning threshold.
        const store = new ItemStore(Array.from({ length: 450 }, () => MB));
        resourceManager.registerStore('atomSpace', store);
        // Query caching is off, and the measured latency is above the 80ms warning threshold.
        resourceManager.setOptimizationStrategy('query_caching', false);
        telemetry.recordOperation(90);

        const result = await resourceManager.performAutoOptimization();
        
        expect(result.actionsPerformed).to.have.length(2);
        // 20% of 450MB is over the 50MB cap, so 50 atoms go.
        expect(store.items).to.have.length(400);
        expect(result.metricsImprovement.memoryUsage!.total).to.equal(-50 * MB);
        expect(resourceManager.getOptimizationStrategies().find(s => s.name === 'Query Caching')!.enabled).to.be.true;
        // Latency is re-measured, not assumed to have improved.
        expect(result.metricsImprovement.performance!.queryLatency).to.equal(0);
    });

    it('should report no action when there is nothing it can do', async () => {
        resourceManager.updateMetrics({
            memoryUsage: { atomSpace: 430 * MB, learningModels: 0, cache: 0, total: 430 * MB }
        });

        const result = await resourceManager.performAutoOptimization();
        expect(result.actionsPerformed).to.deep.equal([]);
    });

    it('should start and stop monitoring', () => {
        // Monitoring should start automatically in constructor
        resourceManager.stopMonitoring();
        
        // Restart monitoring
        resourceManager.startMonitoring();
        
        // No specific assertions as monitoring is internal
        // Just verify no errors occur
        expect(true).to.be.true;
    });

    it('should handle strategy parameter updates', () => {
        const newParameters = {
            compressionRatio: 0.5,
            cacheSize: 2000
        };

        resourceManager.setOptimizationStrategy('memory_compression', true, newParameters);
        
        const strategies = resourceManager.getOptimizationStrategies();
        const strategy = strategies.find(s => s.name === 'Memory Compression');
        
        expect(strategy!.parameters.compressionRatio).to.equal(0.5);
    });

    it('should handle metrics updates correctly', () => {
        const initialMetrics = resourceManager.getMetrics();
        
        const newMetrics = {
            memoryUsage: {
                atomSpace: 50 * 1024 * 1024,
                learningModels: 25 * 1024 * 1024,
                cache: 10 * 1024 * 1024,
                total: 85 * 1024 * 1024
            }
        };

        resourceManager.updateMetrics(newMetrics);
        
        const updatedMetrics = resourceManager.getMetrics();
        expect(updatedMetrics.memoryUsage.total).to.equal(85 * 1024 * 1024);
        expect(updatedMetrics.memoryUsage.atomSpace).to.equal(50 * 1024 * 1024);
        
        // Other metrics should remain unchanged
        expect(updatedMetrics.performance.queryLatency).to.equal(initialMetrics.performance.queryLatency);
    });
});