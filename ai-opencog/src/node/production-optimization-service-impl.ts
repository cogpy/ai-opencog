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

import { injectable, inject } from '@theia/core/shared/inversify';
import { ILogger } from '@theia/core/lib/common/logger';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { ProductionOptimizationService } from '../common/production-optimization-service';
import {
    ProductionMetrics,
    SystemHealth,
    ProductionStats,
    OptimizationResult,
    AlertConfig,
    AlertEvent,
    CacheMetrics,
    ProductionConfig,
    HealthCheckResult
} from '../common/production-optimization-types';
import { telemetry } from '../common/telemetry';
import { measureNodeProcess } from './system-probe';

/**
 * A check of one service: it performs a real call on the service and throws if
 * the service is not working. It may return details, and may mark the service
 * degraded by returning `{ degraded: true, ... }`.
 */
export type HealthProbe = () => Promise<Record<string, any> | void> | Record<string, any> | void;

/**
 * Implementation of the production optimization service
 */
@injectable()
export class ProductionOptimizationServiceImpl implements ProductionOptimizationService {

    private config: ProductionConfig;
    private isMonitoring = false;
    private metricsHistory: ProductionMetrics[] = [];
    private alertConfigs: AlertConfig[] = [];
    private cache = new Map<string, { data: any; timestamp: number; ttl: number }>();
    private stats: ProductionStats;
    private startTime = Date.now();

    // Event emitters
    private readonly onPerformanceAlertEmitter = new Emitter<AlertEvent>();
    private readonly onHealthChangedEmitter = new Emitter<SystemHealth>();
    private readonly onOptimizationAppliedEmitter = new Emitter<OptimizationResult>();
    private readonly onMetricsCollectedEmitter = new Emitter<ProductionMetrics>();

    readonly onPerformanceAlert: Event<AlertEvent> = this.onPerformanceAlertEmitter.event;
    readonly onHealthChanged: Event<SystemHealth> = this.onHealthChangedEmitter.event;
    readonly onOptimizationApplied: Event<OptimizationResult> = this.onOptimizationAppliedEmitter.event;
    readonly onMetricsCollected: Event<ProductionMetrics> = this.onMetricsCollectedEmitter.event;

    private monitoringIntervals: NodeJS.Timeout[] = [];
    private readonly healthProbes = new Map<string, HealthProbe>();
    private cacheEvictions = 0;
    private peakMemoryMb = 0;

    /** Register the check that decides a service's health. The backend module registers one per cognitive service. */
    registerHealthProbe(service: string, probe: HealthProbe): void {
        this.healthProbes.set(service, probe);
    }

    constructor(
        @inject(ILogger) protected readonly logger: ILogger
    ) {
        this.config = this.getDefaultConfig();
        this.stats = this.initializeStats();
        this.logger.info('Production optimization service initialized');
    }

    async getMetrics(): Promise<ProductionMetrics> {
        const metrics = await this.collectMetrics();
        // A sample taken on request is a sample: it joins the history exports read.
        this.metricsHistory.push(metrics);
        this.onMetricsCollectedEmitter.fire(metrics);
        return metrics;
    }

    private lastHealthStatus: string | undefined;

    async getHealth(): Promise<SystemHealth> {
        const health = await this.performHealthCheck();
        // Listeners hear of the first reading and of every change of status after it.
        if (health.status !== this.lastHealthStatus) {
            this.lastHealthStatus = health.status;
            this.onHealthChangedEmitter.fire(health);
        }
        return health;
    }

    async getStats(): Promise<ProductionStats> {
        const totals = telemetry.operationsTotal;
        this.peakMemoryMb = Math.max(this.peakMemoryMb, process.memoryUsage().rss / (1024 * 1024));
        this.stats = {
            uptime: Math.floor((Date.now() - this.startTime) / 1000),
            totalRequests: totals.count,
            avgResponseTime: totals.averageLatency,
            peakMemoryUsage: this.peakMemoryMb,
            errorCount: totals.failed,
            successCount: totals.count - totals.failed
        };
        return { ...this.stats };
    }

