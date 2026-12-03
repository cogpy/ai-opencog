/**
 * Copyright (c) 2024 Cognitive Intelligence Ventures.
 * 
 * This program and the accompanying materials are made available under the
 * terms of the Eclipse Public License v. 2.0 which is available at
 * http://www.eclipse.org/legal/epl-2.0.
 * 
 * SPDX-License-Identifier: EPL-2.0
 */

import { injectable, inject } from '@theia/core/shared/inversify';
import { 
    CognitiveCache, 
    CognitivePersonalization, 
    ResourceManager, 
    FeedbackIntegration,
    UserPreferences,
    ResourceMetrics,
    FeedbackData
} from '../common';
import { OpenCogService } from '../common/opencog-service';
import { ReclaimableStore, setAvailableCoreCount } from '../common/resource-manager';
import { telemetry } from '../common/telemetry';
import * as os from 'os';

/** Users count as active for this long after they were last seen. */
const ACTIVE_USER_WINDOW_MS = 30 * 60 * 1000;

export interface SystemIntegrationMetrics {
    cache: {
        hitRate: number;
        size: number;
        performance: number;
    };
    personalization: {
        activeUsers: number;
        adaptations: number;
        satisfaction: number;
    };
    resources: {
        memoryOptimization: number;
        processingEfficiency: number;
        networkOptimization: number;
    };
    feedback: {
        totalFeedback: number;
        averageRating: number;
        improvementActions: number;
    };
    overall: {
        systemHealth: number;
        userSatisfaction: number;
        performanceScore: number;
    };
}

export interface OptimizationResult {
    success: boolean;
    metrics: SystemIntegrationMetrics;
    improvements: Array<{
        component: string;
        description: string;
        impact: number;
    }>;
    recommendations: Array<{
        priority: 'high' | 'medium' | 'low';
        action: string;
        expectedBenefit: string;
    }>;
}

/**
 * Backend service for Phase 5 System Integration and Optimization
 */
@injectable()
export class SystemIntegrationService {
    
    private cognitiveCache: CognitiveCache;
    private personalization: CognitivePersonalization;
    private resourceManager: ResourceManager;
    private feedbackIntegration: FeedbackIntegration;
    
    /** Every user this service has acted for, and when it last did. */
    private readonly usersSeen = new Map<string, number>();
    private optimizationTimer?: any;
    private readonly optimizationInterval = 300000; // 5 minutes

    constructor(
        @inject(OpenCogService) protected readonly opencog: OpenCogService
    ) {
        this.cognitiveCache = new CognitiveCache();
        this.personalization = new CognitivePersonalization(opencog);
        this.resourceManager = new ResourceManager();
        this.feedbackIntegration = new FeedbackIntegration(opencog, this.personalization);

        setAvailableCoreCount(os.cpus().length || 1);
        // The memory the manager reports and reclaims is that of these two real stores.
        this.resourceManager.registerStore('cache', this.cognitiveCache);
        this.resourceManager.registerStore('atomSpace', this.atomSpaceStore());
        
        this.startPeriodicOptimization();
    }

    /**
     * Perform comprehensive system optimization
     */
    async performSystemOptimization(): Promise<OptimizationResult> {
        const improvements = [];
        
        // 1. Cache: drop the entries that have expired. The impact is the share of the cache that went.
        const cacheBefore = this.cognitiveCache.getStats().size;
        const cacheReclaimed = this.cognitiveCache.reclaim(0);
        if (cacheReclaimed.itemsRemoved > 0) {
            improvements.push({
                component: 'Cache',
                description: `Removed ${cacheReclaimed.itemsRemoved} expired cache entries (${cacheReclaimed.bytesFreed} bytes)`,
                impact: cacheBefore > 0 ? cacheReclaimed.itemsRemoved / cacheBefore : 0
            });
        }

        // 2. Resources: whatever the resource manager actually did. The impact is the
        // share of the measured cognitive memory that was freed.
        const memoryBefore = (await this.resourceManager.refresh()).memoryUsage.total;
        const resourceOptimization = await this.resourceManager.performAutoOptimization();
        if (resourceOptimization.actionsPerformed.length > 0) {
            const freed = -(resourceOptimization.metricsImprovement.memoryUsage?.total ?? 0);
            improvements.push({
                component: 'Resources',
                description: resourceOptimization.actionsPerformed.join('; '),
                impact: memoryBefore > 0 && freed > 0 ? freed / memoryBefore : 0
            });
        }

        // 3. Feedback: turn what the feedback shows into learning objectives and update their progress.
        const feedbackAnalysis = await this.feedbackIntegration.analyzeFeedback();
        const improvementInsights = feedbackAnalysis.insights.filter(i => i.type === 'improvement');
        if (improvementInsights.length > 0) {
            const improvement = await this.feedbackIntegration.implementContinuousImprovement();
            improvements.push({
                component: 'Feedback',
                description: `${improvementInsights.length} improvement${improvementInsights.length === 1 ? '' : 's'} identified from feedback; ${improvement.objectives.length} learning objective${improvement.objectives.length === 1 ? '' : 's'} tracked`,
                // Identifying an improvement changes no measured figure by itself.
                impact: 0
            });
        }

        // Get updated metrics
        const metrics = await this.getSystemMetrics();
        
        // Generate recommendations
        const recommendations = await this.generateOptimizationRecommendations(metrics);

        return {
            success: true,
            metrics,
            improvements,
            recommendations
        };
    }

