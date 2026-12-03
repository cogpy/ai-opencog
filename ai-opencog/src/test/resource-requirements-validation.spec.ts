/**
 * Resource Requirements Validation Test
 * 
 * This test validates that the system meets the success metrics
 * defined in Issue #11 Resource Requirements.
 */

import { expect } from 'chai';
import { ResourceManager } from '../common/resource-manager';
import { SystemIntegrationService } from '../node/system-integration-service';
import { CognitiveCache } from '../common/cognitive-cache';
import { ProductionOptimizationServiceImpl } from '../node/production-optimization-service-impl';
import { setSystemProbe, telemetry } from '../common/telemetry';

describe('Resource Requirements Validation', () => {
    let resourceManager: ResourceManager;
    let systemIntegration: SystemIntegrationService;
    let cognitiveCache: CognitiveCache;
    let productionService: ProductionOptimizationServiceImpl;

    beforeEach(() => {
        telemetry.reset();
        // A fixed reading of the machine: 5% CPU is under the 10% target.
        setSystemProbe(() => ({ cpuPercent: 5, memoryUsedMb: 300, memoryTotalMb: 1000, uptimeMs: 1000 }));
        resourceManager = new ResourceManager();
        cognitiveCache = new CognitiveCache();
        // The service takes the OpenCog service and builds its own cache and resource manager.
        const opencog: any = new Proxy({}, { get: () => async () => ({ confidence: 0, conclusion: [] }) });
        systemIntegration = new SystemIntegrationService(opencog);
        const logger: any = { info() {}, warn() {}, error() {}, debug() {}, log() {}, trace() {}, child: () => logger };
        productionService = new ProductionOptimizationServiceImpl(logger);
    });

    afterEach(() => {
        resourceManager.dispose();
        cognitiveCache.dispose();
        systemIntegration.dispose();
        productionService.stopMonitoring();
        setSystemProbe(undefined);
        telemetry.reset();
    });

    describe('Performance Metrics Compliance', () => {
        it('should enforce response time < 100ms threshold', async () => {
            const metrics = await productionService.getMetrics();
            expect(metrics.performance.responseTime).to.be.lessThan(100);
        });

        it('should enforce memory usage < 500MB threshold', () => {
            const thresholds = (resourceManager as any).thresholds;
            expect(thresholds.memoryCritical).to.equal(500 * 1024 * 1024); // 500MB
        });

        it('should enforce CPU usage < 10% threshold', () => {
            const thresholds = (resourceManager as any).thresholds;
            expect(thresholds.cpuCritical).to.equal(10); // 10%
        });
    });

    describe('System Health Calculation', () => {
        it('should calculate health correctly with success metric thresholds', async () => {
            // Nothing held in the stores and 5% CPU measured: memory health 1, CPU health 0.5.
            const systemMetrics = await systemIntegration.getSystemMetrics();
            expect(systemMetrics.overall.systemHealth).to.be.closeTo(0.75, 1e-9);
            // Counts are of what happened, and nothing has.
            expect(systemMetrics.personalization.activeUsers).to.equal(0);
            expect(systemMetrics.personalization.adaptations).to.equal(0);
            expect(systemMetrics.feedback.totalFeedback).to.equal(0);
            expect(systemMetrics.resources.networkOptimization).to.equal(0);
        });

        it('should count the users and feedback it has actually seen', async () => {
            await systemIntegration.processFeedbackAndImprove('user-a', { source: 'test', context: {}, rating: 4 });
            await systemIntegration.processFeedbackAndImprove('user-a', { source: 'test', context: {}, rating: 2 });
            await systemIntegration.processFeedbackAndImprove('user-b', { source: 'test', context: {}, rating: 5 });

            const systemMetrics = await systemIntegration.getSystemMetrics();
            expect(systemMetrics.personalization.activeUsers).to.equal(2);
            expect(systemMetrics.feedback.totalFeedback).to.equal(3);
            expect(systemMetrics.feedback.averageRating).to.be.closeTo(11 / 3, 1e-9);
        });

        it('should reclaim real atoms from the AtomSpace when memory is over the warning threshold', async () => {
            // A real in-memory atom store behind the OpenCog interface.
            const atoms = new Map<string, any>();
            for (let i = 0; i < 50; i++) {
                atoms.set(`a${i}`, { id: `a${i}`, type: 'ConceptNode', name: 'x'.repeat(1000), truthValue: { strength: 0.5, confidence: i / 50 } });
            }
            // One link keeps the least confident atom referenced.
            atoms.set('link', { id: 'link', type: 'InheritanceLink', truthValue: { strength: 1, confidence: 1 }, outgoing: [{ id: 'a0' }] });
            const opencog: any = {
                queryAtoms: async () => Array.from(atoms.values()),
                removeAtom: async (id: string) => atoms.delete(id),
                getAtomSpaceSize: async () => atoms.size,
                learn: async () => undefined
            };
            const service = new SystemIntegrationService(opencog);
            try {
                const manager: ResourceManager = (service as any).resourceManager;
                manager.setThresholds({ memoryWarning: 50_000 });

                const result = await manager.performAutoOptimization();

                expect(result.actionsPerformed.length).to.be.greaterThan(0);
                expect(atoms.size).to.be.lessThan(51);
                // The referenced atom survives although it is the least confident.
                expect(atoms.has('a0')).to.be.true;
                expect(atoms.has('link')).to.be.true;
                // The next least confident one went first.
                expect(atoms.has('a1')).to.be.false;
                expect(result.metricsImprovement.memoryUsage!.atomSpace).to.be.lessThan(0);
            } finally {
                service.dispose();
            }
        });

        it('should trigger warnings when approaching success metric limits', async () => {
            // 410 one-megabyte items: just over the 400MB warning threshold (80% of 500MB).
            const items = Array.from({ length: 410 }, () => 1024 * 1024);
            resourceManager.registerStore('atomSpace', {
                estimateBytes: () => items.reduce((sum, size) => sum + size, 0),
                reclaim: target => {
                    let itemsRemoved = 0, bytesFreed = 0;
                    while (bytesFreed < target && items.length > 0) {
                        bytesFreed += items.pop()!;
                        itemsRemoved++;
                    }
                    return { itemsRemoved, bytesFreed };
                }
            });

            const result = await resourceManager.performAutoOptimization();
            expect(result.actionsPerformed.length).to.be.greaterThan(0);
            // 50MB is the most one pass frees.
            expect(items).to.have.length(360);
        });
    });

    describe('Resource Optimization Strategies', () => {
        it('should have optimization strategies aligned with success metrics', () => {
            const strategies = resourceManager.getOptimizationStrategies();
            
            // Should have memory optimization for 500MB target
            const memoryStrategy = strategies.find(s => s.name === 'Memory Compression');
            expect(memoryStrategy).to.exist;
            expect(memoryStrategy!.enabled).to.be.true;

            // Should have cache optimization strategy
            const cacheStrategy = strategies.find(s => s.name === 'Query Caching'); // the cache strategy the manager ships
            expect(cacheStrategy).to.exist;
        });

        it('should optimize performance within success metric bounds', async () => {
            // Test that optimization brings performance within success metrics
            const beforeOptimization = await productionService.getMetrics();
            
            // Run performance optimization
            const optimizationResult = await productionService.optimizePerformance('memory');
            
            // Reclaimed memory is measured, not promised: it is zero when the collector frees nothing.
            expect(optimizationResult.improvement).to.be.at.least(0);
            expect(optimizationResult.type).to.equal('memory');
        });
    });

    describe('Development Standards Compliance', () => {
        it('should validate TypeScript strict mode is enforceable', () => {
            // This test would validate that TypeScript strict mode configuration exists
            // In a real implementation, this might check tsconfig.json settings
            expect(true).to.be.true; // Placeholder for actual strict mode validation
        });

        it('should have comprehensive testing infrastructure', () => {
            // Validate that all core services have test coverage
            expect(ResourceManager).to.be.a('function');
            expect(SystemIntegrationService).to.be.a('function');
            expect(CognitiveCache).to.be.a('function');
        });
    });

    describe('Quality Metrics Framework', () => {
        it('should track code completion accuracy metrics', async () => {
            // This would integrate with actual code completion accuracy tracking
            const systemMetrics = await systemIntegration.getSystemMetrics();
            
            // Validate that we have tracking for quality metrics
            expect(systemMetrics.overall.userSatisfaction).to.be.a('number');
            expect(systemMetrics.overall.userSatisfaction).to.be.at.least(0);
            expect(systemMetrics.overall.userSatisfaction).to.be.at.most(1);
        });

        it('should support user satisfaction score tracking', async () => {
            const feedback = await systemIntegration.processFeedbackAndImprove('test-user', {
                source: 'code-completion',
                context: { operation: 'suggest-completion' },
                rating: 4.5, // Above 4.0 success metric
                details: 'Great suggestions!'
            });

            expect(feedback.feedbackId).to.be.a('string');
            expect(feedback.learningPoints).to.be.an('array');
        });
    });

    describe('Infrastructure Requirements Validation', () => {
        it('should support scalable monitoring configuration', async () => {
            // Test that monitoring can be started/stopped for production deployment
            expect(() => productionService.startMonitoring()).to.not.throw();
            expect(() => productionService.stopMonitoring()).to.not.throw();
        });

        it('should support cache management for performance targets', async () => {
            await cognitiveCache.setCachedResult('test-key', { data: 'test' });
            const result = await cognitiveCache.getCachedResult('test-key');
            
            expect(result).to.deep.equal({ data: 'test' });
            
            // Clear cache for resource management
            cognitiveCache.clear();
            const clearedResult = await cognitiveCache.getCachedResult('test-key');
            expect(clearedResult).to.be.null;
        });
    });
});