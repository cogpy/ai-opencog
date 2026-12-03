/*
 * Copyright (C) 2024 Theia contributors.
 *
 * Licensed under the Eclipse Public License 2.0 (EPL-2.0);
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at http://www.eclipse.org/legal/epl-2.0
 */

import { injectable, inject } from '@theia/core/shared/inversify';
import { ProductionConfigurationService } from './production-configuration';
import { telemetry, systemSnapshot } from './telemetry';

/**
 * What actually carries out a deployment: builds and pushes an image, restarts a
 * service, calls a pipeline. This extension ships none, because it cannot know how
 * a given installation is deployed. An installation that wants `deploy()` to do
 * something registers one with `setDeploymentExecutor`.
 */
export interface DeploymentExecutor {
    deployContainer(deployment: DeploymentInfo, settings: any): Promise<void>;
    deployNative(deployment: DeploymentInfo, settings: any): Promise<void>;
}

export interface DeploymentInfo {
    id: string;
    version: string;
    environment: string;
    status: 'pending' | 'deploying' | 'deployed' | 'failed' | 'rollback';
    timestamp: Date;
    healthStatus: 'healthy' | 'unhealthy' | 'unknown';
    metrics?: {
        cpuUsage: number;
        memoryUsage: number;
        responseTime: number;
        errorRate: number;
    };
}

export interface DeploymentOptions {
    version: string;
    environment: 'development' | 'staging' | 'production';
    validateHealthChecks: boolean;
    enableRollback: boolean;
    timeout: number;
}

export interface RollbackOptions {
    deploymentId: string;
    targetVersion?: string;
    reason: string;
}

/**
 * Production deployment orchestration service
 */
@injectable()
export class ProductionDeploymentService {

    private deployments = new Map<string, DeploymentInfo>();
    private currentDeployment: DeploymentInfo | undefined;
    private executor: DeploymentExecutor | undefined;

    /** Register what carries out deployments. Without one, `deploy()` fails and says so. */
    setDeploymentExecutor(executor: DeploymentExecutor | undefined): void {
        this.executor = executor;
    }

    private requireExecutor(): DeploymentExecutor {
        if (!this.executor) {
            throw new Error('No deployment executor is registered, so nothing can be deployed. '
                + 'Register one with setDeploymentExecutor() to connect this service to your deployment tooling.');
        }
        return this.executor;
    }

    constructor(
        @inject(ProductionConfigurationService) protected readonly configService: ProductionConfigurationService
    ) {}

    /**
     * Deploy the OpenCog integration to production
     */
    async deploy(options: DeploymentOptions): Promise<DeploymentInfo> {
        const deploymentId = this.generateDeploymentId();
        const deployment: DeploymentInfo = {
            id: deploymentId,
            version: options.version,
            environment: options.environment,
            status: 'pending',
            timestamp: new Date(),
            healthStatus: 'unknown'
        };

        this.deployments.set(deploymentId, deployment);

        try {
            // Update status to deploying
            deployment.status = 'deploying';
            this.deployments.set(deploymentId, deployment);

            // Get environment configuration
            const config = await this.configService.getConfiguration();
            const envSettings = await this.configService.getEnvironmentSettings();

            // Validate pre-deployment requirements
            await this.validatePreDeploymentRequirements(options.environment);

            // Deploy container if containerized
            if (config.deployment.containerized) {
                await this.deployContainer(deployment, envSettings);
            } else {
                await this.deployNative(deployment, envSettings);
            }

            // Perform health checks if enabled
            if (options.validateHealthChecks) {
                await this.performHealthChecks(deployment);
            }

            // Mark deployment as successful
            deployment.status = 'deployed';
            deployment.healthStatus = 'healthy';
            this.currentDeployment = deployment;

            console.log(`Deployment ${deploymentId} completed successfully`);
            return deployment;

        } catch (error) {
            deployment.status = 'failed';
            deployment.healthStatus = 'unhealthy';
            console.error(`Deployment ${deploymentId} failed:`, error);

            // Attempt rollback if enabled
            if (options.enableRollback && this.currentDeployment) {
                await this.rollback({
                    deploymentId,
                    targetVersion: this.currentDeployment.version,
                    reason: `Deployment failed: ${error}`
                });
            }

            throw error;
        } finally {
            this.deployments.set(deploymentId, deployment);
        }
    }