    async startMonitoring(): Promise<void> {
        if (this.isMonitoring) {
            this.logger.warn('Monitoring is already running');
            return;
        }

        this.isMonitoring = true;
        this.logger.info('Starting production monitoring');

        // Start metrics collection
        const metricsInterval = setInterval(async () => {
            try {
                const metrics = await this.collectMetrics();
                this.metricsHistory.push(metrics);
                
                // Keep only recent metrics based on retention period
                const cutoff = Date.now() - (this.config.monitoring.retentionPeriod * 60 * 60 * 1000);
                this.metricsHistory = this.metricsHistory.filter(m => m.timestamp > cutoff);
                
                this.onMetricsCollectedEmitter.fire(metrics);
                await this.checkAlerts(metrics);
            } catch (error) {
                this.logger.error('Error collecting metrics:', error);
            }
        }, this.config.monitoring.metricsInterval * 1000);

        // Start health checks
        const healthInterval = setInterval(async () => {
            try {
                const health = await this.performHealthCheck();
                this.onHealthChangedEmitter.fire(health);
            } catch (error) {
                this.logger.error('Error performing health check:', error);
            }
        }, this.config.monitoring.healthCheckInterval * 1000);

        // Start cache cleanup
        const cacheCleanupInterval = setInterval(() => {
            this.cleanupExpiredCache();
        }, 60000); // Every minute

        this.monitoringIntervals.push(metricsInterval, healthInterval, cacheCleanupInterval);
    }

    async stopMonitoring(): Promise<void> {
        this.isMonitoring = false;
        this.monitoringIntervals.forEach(interval => clearInterval(interval));
        this.monitoringIntervals = [];
        this.logger.info('Stopped production monitoring');
    }

    async optimizePerformance(type: string): Promise<OptimizationResult> {
        this.logger.info(`Applying optimization: ${type}`);
        
        let result: OptimizationResult;
        
        switch (type) {
            case 'memory':
                result = await this.optimizeMemory();
                break;
            case 'cache':
                result = await this.optimizeCache();
                break;
            case 'connections':
                result = await this.optimizeConnections();
                break;
            case 'queries':
                result = await this.optimizeQueries();
                break;
            default:
                result = await this.performGeneralOptimization();
        }

        this.onOptimizationAppliedEmitter.fire(result);
        return result;
    }

    async configureAlerts(alerts: AlertConfig[]): Promise<void> {
        this.alertConfigs = alerts;
        this.logger.info(`Configured ${alerts.length} alert rules`);
        // A rule is checked against the system as it is now, not only at the next
        // monitoring tick: a threshold already crossed should not wait to be reported.
        try {
            await this.checkAlerts(await this.collectMetrics());
        } catch (error) {
            this.logger.error('Error checking newly configured alerts:', error);
        }
    }

    async getCacheMetrics(): Promise<CacheMetrics> {
        const currentSize = this.calculateCacheSize();
        const entryCount = this.cache.size;
        
        // Hits and misses as the cognitive services recorded them; both 0 before any lookup.
        const hitRate = telemetry.cacheHitRate * 100;
        const missRate = telemetry.cacheLookups ? 100 - hitRate : 0;
        
        return {
            currentSize,
            entryCount,
            hitRate,
            missRate,
            evictions: this.cacheEvictions,
            memoryPressure: (currentSize / this.config.cache.maxSize) * 100
        };
    }

    async clearCache(pattern?: string): Promise<void> {
        if (pattern) {
            const regex = new RegExp(pattern);
            for (const [key] of this.cache) {
                if (regex.test(key)) {
                    this.cache.delete(key);
                }
            }
            this.logger.info(`Cleared cache entries matching pattern: ${pattern}`);
        } else {
            this.cache.clear();
            this.logger.info('Cleared entire cache');
        }
    }