    /**
     * Get comprehensive system metrics
     */
    async getSystemMetrics(): Promise<SystemIntegrationMetrics> {
        // Cache metrics
        const cacheStats = this.cognitiveCache.getStats();
        
        // Resource metrics
        const resourceMetrics = this.resourceManager.getMetrics();
        
        // Feedback metrics
        const feedbackAnalysis = await this.feedbackIntegration.analyzeFeedback();
        
        // Calculate derived metrics
        const systemHealth = this.calculateSystemHealth(resourceMetrics, cacheStats.hitRate);
        const userSatisfaction = feedbackAnalysis.averageRating / 5; // Normalize to 0-1
        const performanceScore = this.calculatePerformanceScore(resourceMetrics, cacheStats);

        return {
            cache: {
                hitRate: cacheStats.hitRate,
                size: cacheStats.size,
                // The cache's performance is its measured hit rate.
                performance: cacheStats.hitRate
            },
            personalization: {
                activeUsers: await this.getActiveUsersCount(),
                adaptations: await this.getAdaptationsCount(),
                satisfaction: userSatisfaction
            },
            resources: {
                memoryOptimization: this.calculateMemoryOptimization(resourceMetrics),
                processingEfficiency: this.calculateProcessingEfficiency(resourceMetrics),
                // Network traffic is not measured by anything in this service, so there is no score to give.
                networkOptimization: 0
            },
            feedback: {
                totalFeedback: await this.getTotalFeedbackCount(),
                averageRating: feedbackAnalysis.averageRating,
                improvementActions: feedbackAnalysis.insights.length
            },
            overall: {
                systemHealth,
                userSatisfaction,
                performanceScore
            }
        };
    }

    /**
     * Optimize user experience for a specific user
     */
    async optimizeUserExperience(userId: string, preferences?: UserPreferences): Promise<{
        personalizations: Array<{ feature: string; adaptation: string }>;
        recommendations: Array<{ type: string; description: string; confidence: number }>;
        cacheOptimizations: Array<{ key: string; improvement: string }>;
    }> {
        const personalizations = [];
        const cacheOptimizations: Array<{ key: string; improvement: string }> = [];
        this.usersSeen.set(userId, Date.now());
        
        // Apply user preferences if provided
        if (preferences) {
            await this.personalization.adaptToUser(userId, preferences);
            personalizations.push(
                { feature: 'Interface', adaptation: 'Applied user preferences' },
                { feature: 'Cognitive Settings', adaptation: 'Adjusted reasoning depth and suggestion frequency' }
            );
        }

        // Get personalized recommendations
        const recommendations = await this.personalization.getRecommendations(userId);
        
        // What the cache holds for this user, most read first. Nothing is preloaded.
        for (const entry of this.cognitiveCache.getStats().entries
            .filter(e => e.key.includes(userId))
            .sort((x, y) => y.accessCount - x.accessCount)
            .slice(0, 10)) {
            cacheOptimizations.push({ key: entry.key, improvement: `Cached; read ${entry.accessCount} time${entry.accessCount === 1 ? '' : 's'}` });
        }

        return {
            personalizations,
            recommendations,
            cacheOptimizations
        };
    }

    /**
     * Process user feedback and apply improvements
     */
    async processFeedbackAndImprove(userId: string, feedback: {
        source: string;
        context: any;
        rating: number;
        details?: string;
    }): Promise<{
        feedbackId: string;
        learningPoints: Array<{ insight: string; confidence: number }>;
        immediateActions: Array<{ action: string; description: string }>;
    }> {
        this.usersSeen.set(userId, Date.now());
        // Collect feedback
        const feedbackId = await this.feedbackIntegration.collectExplicitFeedback({
            userId,
            source: feedback.source,
            context: feedback.context,
            rating: feedback.rating,
            details: feedback.details
        });

        // Learn from feedback
        const learning = await this.feedbackIntegration.learnFromInteractions(userId);
        
        // Determine immediate actions based on feedback
        const immediateActions = [];
        if (feedback.rating <= 2) {
            immediateActions.push({
                action: 'priority_support',
                description: 'Flagged for priority support due to low rating'
            });
        }
        
        if (feedback.details && feedback.details.toLowerCase().includes('slow')) {
            immediateActions.push({
                action: 'performance_optimization',
                description: 'Triggered performance optimization due to speed concerns'
            });
            
            await this.resourceManager.performAutoOptimization();
        }

        return {
            feedbackId,
            learningPoints: learning.learningPoints,
            immediateActions
        };
    }