    /**
     * Rollback to a previous deployment
     */
    async rollback(options: RollbackOptions): Promise<DeploymentInfo> {
        const originalDeployment = this.deployments.get(options.deploymentId);
        if (!originalDeployment) {
            throw new Error(`Deployment ${options.deploymentId} not found`);
        }

        const rollbackId = this.generateDeploymentId();
        const rollbackDeployment: DeploymentInfo = {
            id: rollbackId,
            version: options.targetVersion || 'previous',
            environment: originalDeployment.environment,
            status: 'deploying',
            timestamp: new Date(),
            healthStatus: 'unknown'
        };

        try {
            console.log(`Rolling back deployment ${options.deploymentId}: ${options.reason}`);

            // Find previous successful deployment
            const previousDeployment = this.findPreviousSuccessfulDeployment(originalDeployment.environment);
            if (!previousDeployment) {
                throw new Error('No previous successful deployment found for rollback');
            }

            // Deploy previous version
            await this.deploy({
                version: previousDeployment.version,
                environment: originalDeployment.environment as any,
                validateHealthChecks: true,
                enableRollback: false,
                timeout: 300000 // 5 minutes
            });

            rollbackDeployment.status = 'deployed';
            rollbackDeployment.healthStatus = 'healthy';
            
            console.log(`Rollback to ${previousDeployment.version} completed successfully`);
            return rollbackDeployment;

        } catch (error) {
            rollbackDeployment.status = 'failed';
            rollbackDeployment.healthStatus = 'unhealthy';
            console.error(`Rollback failed:`, error);
            throw error;
        } finally {
            this.deployments.set(rollbackId, rollbackDeployment);
        }
    }

    /**
     * Get current deployment status
     */
    getCurrentDeployment(): DeploymentInfo | undefined {
        return this.currentDeployment;
    }

    /**
     * Get deployment history
     */
    getDeploymentHistory(environment?: string): DeploymentInfo[] {
        const deployments = Array.from(this.deployments.values());
        if (environment) {
            return deployments.filter(d => d.environment === environment);
        }
        return deployments.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
    }

    /**
     * Check health of current deployment
     */
    async checkHealth(): Promise<{
        status: 'healthy' | 'unhealthy' | 'degraded';
        checks: Array<{ name: string; status: boolean; details?: string }>;
        metrics?: any;
    }> {
        const checks = [];
        let overallStatus: 'healthy' | 'unhealthy' | 'degraded' = 'healthy';

        // Check service availability
        const serviceCheck = await this.checkServiceAvailability();
        checks.push(serviceCheck);
        if (!serviceCheck.status) {
            overallStatus = 'unhealthy';
        }

        // Check cognitive services
        const cognitiveCheck = await this.checkCognitiveServices();
        checks.push(cognitiveCheck);
        if (!cognitiveCheck.status && overallStatus === 'healthy') {
            overallStatus = 'degraded';
        }

        // Check resource usage
        const resourceCheck = await this.checkResourceUsage();
        checks.push(resourceCheck);
        if (!resourceCheck.status && overallStatus === 'healthy') {
            overallStatus = 'degraded';
        }

        return {
            status: overallStatus,
            checks,
            metrics: await this.collectMetrics()
        };
    }

    private async validatePreDeploymentRequirements(environment: string): Promise<void> {
        // Validate configuration
        const config = await this.configService.getConfiguration();
        if (!config) {
            throw new Error('Invalid configuration for deployment');
        }

        // Validate environment
        if (!['development', 'staging', 'production'].includes(environment)) {
            throw new Error(`Invalid environment: ${environment}`);
        }

        // Nothing can be deployed without something to deploy it with: say so before any state changes.
        this.requireExecutor();
    }

