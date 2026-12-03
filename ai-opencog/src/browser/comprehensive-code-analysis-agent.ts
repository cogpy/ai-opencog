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
import { Agent } from '@theia/ai-core/lib/common/agent';
import { LanguageModelRequirement } from '@theia/ai-core/lib/common/language-model';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { MonacoEditor } from '@theia/monaco/lib/browser/monaco-editor';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import URI from '@theia/core/lib/common/uri';
import { analyzeSource, findingPenalty, layerViolations, CodeMetrics } from '../common/code-metrics';
import * as monaco from '@theia/monaco-editor-core';
import { OpenCogService, KnowledgeManagementService } from '../common';
import { 
    Atom, 
    ReasoningQuery, 
    PatternInput, 
    PatternResult, 
    LearningData,
    UserBehaviorPattern,
    AdaptationStrategy
} from '../common/opencog-types';
import { KnowledgeGraph, KnowledgeDiscoveryQuery } from '../common/knowledge-management-types';

/**
 * Comprehensive Cognitive Code Analysis Agent for Phase 3 AI Agent Enhancement
 * 
 * This agent provides advanced cognitive analysis capabilities including:
 * - Deep semantic code understanding using OpenCog reasoning
 * - Real-time cognitive feedback during coding
 * - Learning from developer behavior and preferences
 * - Intelligent assistance based on cognitive patterns
 * - Collaborative team insights and knowledge sharing
 */
@injectable()
export class ComprehensiveCodeAnalysisAgent implements Agent {
    readonly id = 'comprehensive-code-analysis';
    readonly name = 'Comprehensive Code Analysis Agent';
    readonly description = 'Provides comprehensive code analysis with cognitive reasoning';
    readonly variables: any[] = [];
    readonly prompts: any[] = [];
    readonly languageModelRequirements: LanguageModelRequirement[] = [];
    readonly agentSpecificVariables: any[] = [];
    readonly functions: any[] = [];

    private collaborativeKnowledgeGraph: KnowledgeGraph | undefined;
    private userBehaviorPatterns: Map<string, UserBehaviorPattern> = new Map();
    private cognitiveAnalysisCache: Map<string, any> = new Map();

    constructor(
        @inject(OpenCogService) private readonly openCogService: OpenCogService,
        @inject(KnowledgeManagementService) private readonly knowledgeService: KnowledgeManagementService,
        @inject(WorkspaceService) private readonly workspaceService: WorkspaceService,
        @inject(EditorManager) private readonly editorManager: EditorManager,
        @inject(FileService) private readonly fileService: FileService
    ) {
        this.initializeCognitiveInfrastructure();
    }

    private async initializeCognitiveInfrastructure(): Promise<void> {
        try {
            // Initialize collaborative knowledge graph
            await this.setupCollaborativeKnowledgeGraph();
            
            // Set up real-time editor integration
            await this.setupRealtimeEditorIntegration();
            
            // Initialize user behavior learning
            await this.initializeUserBehaviorLearning();
            
            console.log('Comprehensive Cognitive Code Analysis Agent initialized successfully');
        } catch (error) {
            console.error('Failed to initialize cognitive infrastructure:', error);
        }
    }

    private async setupCollaborativeKnowledgeGraph(): Promise<void> {
        const existingGraphs = await this.knowledgeService.getKnowledgeGraphs('collaborative-development');
        this.collaborativeKnowledgeGraph = existingGraphs.find(g => g.name === 'Team Code Knowledge') ||
            await this.knowledgeService.createKnowledgeGraph(
                'Team Code Knowledge',
                'collaborative-development',
                'Shared knowledge graph for team development patterns and insights'
            );

        // Seed with collaborative development concepts
        await this.seedCollaborativeKnowledge();
    }

