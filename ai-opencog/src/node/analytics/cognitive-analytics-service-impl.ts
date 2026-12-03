// *****************************************************************************
// Copyright (C) 2025 Copilot and others.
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

import { telemetry } from '../../common/telemetry';
import { injectable, inject } from '@theia/core/shared/inversify';
import {
    CognitiveAnalyticsService,
    CognitivePerformanceMetrics,
    ReasoningEngineMetrics,
    LearningAlgorithmMetrics,
    UserAdaptationMetrics
} from '../../common/analytics';
import { OpenCogServiceSymbol } from '../../common/service-symbols';

/**
 * Implementation of Cognitive Analytics Service
 */
@injectable()
export class CognitiveAnalyticsServiceImpl implements CognitiveAnalyticsService {

    private performanceHistory: CognitivePerformanceMetrics[] = [];
    private readonly MAX_HISTORY_SIZE = 1000;

    constructor(
        @inject(OpenCogServiceSymbol) private readonly atomSpaceService: any
    ) {
        this.initializeMonitoring();
    }

    private initializeMonitoring(): void {
        // Set up periodic performance monitoring
        // In production, this would collect real-time metrics from cognitive services
    }

    async getCognitivePerformanceMetrics(): Promise<CognitivePerformanceMetrics> {
        const metrics: CognitivePerformanceMetrics = {
            timestamp: Date.now(),
            reasoningAccuracy: await this.calculateAverageReasoningAccuracy(),
            reasoningLatency: await this.calculateAverageReasoningLatency(),
            learningConvergence: await this.calculateAverageLearningConvergence(),
            predictionAccuracy: await this.calculateAveragePredictionAccuracy(),
            knowledgeGraphSize: await this.getKnowledgeGraphSize(),
            activePatterns: await this.getActivePatternCount(),
            samples: this.sampleCounts()
        };

        // Store in history
        this.performanceHistory.push(metrics);
        if (this.performanceHistory.length > this.MAX_HISTORY_SIZE) {
            this.performanceHistory.shift();
        }

        return metrics;
    }

    /**
     * What a reasoning engine has done, from the telemetry its calls record.
     * `accuracy` is the share of its inferences that users rated helpful; with no
     * ratings it is 0 and `ratedInferences` is 0.
     */
    async getReasoningEngineMetrics(engineId: string): Promise<ReasoningEngineMetrics> {
        const stats = telemetry.reasoningStats(engineId);
        return {
            engineId,
            accuracy: stats.accuracy,
            averageConfidence: stats.averageConfidence,
            averageLatency: stats.averageLatency,
            successRate: stats.successRate,
            totalInferences: stats.totalInferences,
            failedInferences: stats.failedInferences,
            ratedInferences: stats.ratedInferences
        };
    }

    /** One entry per engine that has run. */
    async getAllReasoningEngineMetrics(): Promise<ReasoningEngineMetrics[]> {
        return Promise.all(telemetry.reasoningEngines().map(engineId => this.getReasoningEngineMetrics(engineId)));
    }

    async getLearningAlgorithmMetrics(algorithmId: string): Promise<LearningAlgorithmMetrics> {
        const stats = telemetry.learningStats(algorithmId);
        return {
            algorithmId,
            convergenceRate: stats.convergenceRate,
            accuracy: stats.accuracy,
            trainingTime: stats.trainingTime,
            sampleSize: stats.sampleSize,
            overfittingRisk: stats.overfittingRisk,
            runs: stats.runs,
            measuredRuns: stats.accuracyRuns
        };
    }

    /** One entry per algorithm that has been run. */
    async getAllLearningAlgorithmMetrics(): Promise<LearningAlgorithmMetrics[]> {
        return Promise.all(telemetry.learningAlgorithms().map(algorithmId => this.getLearningAlgorithmMetrics(algorithmId)));
    }