    async exportMetrics(format: 'json' | 'csv', timeRange?: { start: number; end: number }): Promise<string> {
        let metrics = this.metricsHistory;
        
        if (timeRange) {
            metrics = metrics.filter(m => 
                m.timestamp >= timeRange.start && m.timestamp <= timeRange.end
            );
        }

        if (format === 'json') {
            return JSON.stringify(metrics, null, 2);
        } else {
            return this.convertToCsv(metrics);
        }
    }

    async getConfig(): Promise<ProductionConfig> {
        return { ...this.config };
    }

    async updateConfig(config: Partial<ProductionConfig>): Promise<void> {
        this.config = { ...this.config, ...config };
        this.logger.info('Production configuration updated');
    }

    async healthCheck(): Promise<SystemHealth> {
        return this.performHealthCheck();
    }

    async forceGarbageCollection(): Promise<void> {
        if (global.gc) {
            global.gc();
            this.logger.info('Forced garbage collection');
        } else {
            this.logger.warn('Garbage collection not available');
        }
    }

    async optimizeMemory(): Promise<OptimizationResult> {
        const beforeMemory = process.memoryUsage();
        
        // Force garbage collection
        await this.forceGarbageCollection();
        
        // Clear expired cache entries
        this.cleanupExpiredCache();
        
        const afterMemory = process.memoryUsage();
        const memorySaved = beforeMemory.heapUsed - afterMemory.heapUsed;
        
        return {
            type: 'memory',
            optimization: 'Memory cleanup and garbage collection',
            // What was reclaimed, as a share of the heap before; never negative. Without
            // --expose-gc nothing can be forced, and the heap may simply have grown meanwhile.
            improvement: Math.max(0, (memorySaved / beforeMemory.heapUsed) * 100),
            resourceSavings: {
                heapMemory: memorySaved,
                cacheEntries: this.cache.size
            },
            timestamp: Date.now()
        };
    }

    async getResourceHistory(hours: number): Promise<ProductionMetrics[]> {
        const cutoff = Date.now() - (hours * 60 * 60 * 1000);
        return this.metricsHistory.filter(m => m.timestamp > cutoff);
    }

    private async collectMetrics(): Promise<ProductionMetrics> {
        const memUsage = process.memoryUsage();
        this.peakMemoryMb = Math.max(this.peakMemoryMb, memUsage.rss / (1024 * 1024));
        const system = measureNodeProcess();
        const operations = telemetry.recentOperations();

        return {
            performance: {
                // Percent of one core since the previous sample; 0 on the first, which has no interval to measure.
                cpuUsage: Math.min(100, system.cpuPercent ?? 0),
                memoryUsage: memUsage.heapUsed / (1024 * 1024), // MB
                memoryPercent: (memUsage.heapUsed / memUsage.heapTotal) * 100,
                // The cognitive operations of the last minute: mean latency, count per second, share that failed.
                responseTime: operations.averageLatency,
                throughput: operations.count / 60,
                errorRate: operations.errorRate * 100
            },
            resources: {
                activeConnections: this.getActiveConnectionCount(),
                // Operations started and not yet finished, where a service reports them.
                queueDepth: telemetry.gauge('pendingOperations') ?? 0,
                cacheHitRate: telemetry.cacheHitRate * 100,
                // This extension holds no database pool.
                dbPoolUtilization: 0
            },
            cognitive: {
                activeReasoningTasks: telemetry.gauge('activeReasoningTasks') ?? 0,
                learningOpsPerMinute: telemetry.ratePerMinute('learning'),
                atomSpaceSize: telemetry.gauge('atomSpaceSize') ?? 0,
                // Every reasoning call queries the knowledge base.
                kbQueriesPerSecond: telemetry.ratePerMinute('reasoning') / 60
            },
            timestamp: Date.now()
        };
    }