    /**
     * Get algorithm optimization recommendations
     */
    async getAlgorithmOptimizations(): Promise<Array<{
        algorithm: string;
        currentPerformance: number;
        recommendedChanges: string[];
        expectedImprovement: number;
    }>> {
        const optimizations = [];

        // Only what has been measured is reported. `expectedImprovement` is 0 throughout:
        // the effect of a change is not known until it is made and measured.
        for (const engineId of telemetry.reasoningEngines()) {
            const stats = telemetry.reasoningStats(engineId);
            if (stats.totalInferences === 0) {
                continue;
            }
            const recommendedChanges: string[] = [];
            if (stats.averageLatency > 1000) {
                recommendedChanges.push('Enable result caching for common patterns', 'Reduce reasoning depth for interactive queries');
            }
            if (stats.successRate < 0.9) {
                recommendedChanges.push(`Investigate the ${stats.failedInferences} failed inference${stats.failedInferences === 1 ? '' : 's'}`);
            }
            if (recommendedChanges.length > 0) {
                optimizations.push({
                    algorithm: `Reasoning: ${engineId}`,
                    // Mean latency in milliseconds over the recorded inferences.
                    currentPerformance: stats.averageLatency,
                    recommendedChanges,
                    expectedImprovement: 0
                });
            }
        }

        for (const algorithmId of telemetry.learningAlgorithms()) {
            const stats = telemetry.learningStats(algorithmId);
            if (stats.accuracyRuns === 0) {
                continue;
            }
            const recommendedChanges: string[] = [];
            if (stats.accuracy < 0.8) {
                recommendedChanges.push('Train on more examples or for longer', 'Try an ensemble of models');
            }
            if (stats.overfittingRisk > 0.1) {
                recommendedChanges.push('Add regularisation or hold out more validation data');
            }
            if (recommendedChanges.length > 0) {
                optimizations.push({
                    algorithm: `Learning: ${algorithmId}`,
                    // Mean measured accuracy (0-1) over the runs that measured one.
                    currentPerformance: stats.accuracy,
                    recommendedChanges,
                    expectedImprovement: 0
                });
            }
        }

        return optimizations;
    }

    /**
     * Start periodic system optimization
     */
    private startPeriodicOptimization(): void {
        this.optimizationTimer = setInterval(async () => {
            try {
                await this.performSystemOptimization();
            } catch (error) {
                console.error('Periodic optimization failed:', error);
            }
        }, this.optimizationInterval);
    }

    /**
     * Stop periodic optimization
     */
    stopPeriodicOptimization(): void {
        if (this.optimizationTimer) {
            clearInterval(this.optimizationTimer);
            this.optimizationTimer = undefined;
        }
    }

    /**
     * Dispose service resources
     */
    dispose(): void {
        this.stopPeriodicOptimization();
        this.cognitiveCache.dispose();
        this.resourceManager.dispose();
    }

    // Helper methods

    /** Users this service acted for within the last half hour. */
    private async getActiveUsersCount(): Promise<number> {
        const since = Date.now() - ACTIVE_USER_WINDOW_MS;
        let active = 0;
        for (const lastSeen of this.usersSeen.values()) {
            if (lastSeen >= since) {
                active++;
            }
        }
        return active;
    }

    /** Adaptations recorded in the personalization profiles of the users seen. */
    private async getAdaptationsCount(): Promise<number> {
        let count = 0;
        for (const userId of this.usersSeen.keys()) {
            count += this.personalization.getProfile(userId)?.adaptations.length ?? 0;
        }
        return count;
    }

    /** Feedback entries held for the users seen: all feedback reaches this service's collector through it. */
    private async getTotalFeedbackCount(): Promise<number> {
        let count = 0;
        for (const userId of this.usersSeen.keys()) {
            count += this.feedbackIntegration.getFeedbackHistory(userId).length;
        }
        return count;
    }