    /**
     * How well the system has adapted to a user, from that user's own feedback and
     * the adaptation strategies held for them. Workflow improvement is not measured
     * by anything in this extension, so it is reported as 0.
     */
    async getUserAdaptationMetrics(userId: string): Promise<UserAdaptationMetrics> {
        const user = telemetry.userStats(userId);
        let adaptationScore = 0;
        try {
            const strategies: Array<{ effectiveness: number }> = await this.atomSpaceService.getAdaptationStrategies?.(userId) ?? [];
            if (strategies.length) {
                adaptationScore = strategies.reduce((sum, s) => sum + (s.effectiveness || 0), 0) / strategies.length * 100;
            }
        } catch {
            adaptationScore = 0;
        }
        return {
            userId,
            adaptationScore,
            preferenceAccuracy: user.feedbackCount ? user.helpfulCount / user.feedbackCount : 0,
            workflowOptimization: 0,
            suggestionAcceptanceRate: user.feedbackCount ? user.acceptedCount / user.feedbackCount : 0,
            userSatisfaction: user.ratedCount ? user.ratingSum / user.ratedCount : 0,
            feedbackCount: user.feedbackCount
        };
    }

    async getOptimizationRecommendations(): Promise<string[]> {
        const recommendations: string[] = [];
        const metrics = await this.getCognitivePerformanceMetrics();
        const samples = metrics.samples!;

        // A threshold is only applied to a figure that was measured.
        if (samples.ratedInferences > 0 && metrics.reasoningAccuracy < 0.8) {
            recommendations.push(`Users rated ${(metrics.reasoningAccuracy * 100).toFixed(0)}% of rated inferences helpful, below the 80% target. Review the rules behind the unhelpful ones.`);
        }
        if (samples.inferences > 0 && metrics.reasoningLatency > 200) {
            recommendations.push('Reasoning latency is high. Consider implementing caching for frequently accessed patterns.');
        }
        if (samples.convergenceRuns > 0 && metrics.learningConvergence < 0.7) {
            recommendations.push('Learning algorithms are converging slowly. Review hyperparameters and training data quality.');
        }
        if (samples.accuracyRuns > 0 && metrics.predictionAccuracy < 0.75) {
            recommendations.push('Prediction accuracy needs improvement. Evaluate feature engineering and model selection.');
        }
        if (this.performanceHistory.length >= 2 && await this.calculateKnowledgeGrowthRate() < 0.05) {
            recommendations.push('Knowledge graph growth is stagnant. Increase active learning and knowledge acquisition.');
        }
        if (samples.inferences === 0 && samples.learningRuns === 0) {
            recommendations.push('No reasoning or learning has been recorded yet, so there is nothing to assess.');
        } else if (recommendations.length === 0) {
            recommendations.push('Every measured figure is within its target. Continue monitoring for any degradation.');
        }

        return recommendations;
    }

    async trackReasoningAccuracy(timeRange: { start: number; end: number }): Promise<Array<{ timestamp: number; accuracy: number }>> {
        // Filter performance history for the specified time range
        const filtered = this.performanceHistory.filter(
            m => m.timestamp >= timeRange.start && m.timestamp <= timeRange.end
        );

        return filtered.map(m => ({
            timestamp: m.timestamp,
            accuracy: m.reasoningAccuracy
        }));
    }

    /** The convergence of each recorded training run of an algorithm within the time range. */
    async trackLearningConvergence(algorithmId: string, timeRange: { start: number; end: number }): Promise<Array<{ timestamp: number; convergence: number }>> {
        return telemetry.learningHistory(algorithmId, timeRange.start, timeRange.end);
    }

    async getCognitiveSystemHealth(): Promise<{
        status: 'healthy' | 'degraded' | 'critical';
        issues: string[];
        recommendations: string[];
    }> {
        const metrics = await this.getCognitivePerformanceMetrics();
        const issues: string[] = [];
        const recommendations: string[] = [];
        let healthScore = 100;

        // Check reasoning accuracy
        const samples = metrics.samples!;
        if (samples.ratedInferences > 0 && metrics.reasoningAccuracy < 0.7) {
            issues.push('Reasoning accuracy critically low');
            recommendations.push('Immediate model retraining required');
            healthScore -= 30;
        } else if (samples.ratedInferences > 0 && metrics.reasoningAccuracy < 0.8) {
            issues.push('Reasoning accuracy below optimal');
            recommendations.push('Schedule model retraining');
            healthScore -= 15;
        }

        // Check reasoning latency
        if (metrics.reasoningLatency > 500) {
            issues.push('High reasoning latency detected');
            recommendations.push('Optimize query patterns and implement caching');
            healthScore -= 20;
        } else if (metrics.reasoningLatency > 200) {
            issues.push('Elevated reasoning latency');
            recommendations.push('Review and optimize critical paths');
            healthScore -= 10;
        }

        // Check learning convergence
        if (samples.convergenceRuns > 0 && metrics.learningConvergence < 0.6) {
            issues.push('Learning algorithms not converging well');
            recommendations.push('Review training data quality and hyperparameters');
            healthScore -= 15;
        }

        // Check prediction accuracy
        if (samples.accuracyRuns > 0 && metrics.predictionAccuracy < 0.7) {
            issues.push('Low prediction accuracy');
            recommendations.push('Enhance feature engineering and model selection');
            healthScore -= 15;
        }

        // Determine overall status
        let status: 'healthy' | 'degraded' | 'critical';
        if (healthScore >= 80) {
            status = 'healthy';
        } else if (healthScore >= 50) {
            status = 'degraded';
        } else {
            status = 'critical';
        }

        return { status, issues, recommendations };
    }