    private async performHealthCheck(): Promise<SystemHealth> {
        // The process itself is always checked; each registered service is checked by its probe.
        const services = [await this.checkProcessHealth()];
        for (const [name, probe] of this.healthProbes) {
            services.push(await this.checkServiceHealth(name, probe));
        }

        const overallStatus = services.every(s => s.status === 'healthy') ? 'healthy' :
                             services.some(s => s.status === 'unhealthy') ? 'unhealthy' : 'degraded';

        return {
            status: overallStatus,
            services,
            uptime: Math.floor((Date.now() - this.startTime) / 1000),
            lastCheck: Date.now()
        };
    }

    /** How long the event loop takes to get round to a callback, and how full the heap is. */
    private async checkProcessHealth(): Promise<HealthCheckResult> {
        const startTime = Date.now();
        await new Promise<void>(resolve => setImmediate(resolve));
        const eventLoopDelay = Date.now() - startTime;
        const memory = process.memoryUsage();
        const heapPercent = memory.heapUsed / memory.heapTotal * 100;
        return {
            service: 'process',
            status: eventLoopDelay > 1000 ? 'unhealthy' : eventLoopDelay > 100 ? 'degraded' : 'healthy',
            responseTime: eventLoopDelay,
            details: { eventLoopDelayMs: eventLoopDelay, heapPercent, rssMb: memory.rss / (1024 * 1024) },
            timestamp: Date.now()
        };
    }

    private async checkServiceHealth(serviceName: string, probe: HealthProbe): Promise<HealthCheckResult> {
        const startTime = Date.now();
        try {
            const details = (await probe()) || undefined;
            return {
                service: serviceName,
                status: details?.degraded ? 'degraded' : 'healthy',
                responseTime: Date.now() - startTime,
                details,
                timestamp: Date.now()
            };
        } catch (error) {
            return {
                service: serviceName,
                status: 'unhealthy',
                responseTime: Date.now() - startTime,
                details: { error: String(error) },
                timestamp: Date.now()
            };
        }
    }

    private async checkAlerts(metrics: ProductionMetrics): Promise<void> {
        for (const alert of this.alertConfigs) {
            if (!alert.enabled) continue;

            const value = this.getMetricValue(metrics, alert.metric);
            const triggered = this.evaluateAlert(value, alert);

            if (triggered) {
                const alertEvent: AlertEvent = {
                    config: alert,
                    value,
                    message: `Alert: ${alert.name} - ${alert.metric} is ${value}, threshold: ${alert.threshold}`,
                    timestamp: Date.now(),
                    severity: alert.severity
                };

                this.onPerformanceAlertEmitter.fire(alertEvent);
            }
        }
    }

    private getMetricValue(metrics: ProductionMetrics, metricPath: string): number {
        // Simple dot notation path traversal
        const parts = metricPath.split('.');
        let value: any = metrics;
        
        for (const part of parts) {
            value = value?.[part];
        }
        
        return typeof value === 'number' ? value : 0;
    }

    private evaluateAlert(value: number, alert: AlertConfig): boolean {
        switch (alert.operator) {
            case 'gt': return value > alert.threshold;
            case 'gte': return value >= alert.threshold;
            case 'lt': return value < alert.threshold;
            case 'lte': return value <= alert.threshold;
            case 'eq': return value === alert.threshold;
            default: return false;
        }
    }

    private async optimizeCache(): Promise<OptimizationResult> {
        const beforeSize = this.cache.size;
        this.cleanupExpiredCache();
        const afterSize = this.cache.size;
        
        return {
            type: 'cache',
            optimization: 'Cache cleanup and optimization',
            improvement: beforeSize > 0 ? ((beforeSize - afterSize) / beforeSize) * 100 : 0,
            resourceSavings: {
                cacheEntries: beforeSize - afterSize,
                memoryMB: this.calculateCacheSize()
            },
            timestamp: Date.now()
        };
    }