    private async seedCollaborativeKnowledge(): Promise<void> {
        if (!this.collaborativeKnowledgeGraph) return;

        const collaborativeConcepts: Atom[] = [
            { type: 'ConceptNode', name: 'code-review-pattern', truthValue: { strength: 1.0, confidence: 1.0 } },
            { type: 'ConceptNode', name: 'team-coding-style', truthValue: { strength: 1.0, confidence: 1.0 } },
            { type: 'ConceptNode', name: 'shared-component', truthValue: { strength: 1.0, confidence: 1.0 } },
            { type: 'ConceptNode', name: 'architecture-decision', truthValue: { strength: 1.0, confidence: 1.0 } },
            { type: 'ConceptNode', name: 'refactoring-opportunity', truthValue: { strength: 1.0, confidence: 1.0 } },
            { type: 'ConceptNode', name: 'technical-debt', truthValue: { strength: 1.0, confidence: 1.0 } },
            { type: 'ConceptNode', name: 'performance-optimization', truthValue: { strength: 1.0, confidence: 1.0 } },
            { type: 'ConceptNode', name: 'security-consideration', truthValue: { strength: 1.0, confidence: 1.0 } }
        ];

        for (const concept of collaborativeConcepts) {
            await this.knowledgeService.addAtomToGraph(this.collaborativeKnowledgeGraph.id, concept);
        }
    }

    private async setupRealtimeEditorIntegration(): Promise<void> {
        // Listen to editor changes for real-time cognitive analysis
        this.editorManager.onCurrentEditorChanged(editor => {
            if (editor instanceof MonacoEditor) {
                this.setupEditorCognitiveFeatures(editor);
            }
        });

        // Process currently active editor
        const currentEditor = this.editorManager.currentEditor;
        if (currentEditor instanceof MonacoEditor) {
            this.setupEditorCognitiveFeatures(currentEditor);
        }
    }

    private setupEditorCognitiveFeatures(editor: MonacoEditor): void {
        const model = editor.getControl().getModel();
        if (!model) return;

        // Set up real-time cognitive analysis on content changes
        model.onDidChangeContent(() => {
            this.scheduleRealtimeAnalysis(editor);
        });

        // Set up cursor position tracking for behavior learning
        editor.getControl().onDidChangeCursorPosition(event => {
            this.trackCursorBehavior(event, editor);
        });
    }

    private scheduleRealtimeAnalysis(editor: MonacoEditor): void {
        const uri = editor.uri.toString();
        
        // Debounce analysis to avoid excessive processing
        setTimeout(() => {
            this.performRealtimeAnalysis(editor);
        }, 1000);
    }

    private async performRealtimeAnalysis(editor: MonacoEditor): Promise<void> {
        try {
            const uri = editor.uri.toString();
            const content = editor.getControl().getModel()?.getValue() || '';

            // Quick cognitive analysis for real-time feedback
            const quickAnalysis = await this.performQuickCognitiveAnalysis(content, uri);
            
            // Update cognitive decorations in editor
            this.updateEditorCognitiveDecorations(editor, quickAnalysis);
            
            // Learn from coding patterns
            await this.learnFromCodingSession(uri, content);
            
        } catch (error) {
            console.warn('Real-time cognitive analysis failed:', error);
        }
    }

    private async performQuickCognitiveAnalysis(content: string, uri: string): Promise<any> {
        // Check cache first
        const cacheKey = `${uri}_${this.hashContent(content)}`;
        if (this.cognitiveAnalysisCache.has(cacheKey)) {
            return this.cognitiveAnalysisCache.get(cacheKey);
        }

        // Perform lightweight pattern recognition
        const patterns = await this.openCogService.recognizePatterns({
            data: content,
            context: { uri, analysisType: 'realtime' },
            scope: 'local',
            options: {
                maxResults: 10,
                minConfidence: 0.5,
                patternTypes: ['code', 'structural', 'behavioral']
            }
        });

        // Quick reasoning on identified patterns
        const reasoning = await this.openCogService.reason({
            type: 'code-analysis',
            atoms: patterns.map(p => p.pattern),
            context: { uri, mode: 'realtime' }
        });

        const analysis = {
            patterns,
            reasoning,
            timestamp: Date.now(),
            issueCount: patterns.filter(p => p.pattern.type?.includes('issue')).length,
            qualityScore: this.calculateQuickQualityScore(patterns)
        };

        // Cache the result
        this.cognitiveAnalysisCache.set(cacheKey, analysis);
        return analysis;
    }