    private async deployContainer(deployment: DeploymentInfo, envSettings: any): Promise<void> {
        await this.requireExecutor().deployContainer(deployment, envSettings);
    }

    private async deployNative(deployment: DeploymentInfo, envSettings: any): Promise<void> {
        await this.requireExecutor().deployNative(deployment, envSettings);
    }

    private async performHealthChecks(deployment: DeploymentInfo): Promise<void> {
        const health = await this.checkHealth();
        deployment.metrics = health.metrics;
        if (health.status === 'unhealthy') {
            throw new Error(`Health checks failed after deployment: ${health.checks.filter(c => !c.status).map(c => `${c.name} (${c.details})`).join('; ')}`);
        }
        deployment.healthStatus = health.status === 'healthy' ? 'healthy' : 'unhealthy';
    }

    /** The process answering this check is, by answering it, running; its uptime is reported. */
    private async checkServiceAvailability(): Promise<{ name: string; status: boolean; details?: string }> {
        const uptimeSeconds = Math.round(systemSnapshot().uptimeMs / 1000);
        return { name: 'Service Availability', status: true, details: `Up for ${uptimeSeconds}s` };
    }

    /** Healthy while fewer than one in five of the last minute's cognitive operations failed. */
    private async checkCognitiveServices(): Promise<{ name: string; status: boolean; details?: string }> {
        const recent = telemetry.recentOperations();
        if (recent.count === 0) {
            return { name: 'Cognitive Services', status: true, details: 'No cognitive operation in the last minute, so nothing to judge' };
        }
        return {
            name: 'Cognitive Services',
            status: recent.errorRate < 0.2,
            details: `${recent.count} operations in the last minute, ${(recent.errorRate * 100).toFixed(1)}% failed, ${recent.averageLatency.toFixed(0)}ms on average`
        };
    }

    /** Healthy while measured memory is under 90% of what is available and CPU under 90% of a core. */
    private async checkResourceUsage(): Promise<{ name: string; status: boolean; details?: string }> {
        const snapshot = systemSnapshot();
        const memoryPercent = snapshot.memoryUsedMb !== undefined && snapshot.memoryTotalMb
            ? snapshot.memoryUsedMb / snapshot.memoryTotalMb * 100 : undefined;
        const parts: string[] = [];
        let status = true;
        if (memoryPercent !== undefined) {
            parts.push(`memory ${memoryPercent.toFixed(1)}%`);
            status = status && memoryPercent < 90;
        }
        if (snapshot.cpuPercent !== undefined) {
            parts.push(`CPU ${snapshot.cpuPercent.toFixed(1)}%`);
            status = status && snapshot.cpuPercent < 90;
        }
        return { name: 'Resource Usage', status, details: parts.length ? parts.join(', ') : 'Not measurable in this process' };
    }

    /** Measured figures. A field is absent where this process cannot measure it. */
    private async collectMetrics(): Promise<any> {
        const snapshot = systemSnapshot();
        const recent = telemetry.recentOperations();
        return {
            cpuUsage: snapshot.cpuPercent,
            memoryUsage: snapshot.memoryUsedMb !== undefined && snapshot.memoryTotalMb
                ? snapshot.memoryUsedMb / snapshot.memoryTotalMb * 100 : undefined,
            responseTime: recent.averageLatency,
            errorRate: recent.errorRate * 100,
            operations: recent.count
        };
    }

    private findPreviousSuccessfulDeployment(environment: string): DeploymentInfo | undefined {
        const deployments = this.getDeploymentHistory(environment)
            .filter(d => d.status === 'deployed' && d.healthStatus === 'healthy');
        return deployments.length > 1 ? deployments[1] : undefined; // Return second item (first is current)
    }

    private generateDeploymentId(): string {
        return `deploy-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    }
}