    private async optimizeConnections(): Promise<OptimizationResult> {
        // This service holds no connection pool, so there is nothing for it to tune: it reports what is open.
        return {
            type: 'network',
            optimization: 'No connection pool is managed here; nothing was changed',
            improvement: 0,
            resourceSavings: {
                connections: 0,
                openConnections: this.getActiveConnectionCount()
            },
            timestamp: Date.now()
        };
    }

    private async optimizeQueries(): Promise<OptimizationResult> {
        // Queries are answered from memory; what can be done for them here is to drop stale cached results.
        const before = this.cache.size;
        this.cleanupExpiredCache();
        return {
            type: 'database',
            optimization: 'Dropped expired cached query results',
            improvement: before > 0 ? (before - this.cache.size) / before * 100 : 0,
            resourceSavings: {
                cacheEntries: before - this.cache.size
            },
            timestamp: Date.now()
        };
    }

    private async performGeneralOptimization(): Promise<OptimizationResult> {
        // Perform multiple optimizations
        const memResult = await this.optimizeMemory();
        const cacheResult = await this.optimizeCache();
        
        return {
            type: 'cpu',
            optimization: 'General system optimization',
            improvement: (memResult.improvement + cacheResult.improvement) / 2,
            resourceSavings: {
                ...memResult.resourceSavings,
                ...cacheResult.resourceSavings
            },
            timestamp: Date.now()
        };
    }

    private cleanupExpiredCache(): void {
        const now = Date.now();
        for (const [key, entry] of this.cache) {
            if (now - entry.timestamp > entry.ttl) {
                this.cache.delete(key);
                this.cacheEvictions++;
            }
        }
    }

    /** The cache's size in MB, from the serialised length of what it holds. */
    private calculateCacheSize(): number {
        let bytes = 0;
        for (const [key, entry] of this.cache) {
            try {
                bytes += key.length * 2 + (JSON.stringify(entry.data)?.length ?? 0) * 2;
            } catch {
                // Not serialisable (a cycle): its size is unknown and not counted.
            }
        }
        return bytes / (1024 * 1024);
    }

    /** Sockets this process has open, as Node reports its active resources. */
    private getActiveConnectionCount(): number {
        const resources: string[] = (process as any).getActiveResourcesInfo?.() ?? [];
        return resources.filter(resource => resource === 'TCPSocketWrap').length;
    }

    private convertToCsv(metrics: ProductionMetrics[]): string {
        // The header row is written even with no samples: an empty export is still a CSV.
        const headers = [
            'timestamp', 'cpuUsage', 'memoryUsage', 'memoryPercent', 'responseTime',
            'throughput', 'errorRate', 'activeConnections', 'queueDepth', 'cacheHitRate'
        ];

        const rows = metrics.map(m => [
            m.timestamp,
            m.performance.cpuUsage,
            m.performance.memoryUsage,
            m.performance.memoryPercent,
            m.performance.responseTime,
            m.performance.throughput,
            m.performance.errorRate,
            m.resources.activeConnections,
            m.resources.queueDepth,
            m.resources.cacheHitRate
        ]);

        return [headers.join(','), ...rows.map(row => row.join(','))].join('\n');
    }

    private getDefaultConfig(): ProductionConfig {
        return {
            monitoring: {
                metricsInterval: 30,
                healthCheckInterval: 60,
                retentionPeriod: 24,
                detailedLogging: false
            },
            performance: {
                connectionPooling: true,
                maxConcurrentOps: 100,
                requestTimeout: 30,
                compression: true
            },
            cache: {
                maxSize: 500,
                ttl: 60,
                evictionStrategy: 'lru',
                compression: false
            },
            alerts: [],
            limits: {
                maxMemory: 1024,
                maxCpuUsage: 80,
                maxQueueDepth: 1000
            }
        };
    }

    private initializeStats(): ProductionStats {
        return {
            uptime: 0,
            totalRequests: 0,
            avgResponseTime: 0,
            peakMemoryUsage: 0,
            errorCount: 0,
            successCount: 0
        };
    }
}