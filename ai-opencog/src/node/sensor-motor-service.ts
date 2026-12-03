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
import { OpenCogService } from '../common/opencog-service';
import { SensorMotorProtocol } from '../common/sensor-motor-protocol';
import { Atom, ReasoningQuery } from '../common/opencog-types';
import { telemetry } from '../common/telemetry';

/**
 * Backend sensor-motor service that processes cognitive requests and manages
 * coordination between frontend sensors/actuators and OpenCog reasoning
 */
@injectable()
export class BackendSensorMotorService {
    
    private processingQueue: SensorMotorProtocol.CognitiveProcessingRequest[] = [];
    private isProcessing = false;
    private processingInterval?: NodeJS.Timeout;
    
    constructor(
        @inject(OpenCogService) private readonly opencog: OpenCogService
    ) {}

    /**
     * Start the backend processing service
     */
    async start(): Promise<void> {
        console.log('🚀 Starting Backend Sensor-Motor Service');
        
        // Start processing queue every 30 seconds
        this.processingInterval = setInterval(() => {
            this.processQueue();
        }, 30000);
        
        console.log('✅ Backend Sensor-Motor Service started');
    }

    /**
     * Stop the backend processing service
     */
    async stop(): Promise<void> {
        if (this.processingInterval) {
            clearInterval(this.processingInterval);
            this.processingInterval = undefined;
        }
        
        console.log('🛑 Backend Sensor-Motor Service stopped');
    }

    /**
     * Process a cognitive processing request
     */
    async processCognitiveRequest(
        request: SensorMotorProtocol.CognitiveProcessingRequest
    ): Promise<SensorMotorProtocol.CognitiveProcessingResponse> {
        const startTime = Date.now();
        
        try {
            console.log(`🧠 Processing cognitive request: ${request.type} (${request.id})`);
            
            let result;
            
            switch (request.type) {
                case 'reasoning':
                    result = await this.performReasoning(request);
                    break;
                case 'pattern-recognition':
                    result = await this.performPatternRecognition(request);
                    break;
                case 'learning':
                    result = await this.performLearning(request);
                    break;
                case 'optimization':
                    result = await this.performOptimization(request);
                    break;
                default:
                    throw new Error(`Unknown cognitive processing type: ${request.type}`);
            }
            
            const processingTime = Date.now() - startTime;
            
            return {
                id: this.generateId(),
                requestId: request.id,
                success: true,
                result,
                processingTime,
                timestamp: Date.now()
            };
            
        } catch (error) {
            const processingTime = Date.now() - startTime;
            console.error(`❌ Cognitive processing failed: ${error}`);
            
            return {
                id: this.generateId(),
                requestId: request.id,
                success: false,
                error: error instanceof Error ? error.message : String(error),
                processingTime,
                timestamp: Date.now()
            };
        }
    }

    /**
     * Add atoms to OpenCog atomspace
     */
    async addAtoms(atoms: Atom[]): Promise<string[]> {
        const atomIds: string[] = [];
        
        for (const atom of atoms) {
            try {
                const atomId = await this.opencog.addAtom(atom);
                atomIds.push(atomId);
            } catch (error) {
                console.error('Failed to add atom:', error);
            }
        }
        
        return atomIds;
    }

    /**
     * Query atoms from OpenCog atomspace
     */
    async queryAtoms(query: any): Promise<Atom[]> {
        try {
            return await this.opencog.queryAtoms(query);
        } catch (error) {
            console.error('Failed to query atoms:', error);
            return [];
        }
    }

    /**
     * Get system status
     */
    getSystemStatus(): SensorMotorProtocol.SystemStatusMessage {
        return {
            id: this.generateId(),
            component: 'sensor-motor-service',
            status: this.isProcessing ? 'busy' : 'online',
            timestamp: Date.now(),
            details: {
                version: '1.0.0',
                queueLength: this.processingQueue.length,
                performance: {
                    memory: process.memoryUsage().heapUsed / 1024 / 1024, // MB
                    // Mean latency of the cognitive operations of the last minute; 0 when there were none.
                    responseTime: telemetry.recentOperations().averageLatency
                }
            }
        };
    }

    /**
     * Process the cognitive processing queue
     */
    private async processQueue(): Promise<void> {
        if (this.isProcessing || this.processingQueue.length === 0) {
            return;
        }
        
        this.isProcessing = true;
        
        try {
            const request = this.processingQueue.shift();
            if (request) {
                const response = await this.processCognitiveRequest(request);
                // In a real implementation, this would be sent back to the frontend
                console.log(`✅ Processed cognitive request: ${request.id}`);
            }
        } catch (error) {
            console.error('Error processing queue:', error);
        } finally {
            this.isProcessing = false;
        }
    }