    private updateEditorCognitiveDecorations(editor: MonacoEditor, analysis: any): void {
        // Add cognitive insights as editor decorations
        const decorations = [];
        
        for (const pattern of analysis.patterns) {
            if (pattern.pattern.type?.includes('issue')) {
                decorations.push({
                    range: new monaco.Range(1, 1, 1, 10), // Simplified range
                    options: {
                        className: 'cognitive-issue',
                        hoverMessage: { value: `Cognitive Analysis: ${pattern.pattern.description || 'Issue detected'}` },
                        inlineClassName: 'cognitive-highlight'
                    }
                });
            }
        }

        // Apply decorations (simplified - would need proper Monaco integration)
        // editor.getControl().deltaDecorations([], decorations);
    }

    private async trackCursorBehavior(event: any, editor: MonacoEditor): Promise<void> {
        // Track user cursor patterns for behavior learning
        const userId = 'current-user'; // Would get from authentication service
        const action = {
            type: 'cursor-movement',
            position: event.position,
            timestamp: Date.now(),
            context: {
                file: editor.uri.toString(),
                lineContent: editor.getControl().getModel()?.getLineContent(event.position.lineNumber) || ''
            }
        };

        await this.openCogService.learnUserBehavior(userId, 'cursor-navigation', action);
    }

    private async learnFromCodingSession(uri: string, content: string): Promise<void> {
        const learningData: LearningData = {
            type: 'behavioral',
            input: content,
            expectedOutput: 'coding-session',
            context: {
                context: { uri, sessionType: 'interactive-coding' },
                timestamp: Date.now()
            },
            feedback: {
                rating: 5, // Neutral rating for ongoing session
                helpful: true,
                comment: 'Learning from active coding session',
                actionTaken: 'applied'
            }
        };

        await this.openCogService.learn(learningData);
    }

    private calculateQuickQualityScore(patterns: PatternResult[]): number {
        if (patterns.length === 0) return 0.8; // Default score

        const issuePatterns = patterns.filter(p => p.pattern.type?.includes('issue'));
        const qualityPatterns = patterns.filter(p => p.pattern.type === 'code-quality');
        
        const issueRatio = issuePatterns.length / patterns.length;
        const qualityRatio = qualityPatterns.length / patterns.length;
        
        return Math.max(0, 1 - issueRatio * 0.7 + qualityRatio * 0.3);
    }

    private hashContent(content: string): string {
        // Simple hash for caching
        let hash = 0;
        for (let i = 0; i < content.length; i++) {
            const char = content.charCodeAt(i);
            hash = ((hash << 5) - hash) + char;
            hash = hash & hash; // Convert to 32-bit integer
        }
        return hash.toString();
    }

    private async initializeUserBehaviorLearning(): Promise<void> {
        // Initialize user behavior patterns from OpenCog service
        const userId = 'current-user'; // Would get from authentication service
        const patterns = await this.openCogService.getUserBehaviorPatterns(userId);
        
        for (const pattern of patterns) {
            this.userBehaviorPatterns.set(pattern.pattern, pattern);
        }
    }