    /**
     * The AtomSpace as a store the resource manager can measure and reclaim from.
     * Size is the serialised size of the atoms. Reclaiming removes the atoms of
     * lowest confidence that no other atom refers to, through the service's own removeAtom.
     */
    private atomSpaceStore(): ReclaimableStore {
        const atoms = async (): Promise<any[]> => {
            try {
                const found = await this.opencog.queryAtoms({} as any);
                return Array.isArray(found) ? found : [];
            } catch {
                return [];
            }
        };
        const sizeOf = (atom: any): number => {
            try {
                return (JSON.stringify(atom)?.length ?? 0) * 2;
            } catch {
                return 0;
            }
        };
        return {
            estimateBytes: async () => (await atoms()).reduce((sum, atom) => sum + sizeOf(atom), 0),
            reclaim: async (targetBytes: number) => {
                const result = { itemsRemoved: 0, bytesFreed: 0 };
                if (!(targetBytes > 0)) {
                    return result;
                }
                const all = await atoms();
                const referenced = new Set<string>();
                for (const atom of all) {
                    for (const target of atom.outgoing || []) {
                        if (target?.id) {
                            referenced.add(target.id);
                        }
                    }
                }
                const candidates = all
                    .filter(atom => atom.id && !referenced.has(atom.id))
                    .sort((x, y) => (x.truthValue?.confidence ?? 0) - (y.truthValue?.confidence ?? 0));
                for (const atom of candidates) {
                    if (result.bytesFreed >= targetBytes) {
                        break;
                    }
                    if (await this.opencog.removeAtom(atom.id) === true) {
                        result.itemsRemoved++;
                        result.bytesFreed += sizeOf(atom);
                    }
                }
                return result;
            }
        };
    }

    private calculateSystemHealth(resourceMetrics: ResourceMetrics, cacheHitRate: number): number {
        const memoryHealth = Math.max(0, 1 - (resourceMetrics.memoryUsage.total / (500 * 1024 * 1024))); // 500MB max (success metric)
        const cpuHealth = Math.max(0, 1 - (resourceMetrics.utilization.cpuUsage / 10)); // 10% max (success metric)
        // A cache nothing has been read from yet has no hit rate to judge: an idle
        // system is not an unhealthy one, so it is left out of the average.
        if (this.cognitiveCache.getStats().lookups === 0) {
            return (memoryHealth + cpuHealth) / 2;
        }
        return (memoryHealth + cpuHealth + cacheHitRate) / 3;
    }

    private calculatePerformanceScore(resourceMetrics: ResourceMetrics, cacheStats: any): number {
        const latencyScore = Math.max(0, 1 - (resourceMetrics.performance.queryLatency / 5000)); // 5s max
        const throughputScore = Math.min(1, resourceMetrics.performance.throughput / 100); // 100 ops/s target
        // A cache nothing has looked in has no hit rate to score.
        if (!cacheStats.lookups) {
            return (latencyScore + throughputScore) / 2;
        }
        return (latencyScore + throughputScore + cacheStats.hitRate) / 3;
    }

    private calculateMemoryOptimization(resourceMetrics: ResourceMetrics): number {
        // Calculate optimization as 1 - (current usage / threshold)
        const threshold = 200 * 1024 * 1024; // 200MB
        return Math.max(0, 1 - (resourceMetrics.memoryUsage.total / threshold));
    }

    private calculateProcessingEfficiency(resourceMetrics: ResourceMetrics): number {
        // Higher throughput and lower latency = higher efficiency
        const latencyEfficiency = Math.max(0, 1 - (resourceMetrics.performance.queryLatency / 2000));
        const throughputEfficiency = Math.min(1, resourceMetrics.performance.throughput / 50);
        
        return (latencyEfficiency + throughputEfficiency) / 2;
    }

    private async generateOptimizationRecommendations(metrics: SystemIntegrationMetrics): Promise<Array<{
        priority: 'high' | 'medium' | 'low';
        action: string;
        expectedBenefit: string;
    }>> {
        const recommendations = [];

        // Cache optimization recommendations
        if (this.cognitiveCache.getStats().lookups > 0 && metrics.cache.hitRate < 0.8) {
            recommendations.push({
                priority: 'high' as const,
                action: 'Optimize cache strategy and increase cache size',
                expectedBenefit: 'Fewer repeated computations; measure the hit rate again afterwards'
            });
        }

        // Memory optimization recommendations
        if (metrics.resources.memoryOptimization < 0.7) {
            recommendations.push({
                priority: 'high' as const,
                action: 'Implement aggressive memory cleanup and compression',
                expectedBenefit: 'Lower memory use; measure again afterwards'
            });
        }

        // User satisfaction recommendations
        if (metrics.overall.userSatisfaction < 0.7) {
            recommendations.push({
                priority: 'medium' as const,
                action: 'Enhance user experience based on feedback analysis',
                expectedBenefit: 'Higher ratings; compare the average rating before and after'
            });
        }

        // Performance recommendations
        if (metrics.overall.performanceScore < 0.8) {
            recommendations.push({
                priority: 'medium' as const,
                action: 'Optimize algorithm performance and resource utilization',
                expectedBenefit: 'Lower latency and higher throughput; measure again afterwards'
            });
        }

        return recommendations;
    }
}