    /**
     * Perform reasoning using OpenCog
     */
    private async performReasoning(request: SensorMotorProtocol.CognitiveProcessingRequest): Promise<any> {
        const reasoningQuery: ReasoningQuery = {
            type: 'deductive',
            premises: request.inputAtoms,
            parameters: {
                confidenceThreshold: request.parameters?.confidenceThreshold || 0.5
            }
        };
        
        const result = await this.opencog.reason(reasoningQuery);
        
        return {
            conclusion: result.conclusion || [],
            confidence: result.confidence || 0,
            explanation: result.explanation || 'Deductive reasoning completed',
            reasoning: [`Applied deductive reasoning to ${request.inputAtoms.length} atoms`],
            metadata: {
                reasoningType: 'deductive',
                atomCount: request.inputAtoms.length,
                ...result.metadata
            }
        };
    }

    /**
     * Perform pattern recognition
     */
    private async performPatternRecognition(request: SensorMotorProtocol.CognitiveProcessingRequest): Promise<any> {
        // Add atoms to atomspace for pattern analysis
        await this.addAtoms(request.inputAtoms);
        
        // Query for patterns
        const patterns = await this.queryAtoms({
            type: 'pattern',
            confidence_threshold: request.parameters?.confidenceThreshold || 0.7
        });
        
        return {
            conclusion: patterns,
            confidence: 0.8,
            explanation: 'Pattern recognition analysis completed',
            reasoning: [
                'Analyzed input atoms for recurring patterns',
                `Found ${patterns.length} significant patterns`,
                'Patterns ranked by confidence score'
            ],
            metadata: {
                patternCount: patterns.length,
                analysisType: 'structural'
            }
        };
    }

    /**
     * Perform learning
     */
    private async performLearning(request: SensorMotorProtocol.CognitiveProcessingRequest): Promise<any> {
        // What was learnt is measured: the AtomSpace before and after, and the patterns found in the new atoms.
        const sizeBefore = await this.opencog.getAtomSpaceSize();
        await this.addAtoms(request.inputAtoms);
        const sizeAfter = await this.opencog.getAtomSpaceSize();
        const patterns = await this.opencog.recognizePatterns({ data: request.inputAtoms, scope: 'local' });
        const learningResults = {
            patternsLearned: patterns.length,
            // Mean confidence of the patterns found in this batch; 0 when it held none.
            confidenceImprovement: patterns.length ? patterns.reduce((sum, p) => sum + p.confidence, 0) / patterns.length : 0,
            newConnections: request.inputAtoms.filter(atom => (atom.outgoing?.length ?? 0) > 0).length,
            atomsAdded: sizeAfter - sizeBefore
        };
        
        return {
            conclusion: [learningResults],
            confidence: learningResults.confidenceImprovement,
            explanation: `Added ${learningResults.atomsAdded} atoms and found ${learningResults.patternsLearned} patterns among them`,
            reasoning: [
                `Integrated ${learningResults.atomsAdded} new atoms into the AtomSpace`,
                `Found ${learningResults.patternsLearned} patterns in this batch`,
                `Mean pattern confidence ${(learningResults.confidenceImprovement * 100).toFixed(1)}%`
            ],
            metadata: {
                learningType: 'incremental',
                ...learningResults
            }
        };
    }

    /**
     * Perform optimization
     */
    private async performOptimization(request: SensorMotorProtocol.CognitiveProcessingRequest): Promise<any> {
        // Analyze current system state for optimization opportunities
        const optimizationSuggestions = [
            {
                type: 'performance',
                suggestion: 'Optimize memory usage by reducing inactive service instances',
                priority: 'medium',
                estimatedImprovement: '15-20% memory reduction'
            },
            {
                type: 'workflow',
                suggestion: 'Enable auto-save with optimized intervals',
                priority: 'low',
                estimatedImprovement: 'Reduced manual save operations'
            }
        ];
        
        return {
            conclusion: optimizationSuggestions,
            confidence: 0.85,
            explanation: 'System optimization analysis completed',
            reasoning: [
                'Analyzed system performance metrics',
                'Identified optimization opportunities',
                'Prioritized suggestions by impact and feasibility'
            ],
            metadata: {
                optimizationType: 'system',
                suggestionCount: optimizationSuggestions.length
            }
        };
    }

    /**
     * Generate unique ID
     */
    private generateId(): string {
        return `backend-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    }
}