    /**
     * Comprehensive cognitive analysis of code with deep reasoning
     */
    async performComprehensiveCognitiveAnalysis(fileUri: string, options?: {
        includeCollaborativeInsights?: boolean;
        adaptToUserBehavior?: boolean;
        generateRecommendations?: boolean;
    }): Promise<any> {
        const analysisOptions = { includeCollaborativeInsights: true, adaptToUserBehavior: true, generateRecommendations: true, ...options };
        const failures: Record<string, string> = {};
        // One layer failing (a backend service down, an unreadable file) must not take
        // the whole analysis with it: the layer is reported as failed and the rest stands.
        const settle = async <T>(layer: string, work: () => Promise<T>): Promise<T | null> => {
            try {
                return await work();
            } catch (error) {
                failures[layer] = error instanceof Error ? error.message : String(error);
                console.warn(`Cognitive analysis: ${layer} layer failed for ${fileUri}:`, error);
                return null;
            }
        };

        const content = (await settle('content', () => this.readFileContent(fileUri))) ?? '';

        const [semantic, architectural, security, performance, collaborative, behavioral] = await Promise.all([
            settle('semantic', () => this.performSemanticAnalysis(content, fileUri)),
            settle('architectural', () => this.performArchitecturalAnalysis(content, fileUri)),
            settle('security', () => this.performSecurityAnalysis(content, fileUri)),
            settle('performance', () => this.performPerformanceAnalysis(content, fileUri)),
            analysisOptions.includeCollaborativeInsights ? settle('collaborative', () => this.performCollaborativeAnalysis(content, fileUri)) : Promise.resolve(null),
            analysisOptions.adaptToUserBehavior ? settle('behavioral', () => this.performBehavioralAdaptation(content, fileUri)) : Promise.resolve(null)
        ]);

        const layers = { semantic, architectural, security, performance, collaborative, behavioral };
        const synthesis = (await settle('synthesis', () => this.synthesizeCognitiveResults(layers, fileUri)))
            ?? { overallScore: 0, confidence: 0, complexity: 0, maintainability: 0 };

        const recommendations = analysisOptions.generateRecommendations
            ? (await settle('recommendations', () => this.generateComprehensiveRecommendations(synthesis))) ?? []
            : [];

        // The session itself is something to learn from; failing to record it is not an analysis failure.
        await settle('learning', () => this.openCogService.learnUserBehavior('current-user', 'code-analysis', {
            fileUri,
            layersCompleted: Object.values(layers).filter(layer => layer !== null).length
        }));

        return {
            fileUri,
            timestamp: Date.now(),
            analysis: layers,
            synthesis,
            recommendations,
            cognitiveMetrics: {
                overallScore: synthesis.overallScore,
                confidenceLevel: synthesis.confidence,
                complexityScore: synthesis.complexity,
                maintainabilityScore: synthesis.maintainability
            },
            degraded: Object.keys(failures).length > 0,
            failures
        };
    }

    private async performSemanticAnalysis(content: string, fileUri: string): Promise<any> {
        const metrics = analyzeSource(content);
        const patterns = await this.openCogService.recognizePatterns({
            data: content,
            context: { fileUri, analysisType: 'semantic' },
            scope: 'comprehensive',
            options: {
                patternTypes: ['structural', 'behavioral', 'code'],
                maxResults: 25
            }
        });

        const reasoning = await this.openCogService.reason({
            type: 'code-analysis',
            atoms: patterns.map(p => p.pattern),
            context: { fileUri, depth: 'comprehensive' }
        });

        return {
            patterns,
            reasoning,
            // How well the code explains itself: consistent, descriptive names and enough comments.
            semanticScore: (metrics.naming.consistency + metrics.naming.descriptive + Math.min(1, metrics.commentRatio / 0.1)) / 3,
            abstractionLevel: this.abstractionLevel(metrics),
            namingConsistency: metrics.naming.consistency,
            metrics
        };
    }

    private async performArchitecturalAnalysis(content: string, fileUri: string): Promise<any> {
        const metrics = analyzeSource(content);
        const violations = layerViolations(fileUri, metrics);
        // Few imports, and none that reach far up the tree.
        const dependencyHealth = Math.max(0, 1 - 0.5 * Math.min(1, metrics.imports.total / 20)
            - 0.5 * (metrics.imports.relative ? metrics.imports.deepRelative / metrics.imports.relative : 0));
        const layerSeparation = metrics.imports.total ? 1 - violations.length / metrics.imports.total : 1;
        const patterns = await this.openCogService.recognizePatterns({
            data: content,
            context: { fileUri, analysisType: 'architectural' },
            scope: 'comprehensive',
            options: {
                patternTypes: ['structural', 'design-pattern', 'behavioral'],
                maxResults: 20
            }
        });

        const reasoning = await this.openCogService.reason({
            type: 'code-analysis',
            atoms: patterns.map(p => p.pattern),
            context: { fileUri, analysisDepth: 'comprehensive' }
        });

        return {
            patterns,
            reasoning,
            architectureScore: (dependencyHealth + layerSeparation + (1 - this.complexityOf(metrics))) / 3,
            dependencyHealth,
            layerSeparation,
            layerViolations: violations
        };
    }

    private async performSecurityAnalysis(content: string, fileUri: string): Promise<any> {
        const vulnerabilities = analyzeSource(content).findings.filter(f => f.kind === 'security');
        const patterns = await this.openCogService.recognizePatterns({
            data: content,
            context: { fileUri, analysisType: 'security' },
            scope: 'comprehensive',
            options: {
                patternTypes: ['code', 'structural', 'behavioral'],
                maxResults: 15
            }
        });

        const reasoning = await this.openCogService.reason({
            type: 'code-analysis',
            atoms: patterns.map(p => p.pattern),
            context: { fileUri, securityFocus: true }
        });

        return {
            patterns,
            reasoning,
            securityScore: 1 - findingPenalty(vulnerabilities),
            vulnerabilities,
            riskLevel: vulnerabilities.some(f => f.severity === 'high') ? 'high' : vulnerabilities.length ? 'medium' : 'low'
        };
    }

