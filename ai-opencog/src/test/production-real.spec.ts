// *****************************************************************************
// Copyright (C) 2024 Eclipse Foundation and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { ProductionOptimizationServiceImpl } from '../node/production-optimization-service-impl';
import { DeploymentExecutor, DeploymentInfo, ProductionDeploymentService } from '../common/production-deployment';
import { telemetry } from '../common/telemetry';

const logger: any = { info: () => { }, warn: () => { }, error: () => { }, debug: () => { }, trace: () => { }, log: () => { } };

describe('Production optimisation reports what it measured', () => {
    let service: ProductionOptimizationServiceImpl;
    beforeEach(() => {
        telemetry.reset();
        service = new ProductionOptimizationServiceImpl(logger);
    });
    afterEach(() => service.stopMonitoring());

    it('checks the process itself when no probe is registered', async () => {
        const health = await service.getHealth();
        expect(health.services.map(s => s.service)).to.deep.equal(['process']);
        expect(health.services[0].details).to.have.keys(['eventLoopDelayMs', 'heapPercent', 'rssMb']);
        expect(health.services[0].details!.rssMb).to.be.greaterThan(1);
        expect(health.status).to.equal(health.services[0].status);
    });

    it('turns each probe into a status: healthy, degraded, or unhealthy when it throws', async () => {
        let called = 0;
        service.registerHealthProbe('atoms', async () => { called++; return { atoms: 12 }; });
        service.registerHealthProbe('quiet', () => undefined);
        const first = await service.getHealth();
        const byName = (h: typeof first) => new Map(h.services.map(s => [s.service, s]));
        expect(called).to.equal(1);
        expect(byName(first).get('atoms')!.status).to.equal('healthy');
        expect(byName(first).get('atoms')!.details).to.deep.equal({ atoms: 12 });
        expect(byName(first).get('quiet')!.status).to.equal('healthy');
        expect(first.status).to.equal('healthy');

        service.registerHealthProbe('slow', async () => ({ degraded: true, failures: 6 }));
        const second = await service.getHealth();
        expect(byName(second).get('slow')!.status).to.equal('degraded');
        expect(second.status).to.equal('degraded');

        service.registerHealthProbe('broken', async () => { throw new Error('connection refused'); });
        const third = await service.getHealth();
        expect(byName(third).get('broken')!.status).to.equal('unhealthy');
        expect(byName(third).get('broken')!.details!.error).to.contain('connection refused');
        expect(third.status).to.equal('unhealthy');
        expect(third.services).to.have.length(5);
    });

    it('announces a change of health status once', async () => {
        const heard: string[] = [];
        service.onHealthChanged(h => heard.push(h.status));
        await service.getHealth();
        await service.getHealth();
        service.registerHealthProbe('broken', () => { throw new Error('down'); });
        await service.getHealth();
        expect(heard).to.deep.equal(['healthy', 'unhealthy']);
    });

    it('reports zero, not a guess, before any operation is recorded', async () => {
        const metrics = await service.getMetrics();
        expect(metrics.performance.responseTime).to.equal(0);
        expect(metrics.performance.throughput).to.equal(0);
        expect(metrics.performance.errorRate).to.equal(0);
        expect(metrics.resources.cacheHitRate).to.equal(0);
        expect(metrics.cognitive).to.deep.equal({ activeReasoningTasks: 0, learningOpsPerMinute: 0, atomSpaceSize: 0, kbQueriesPerSecond: 0 });
        expect(metrics.performance.memoryUsage).to.be.greaterThan(1);
        expect(metrics.performance.cpuUsage).to.be.within(0, 100);
        // The same quiet system measured twice gives the same figures: nothing is drawn at random.
        const again = await service.getMetrics();
        expect(again.performance.responseTime).to.equal(0);
        expect(again.resources.activeConnections).to.equal(metrics.resources.activeConnections);
    });

    it('reflects the operations telemetry recorded', async () => {
        telemetry.recordOperation(40);
        telemetry.recordOperation(80);
        telemetry.recordOperation(120, true);
        telemetry.recordReasoning('pln', { latencyMs: 160, success: true, confidence: 0.9 });
        telemetry.recordLearning('nn', { samples: 10 });
        telemetry.recordLearning('nn', { samples: 10 });
        telemetry.recordCache(true); telemetry.recordCache(false); telemetry.recordCache(true); telemetry.recordCache(true);
        telemetry.setGauge('atomSpaceSize', 321);

        const metrics = await service.getMetrics();
        expect(metrics.performance.responseTime).to.equal(100);
        expect(metrics.performance.throughput).to.be.closeTo(4 / 60, 1e-12);
        expect(metrics.performance.errorRate).to.equal(25);
        expect(metrics.resources.cacheHitRate).to.equal(75);
        expect(metrics.cognitive.learningOpsPerMinute).to.equal(2);
        expect(metrics.cognitive.atomSpaceSize).to.equal(321);
        expect(metrics.cognitive.kbQueriesPerSecond).to.be.closeTo(1 / 60, 1e-12);

        const cache = await service.getCacheMetrics();
        expect(cache.hitRate).to.equal(75);
        expect(cache.missRate).to.equal(25);
        expect(cache.entryCount).to.equal(0);
        expect(cache.currentSize).to.equal(0);
    });

    it('totals every operation in its stats', async () => {
        expect(await service.getStats()).to.include({ totalRequests: 0, errorCount: 0, successCount: 0, avgResponseTime: 0 });
        telemetry.recordOperation(10);
        telemetry.recordOperation(20, true);
        telemetry.recordOperation(60);
        const stats = await service.getStats();
        expect(stats).to.include({ totalRequests: 3, errorCount: 1, successCount: 2, avgResponseTime: 30 });
        expect(stats.peakMemoryUsage).to.be.greaterThan(1);
        expect(stats.uptime).to.be.at.least(0);
    });

    it('claims no improvement from optimisations that change nothing', async () => {
        const connections = await service.optimizePerformance('connections');
        expect(connections.improvement).to.equal(0);
        expect(connections.resourceSavings.connections).to.equal(0);
        const queries = await service.optimizePerformance('queries');
        expect(queries.improvement).to.equal(0);
        expect(queries.resourceSavings.cacheEntries).to.equal(0);
    });
});