    // Private helper methods

    /** Engines weighted by how many ratings each has: unrated engines say nothing about accuracy. */
    private async calculateAverageReasoningAccuracy(): Promise<number> {
        const engines = telemetry.reasoningEngines().map(id => telemetry.reasoningStats(id));
        const rated = engines.reduce((sum, e) => sum + e.ratedInferences, 0);
        return rated ? engines.reduce((sum, e) => sum + e.accuracy * e.ratedInferences, 0) / rated : 0;
    }

    private async calculateAverageReasoningLatency(): Promise<number> {
        const engines = telemetry.reasoningEngines().map(id => telemetry.reasoningStats(id));
        const inferences = engines.reduce((sum, e) => sum + e.totalInferences, 0);
        return inferences ? engines.reduce((sum, e) => sum + e.averageLatency * e.totalInferences, 0) / inferences : 0;
    }

    private async calculateAverageLearningConvergence(): Promise<number> {
        const algorithms = telemetry.learningAlgorithms().map(id => telemetry.learningStats(id));
        const runs = algorithms.reduce((sum, a) => sum + a.convergenceRuns, 0);
        return runs ? algorithms.reduce((sum, a) => sum + a.convergenceRate * a.convergenceRuns, 0) / runs : 0;
    }

    private async calculateAveragePredictionAccuracy(): Promise<number> {
        const algorithms = telemetry.learningAlgorithms().map(id => telemetry.learningStats(id));
        const runs = algorithms.reduce((sum, a) => sum + a.accuracyRuns, 0);
        return runs ? algorithms.reduce((sum, a) => sum + a.accuracy * a.accuracyRuns, 0) / runs : 0;
    }

    /** How many figures each average above rests on. */
    private sampleCounts(): NonNullable<CognitivePerformanceMetrics['samples']> {
        const engines = telemetry.reasoningEngines().map(id => telemetry.reasoningStats(id));
        const algorithms = telemetry.learningAlgorithms().map(id => telemetry.learningStats(id));
        return {
            inferences: engines.reduce((sum, e) => sum + e.totalInferences, 0),
            ratedInferences: engines.reduce((sum, e) => sum + e.ratedInferences, 0),
            learningRuns: algorithms.reduce((sum, a) => sum + a.runs, 0),
            accuracyRuns: algorithms.reduce((sum, a) => sum + a.accuracyRuns, 0),
            convergenceRuns: algorithms.reduce((sum, a) => sum + a.convergenceRuns, 0)
        };
    }

    /** The number of atoms in the AtomSpace, asked of the AtomSpace. */
    private async getKnowledgeGraphSize(): Promise<number> {
        try {
            const size = await this.atomSpaceService.getAtomSpaceSize();
            telemetry.setGauge('atomSpaceSize', size);
            return size;
        } catch {
            return telemetry.gauge('atomSpaceSize') ?? 0;
        }
    }

    /** Distinct patterns the pattern engine has recognised since the backend started. */
    private async getActivePatternCount(): Promise<number> {
        return telemetry.activePatterns;
    }

    /** Relative growth of the AtomSpace across the recorded history; 0 until there is a history. */
    private async calculateKnowledgeGrowthRate(): Promise<number> {
        if (this.performanceHistory.length < 2) {
            return 0;
        }
        const recent = this.performanceHistory[this.performanceHistory.length - 1];
        const older = this.performanceHistory[Math.max(0, this.performanceHistory.length - 10)];
        if (older.knowledgeGraphSize <= 0) {
            return recent.knowledgeGraphSize > 0 ? 1 : 0;
        }
        return Math.max(0, (recent.knowledgeGraphSize - older.knowledgeGraphSize) / older.knowledgeGraphSize);
    }
}