    private async performPerformanceAnalysis(content: string, fileUri: string): Promise<any> {
        const bottlenecks = analyzeSource(content).findings.filter(f => f.kind === 'performance');
        const patterns = await this.openCogService.recognizePatterns({
            data: content,
            context: { fileUri, analysisType: 'performance' },
            scope: 'comprehensive',
            options: {
                patternTypes: ['code', 'behavioral', 'usage'],
                maxResults: 18
            }
        });

        const reasoning = await this.openCogService.reason({
            type: 'code-analysis',
            atoms: patterns.map(p => p.pattern),
            context: { fileUri, performanceFocus: true }
        });

        return {
            patterns,
            reasoning,
            performanceScore: 1 - findingPenalty(bottlenecks),
            bottlenecks: bottlenecks.filter(f => f.severity !== 'low'),
            optimizationOpportunities: bottlenecks.filter(f => f.severity === 'low')
        };
    }

    private async performCollaborativeAnalysis(content: string, fileUri: string): Promise<any> {
        if (!this.collaborativeKnowledgeGraph) return null;

        // Discover collaborative patterns and team insights
        const discoveryQuery: KnowledgeDiscoveryQuery = {
            type: 'semantic',
            seedConcepts: ['code-review-pattern', 'team-coding-style'],
            scope: 'global',
            maxResults: 10
        };

        const teamInsights = await this.knowledgeService.discoverKnowledge(discoveryQuery);
        
        return {
            teamInsights,
            // How relevant the team's recorded knowledge is to this query, and how much of it this file touches.
            collaborativeScore: teamInsights.length ? teamInsights.reduce((sum, i) => sum + (i.relevanceScore || 0), 0) / teamInsights.length : 0,
            teamAlignmentLevel: teamInsights.length
                ? teamInsights.filter(i => i.concept?.name && content.toLowerCase().includes(String(i.concept.name).toLowerCase())).length / teamInsights.length
                : 0
        };
    }

    private async performBehavioralAdaptation(content: string, fileUri: string): Promise<any> {
        const userId = 'current-user'; // Would get from authentication service
        const adaptationStrategy = await this.openCogService.adaptToUser(userId, 'code-analysis', {
            currentCode: content,
            fileUri,
            analysisPreferences: this.getUserAnalysisPreferences(userId)
        });

        return {
            adaptationStrategy,
            personalizedInsights: this.generatePersonalizedInsights(adaptationStrategy),
            userBehaviorMatch: this.behaviorMatch(fileUri)
        };
    }

    private async synthesizeCognitiveResults(results: any, fileUri: string): Promise<any> {
        // Use OpenCog reasoning to synthesize all analysis results
        const synthesisQuery: ReasoningQuery = {
            type: 'code-analysis',
            atoms: [],
            context: {
                fileUri,
                analysisResults: results,
                synthesisMode: 'comprehensive'
            }
        };

        const synthesis = await this.openCogService.reason(synthesisQuery);
        const metrics: CodeMetrics | undefined = results.semantic?.metrics;

        return {
            overallScore: this.calculateOverallScore(results),
            confidence: synthesis.confidence ?? 0,
            complexity: metrics ? this.complexityOf(metrics) : 0,
            maintainability: metrics ? metrics.maintainabilityIndex / 100 : 0,
            keyFindings: this.extractKeyFindings(results),
            synthesis
        };
    }

    private async generateComprehensiveRecommendations(synthesis: any): Promise<string[]> {
        const recommendations: string[] = [];
        
        if (synthesis.overallScore < 0.7) {
            recommendations.push('Overall code quality needs improvement. Focus on addressing identified issues.');
        }
        
        if (synthesis.complexity > 0.8) {
            recommendations.push('Code complexity is high. Consider refactoring to improve maintainability.');
        }
        
        if (synthesis.maintainability < 0.6) {
            recommendations.push('Code maintainability is low. Improve documentation and reduce coupling.');
        }

        // Add specific recommendations based on key findings
        for (const finding of synthesis.keyFindings || []) {
            recommendations.push(`Address ${finding.type}: ${finding.description}`);
        }

        return recommendations;
    }