describe('Production deployment needs something to deploy with', () => {
    const configuration = (containerized: boolean): any => ({
        getConfiguration: async () => ({ deployment: { containerized } }),
        getEnvironmentSettings: async () => ({ region: 'test' })
    });
    const quiet = <T>(run: () => Promise<T>): Promise<T> => {
        const { log, error } = console;
        console.log = console.error = () => { };
        return run().finally(() => { console.log = log; console.error = error; });
    };

    it('fails, and says how to fix it, when no executor is registered', async () => {
        const service = new ProductionDeploymentService(configuration(true));
        let error: Error | undefined;
        try { await quiet(() => service.deploy({ version: '1.0.0', environment: 'staging' } as any)); } catch (e) { error = e as Error; }
        expect(error!.message).to.contain('No deployment executor is registered');
        expect(error!.message).to.contain('setDeploymentExecutor()');
        const history = service.getDeploymentHistory('staging');
        expect(history).to.have.length(1);
        expect(history[0].status).to.equal('failed');
        expect(history[0].healthStatus).to.equal('unhealthy');
    });

    it('hands the deployment to the registered executor, by kind', async () => {
        const calls: Array<{ kind: string; deployment: DeploymentInfo; settings: any }> = [];
        const executor: DeploymentExecutor = {
            deployContainer: async (deployment, settings) => { calls.push({ kind: 'container', deployment, settings }); },
            deployNative: async (deployment, settings) => { calls.push({ kind: 'native', deployment, settings }); }
        };
        const containerized = new ProductionDeploymentService(configuration(true));
        containerized.setDeploymentExecutor(executor);
        const deployed = await quiet(() => containerized.deploy({ version: '2.1.0', environment: 'production' } as any));
        expect(deployed.status).to.equal('deployed');
        expect(deployed.version).to.equal('2.1.0');
        expect(calls).to.have.length(1);
        expect(calls[0].kind).to.equal('container');
        expect(calls[0].deployment.id).to.equal(deployed.id);
        expect(calls[0].settings).to.deep.equal({ region: 'test' });

        const native = new ProductionDeploymentService(configuration(false));
        native.setDeploymentExecutor(executor);
        await quiet(() => native.deploy({ version: '2.1.0', environment: 'development' } as any));
        expect(calls.map(c => c.kind)).to.deep.equal(['container', 'native']);
    });

    it('reports the executor\'s failure as the deployment\'s', async () => {
        const service = new ProductionDeploymentService(configuration(true));
        service.setDeploymentExecutor({
            deployContainer: async () => { throw new Error('registry unreachable'); },
            deployNative: async () => { }
        });
        let error: Error | undefined;
        try { await quiet(() => service.deploy({ version: '3.0.0', environment: 'staging' } as any)); } catch (e) { error = e as Error; }
        expect(error!.message).to.equal('registry unreachable');
        expect(service.getDeploymentHistory('staging')[0].status).to.equal('failed');
    });

    it('measures health after deploying when asked to', async () => {
        const service = new ProductionDeploymentService(configuration(true));
        service.setDeploymentExecutor({ deployContainer: async () => { }, deployNative: async () => { } });
        telemetry.reset();
        telemetry.recordOperation(50);
        telemetry.recordOperation(150);
        const deployed = await quiet(() => service.deploy({ version: '4.0.0', environment: 'staging', validateHealthChecks: true } as any));
        expect(deployed.metrics!.responseTime).to.equal(100);
        expect(deployed.metrics!.errorRate).to.equal(0);
    });
});