    // Helper calculation methods. Each is computed from the file's own measurements.

    /** 0 = trivially simple, 1 = very complex: the worse of mean cyclomatic complexity (15 is "very") and nesting depth (8 is "very"). */
    private complexityOf(metrics: CodeMetrics): number {
        return Math.min(1, Math.max(metrics.averageFunctionComplexity / 15, metrics.maxNesting / 8));
    }

    /** The share of function code that lives in functions of 40 lines or fewer. */
    private abstractionLevel(metrics: CodeMetrics): number {
        const total = metrics.functions.reduce((sum, f) => sum + f.length, 0);
        return total ? metrics.functions.filter(f => f.length <= 40).reduce((sum, f) => sum + f.length, 0) / total : 0;
    }

    /** How much of what is known about the user's habits concerns files of this kind. */
    private behaviorMatch(fileUri: string): number {
        const patterns = Array.from(this.userBehaviorPatterns.values());
        const extension = /\.([A-Za-z0-9]+)$/.exec(fileUri)?.[1]?.toLowerCase();
        if (patterns.length === 0 || !extension) {
            return 0;
        }
        const total = patterns.reduce((sum, p) => sum + p.confidence, 0);
        const matching = patterns.filter(p => JSON.stringify(p.context || {}).toLowerCase().includes(extension) || p.pattern.toLowerCase().includes(extension));
        return total ? matching.reduce((sum, p) => sum + p.confidence, 0) / total : 0;
    }

    /** The mean of the layer scores that were computed; a layer that failed is left out, not assumed. */
    private calculateOverallScore(results: any): number {
        const scores = [
            results.semantic?.semanticScore,
            results.architectural?.architectureScore,
            results.security?.securityScore,
            results.performance?.performanceScore
        ].filter((score): score is number => typeof score === 'number' && Number.isFinite(score));
        return scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : 0;
    }

    private extractKeyFindings(results: any): any[] {
        const findings: any[] = [];
        for (const finding of [...(results.security?.vulnerabilities || []), ...(results.performance?.bottlenecks || [])]) {
            findings.push({ type: `${finding.kind} (${finding.severity})`, description: `${finding.message} at line ${finding.line}`, line: finding.line, rule: finding.rule });
        }
        const metrics: CodeMetrics | undefined = results.semantic?.metrics;
        for (const fn of metrics?.functions || []) {
            if (fn.complexity > 10) {
                findings.push({ type: 'complexity', description: `${fn.name}() at line ${fn.line} has cyclomatic complexity ${fn.complexity}`, line: fn.line });
            }
            if (fn.length > 60) {
                findings.push({ type: 'length', description: `${fn.name}() at line ${fn.line} is ${fn.length} lines long`, line: fn.line });
            }
        }
        for (const source of results.architectural?.layerViolations || []) {
            findings.push({ type: 'layering', description: `Import of '${source}' crosses a layer boundary` });
        }
        return findings;
    }

    private getUserAnalysisPreferences(userId: string): any {
        return { detailLevel: 'comprehensive', focusAreas: ['security', 'performance'] };
    }

    /** What the adaptation strategy held for this user recommends, as it stands. */
    private generatePersonalizedInsights(strategy: AdaptationStrategy): string[] {
        return Object.entries(strategy?.strategy || {}).map(([key, value]) =>
            `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
    }

    /** The text of a file: from its open editor if there is one (unsaved edits included), else from disk. */
    private async readFileContent(fileUri: string): Promise<string> {
        const uri = new URI(/^[a-z][a-z0-9+.-]*:/i.test(fileUri) ? fileUri : `file://${fileUri.startsWith('/') ? '' : '/'}${fileUri}`);
        for (const widget of this.editorManager.all || []) {
            const editor = MonacoEditor.get(widget);
            const model = editor?.getControl().getModel();
            if (model && editor!.uri.toString() === uri.toString()) {
                return model.getValue();
            }
        }
        return (await this.fileService.read(uri)).value;
    }
}