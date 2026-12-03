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

import { injectable, inject, optional } from '@theia/core/shared/inversify';
import {
    CodeAnalyticsService,
    CodeEvolutionMetrics,
    TechnicalDebtAnalysis,
    ArchitectureQualityMetrics,
    DeveloperProductivityMetrics,
    BugPrediction,
    RefactoringOpportunity,
    PerformanceBottleneckPrediction,
    SecurityRiskAssessment,
    DebtIssue
} from '../../common/analytics';
import { OpenCogServiceSymbol } from '../../common/service-symbols';
import { Finding } from '../../common/code-metrics';
import { FileAnalysis, WorkspaceAnalysis, WorkspaceAnalyzer, gitActivity, periodToSince, toFsPath } from './workspace-analyzer';

/** Hours of work assumed per item when turning counts into effort. The counts are measured; these rates are the stated assumption. */
const EFFORT_HOURS = {
    complexFunction: 1,      // a function with cyclomatic complexity over 10
    longFunction: 0.5,       // a function over 60 lines
    duplicatedLines: 1 / 20, // per duplicated line
    deprecatedUse: 0.25,
    security: { high: 2, medium: 1, low: 0.25 }
};

const DEPRECATED = /@deprecated|\bnew Buffer\s*\(|\.substr\s*\(|\bfs\.exists\s*\(|\burl\.parse\s*\(|\bescape\s*\(|\bunescape\s*\(/g;

interface Snapshot {
    timestamp: number;
    files: Map<string, { hash: string; lines: number }>;
    lines: number;
    complexity: number;
    quality: number;
}

/**
 * Code analytics computed from the workspace's own files.
 *
 * Every figure here is derived from the JavaScript and TypeScript sources found
 * under the workspace root, or from the repository's git history. A workspace
 * with no such sources yields empty results, and one that is not a git
 * repository yields no history; nothing is filled in to look plausible.
 */
@injectable()
export class CodeAnalyticsServiceImpl implements CodeAnalyticsService {

    private readonly analyzer = new WorkspaceAnalyzer();
    private readonly snapshots = new Map<string, Snapshot[]>();
    private readonly evolution = new Map<string, CodeEvolutionMetrics[]>();
    private readonly trends = new Map<string, Array<{ timestamp: number; value: number }>>();
    private readonly HISTORY_RETENTION_DAYS = 90;
    /** The workspace last analysed: what calls that name no workspace are about. */
    private lastRoot: string | undefined;

    constructor(
        @inject(OpenCogServiceSymbol) @optional() private readonly atomSpaceService?: any
    ) { }

    private async scan(workspaceRoot: string): Promise<WorkspaceAnalysis> {
        const analysis = await this.analyzer.analyze(workspaceRoot);
        this.lastRoot = analysis.root;
        return analysis;
    }

    private sources(analysis: WorkspaceAnalysis): FileAnalysis[] {
        return analysis.files.filter(f => !f.isTest);
    }

    private record(metric: string, value: number): void {
        const list = this.trends.get(metric) || [];
        list.push({ timestamp: Date.now(), value });
        this.trends.set(metric, list.slice(-1000));
    }

    /** 0-100: the mean maintainability index, less what the findings take off. */
    private qualityOf(files: FileAnalysis[]): number {
        if (files.length === 0) {
            return 0;
        }
        const lines = files.reduce((sum, f) => sum + f.metrics.codeLines, 0) || 1;
        const maintainability = files.reduce((sum, f) => sum + f.metrics.maintainabilityIndex * f.metrics.codeLines, 0) / lines;
        const findingsPerKloc = files.reduce((sum, f) => sum + f.metrics.findings.length, 0) / (lines / 1000);
        return Math.max(0, Math.min(100, maintainability - Math.min(30, findingsPerKloc * 2)));
    }

    async trackCodeEvolution(workspaceRoot: string): Promise<CodeEvolutionMetrics[]> {
        const analysis = await this.scan(workspaceRoot);
        const files = this.sources(analysis);
        const snapshot: Snapshot = {
            timestamp: analysis.analyzedAt,
            files: new Map(files.map(f => [f.file, { hash: f.hash, lines: f.metrics.lines }])),
            lines: files.reduce((sum, f) => sum + f.metrics.lines, 0),
            complexity: files.reduce((sum, f) => sum + f.metrics.cyclomaticComplexity, 0),
            quality: this.qualityOf(files)
        };
        const history = this.snapshots.get(analysis.root) || [];
        const previous = history[history.length - 1];

        // The change since the previous snapshot of this workspace. The first snapshot has nothing to compare with.
        let linesAdded = 0, linesRemoved = 0, linesModified = 0, filesChanged = 0;
        if (previous) {
            for (const [file, now] of snapshot.files) {
                const before = previous.files.get(file);
                if (!before) {
                    linesAdded += now.lines;
                    filesChanged++;
                } else if (before.hash !== now.hash) {
                    filesChanged++;
                    const delta = now.lines - before.lines;
                    if (delta > 0) { linesAdded += delta; } else { linesRemoved -= delta; }
                    linesModified += Math.min(now.lines, before.lines);
                }
            }
            for (const [file, before] of previous.files) {
                if (!snapshot.files.has(file)) {
                    linesRemoved += before.lines;
                    filesChanged++;
                }
            }
        }
        history.push(snapshot);
        this.snapshots.set(analysis.root, history.slice(-200));

        const metrics = this.evolution.get(analysis.root) || [];
        metrics.push({
            timestamp: snapshot.timestamp,
            linesAdded,
            linesRemoved,
            // An upper bound: the lines of each changed file that existed before and after.
            linesModified,
            filesChanged,
            complexityDelta: previous ? snapshot.complexity - previous.complexity : 0,
            codeQualityScore: snapshot.quality
        });
        this.pruneOldMetrics(metrics);
        this.evolution.set(analysis.root, metrics);
        this.record('codeQualityScore', snapshot.quality);
        this.record('complexity', snapshot.complexity);
        this.record('lines', snapshot.lines);
        return metrics.slice();
    }

    async analyzeTechnicalDebt(workspaceRoot: string): Promise<TechnicalDebtAnalysis> {
        const analysis = await this.scan(workspaceRoot);
        const files = this.sources(analysis);
        const debtByCategory = new Map<string, number>([['code-smell', 0], ['duplication', 0], ['complexity', 0], ['deprecated', 0], ['security', 0]]);
        const issues: DebtIssue[] = [];
        const add = (category: DebtIssue['category'], hours: number) => debtByCategory.set(category, (debtByCategory.get(category) || 0) + hours);
        let n = 0;
        const issue = (category: DebtIssue['category'], severity: DebtIssue['severity'], location: string, description: string, effort: number, impact: number) =>
            issues.push({ id: `debt-${String(++n).padStart(3, '0')}`, category, severity, location, description, estimatedEffort: effort, impact });

        for (const file of files) {
            const m = file.metrics;
            for (const fn of m.functions) {
                if (fn.complexity > 10) {
                    add('complexity', EFFORT_HOURS.complexFunction);
                    issue('complexity', fn.complexity > 25 ? 'high' : 'medium', `${file.file}:${fn.line}`,
                        `${fn.name}() has cyclomatic complexity ${fn.complexity}`, EFFORT_HOURS.complexFunction, Math.min(100, fn.complexity * 2));
                }
                if (fn.length > 60) {
                    add('code-smell', EFFORT_HOURS.longFunction);
                    issue('code-smell', fn.length > 150 ? 'high' : 'low', `${file.file}:${fn.line}`,
                        `${fn.name}() is ${fn.length} lines long`, EFFORT_HOURS.longFunction, Math.min(100, fn.length / 3));
                }
            }
            const duplicated = Math.round(m.duplicateLineRatio * m.codeLines);
            if (duplicated > 0) {
                add('duplication', duplicated * EFFORT_HOURS.duplicatedLines);
                if (m.duplicateLineRatio > 0.2 && duplicated >= 20) {
                    issue('duplication', 'medium', file.file, `${duplicated} lines repeat an earlier line of the file`, duplicated * EFFORT_HOURS.duplicatedLines, Math.round(m.duplicateLineRatio * 100));
                }
            }
            for (const finding of m.findings.filter(f => f.kind === 'security')) {
                add('security', EFFORT_HOURS.security[finding.severity]);
                issue('security', finding.severity === 'high' ? 'critical' : finding.severity, `${file.file}:${finding.line}`, finding.message,
                    EFFORT_HOURS.security[finding.severity], finding.severity === 'high' ? 90 : finding.severity === 'medium' ? 60 : 25);
            }
        }
        // Deprecated API use is found in the text itself.
        for (const file of files) {
            const uses = await this.countDeprecated(analysis.root, file.file);
            if (uses > 0) {
                add('deprecated', uses * EFFORT_HOURS.deprecatedUse);
            }
        }

        const order = { critical: 0, high: 1, medium: 2, low: 3 };
        const criticalIssues = issues.filter(i => i.severity === 'critical' || i.severity === 'high')
            .sort((a, b) => order[a.severity] - order[b.severity] || b.impact - a.impact).slice(0, 50);
        const totalDebt = Array.from(debtByCategory.values()).reduce((sum, debt) => sum + debt, 0);
        this.record('technicalDebt', totalDebt);

        return {
            totalDebt,
            debtByCategory,
            criticalIssues,
            recommendations: this.generateDebtRecommendations(debtByCategory, criticalIssues),
            trend: this.trendOf('technicalDebt')
        };
    }

    private async countDeprecated(root: string, file: string): Promise<number> {
        try {
            const text = await (await import('fs')).promises.readFile((await import('path')).join(root, file), 'utf8');
            return (text.match(DEPRECATED) || []).length;
        } catch {
            return 0;
        }
    }

    /** Whether the last recorded value of a metric is above, below or level with the one before it. */
    private trendOf(metric: string): 'increasing' | 'decreasing' | 'stable' {
        const list = this.trends.get(metric) || [];
        if (list.length < 2) {
            return 'stable';
        }
        const change = list[list.length - 1].value - list[list.length - 2].value;
        return Math.abs(change) < 1e-9 ? 'stable' : change > 0 ? 'increasing' : 'decreasing';
    }

    async assessArchitectureQuality(workspaceRoot: string): Promise<ArchitectureQualityMetrics> {
        const analysis = await this.scan(workspaceRoot);
        const files = this.sources(analysis);
        if (files.length === 0) {
            return { modularity: 0, cohesion: 0, coupling: 0, maintainability: 0, testability: 0, overallScore: 0, weakPoints: ['No JavaScript or TypeScript sources were found to assess'], strengths: [] };
        }
        const directoryOf = (file: string) => file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
        let relativeImports = 0, sameDirectory = 0, imports = 0;
        for (const file of files) {
            imports += file.metrics.imports.total;
            for (const source of file.metrics.imports.sources.filter(s => s.startsWith('.'))) {
                relativeImports++;
                if (!source.startsWith('..')) {
                    sameDirectory++;
                }
            }
        }
        const lines = files.reduce((sum, f) => sum + f.metrics.codeLines, 0) || 1;

        // Modularity: how evenly the code is spread over files. One giant file scores 0.
        const largest = Math.max(...files.map(f => f.metrics.codeLines));
        const modularity = files.length > 1 ? (1 - largest / lines) / (1 - 1 / files.length) * 100 : 0;
        // Cohesion: the share of in-project imports that stay within their own directory.
        const cohesion = relativeImports ? sameDirectory / relativeImports * 100 : 100;
        // Coupling: mean imports per file, where 15 or more counts as fully coupled.
        const coupling = Math.min(100, imports / files.length / 15 * 100);
        const maintainability = files.reduce((sum, f) => sum + f.metrics.maintainabilityIndex * f.metrics.codeLines, 0) / lines;
        // Testability: the share of source files with a test file of the same base name.
        const tests = new Set(analysis.files.filter(f => f.isTest).map(f => f.file.split('/').pop()!.replace(/\.(?:spec|test)\.[a-z]+$/, '')));
        const tested = files.filter(f => tests.has(f.file.split('/').pop()!.replace(/\.[a-z]+$/, ''))).length;
        const testability = tested / files.length * 100;
        void directoryOf;

        const overallScore = (modularity + cohesion + (100 - coupling) + maintainability + testability) / 5;
        const weakPoints: string[] = [];
        const strengths: string[] = [];
        if (modularity < 60) { weakPoints.push('Low modularity - consider breaking down large modules'); } else if (modularity > 80) { strengths.push('Excellent modularity'); }
        if (cohesion < 60) { weakPoints.push('Low cohesion - modules reach outside their own directory for most of what they use'); } else if (cohesion > 80) { strengths.push('High cohesion - well-focused modules'); }
        if (coupling > 40) { weakPoints.push('High coupling - modules are too interdependent'); } else if (coupling < 20) { strengths.push('Low coupling - good separation of concerns'); }
        if (maintainability < 60) { weakPoints.push('Low maintainability - code is difficult to modify'); } else if (maintainability > 80) { strengths.push('High maintainability'); }
        if (testability < 60) { weakPoints.push(`Low testability - ${tested} of ${files.length} source files have a test file`); } else if (testability > 80) { strengths.push('High testability'); }

        this.record('architectureScore', overallScore);
        return { modularity, cohesion, coupling, maintainability, testability, overallScore, weakPoints, strengths };
    }

    /**
     * What the git history of the workspace last analysed (or the process's working
     * directory) records for an author over a period. `userId` is matched against
     * the author name or e-mail. Reviews, cycle time and focus time are not in a
     * git history, so they are 0; the productivity score is 0 for the same reason.
     */
    async analyzeDeveloperProductivity(userId: string, period: string): Promise<DeveloperProductivityMetrics> {
        const activity = await gitActivity(this.lastRoot || process.cwd(), { since: periodToSince(period), author: userId || undefined });
        return {
            period,
            commitsCount: activity?.commits ?? 0,
            linesWritten: activity?.linesAdded ?? 0,
            featuresCompleted: activity?.features ?? 0,
            bugsFixed: activity?.fixes ?? 0,
            codeReviewsCompleted: 0,
            averageCycleTime: activity?.averageHoursBetweenCommits ?? 0,
            focusTimePercentage: 0,
            productivityScore: 0
        };
    }

    /**
     * Files ranked by how likely they are to hold a defect, from the three things
     * that predict defects best in the literature: complexity, size and churn.
     * `probability` is a relative risk score in 0-1, not a calibrated probability.
     */
    async predictBugs(workspaceRoot: string): Promise<BugPrediction[]> {
        const analysis = await this.scan(workspaceRoot);
        const files = this.sources(analysis);
        const history = await gitActivity(analysis.root, { since: '3 months ago' });
        const maxChurn = history ? Math.max(1, ...history.filesChanged.values()) : 1;
        const tests = new Set(analysis.files.filter(f => f.isTest).map(f => f.file.split('/').pop()!.replace(/\.(?:spec|test)\.[a-z]+$/, '')));

        const predictions: BugPrediction[] = [];
        for (const file of files) {
            const m = file.metrics;
            const worst = m.functions.reduce((max, f) => Math.max(max, f.complexity), 0);
            const churn = history ? [...history.filesChanged.entries()].filter(([name]) => name.endsWith(file.file)).reduce((sum, [, count]) => sum + count, 0) : 0;
            const hasTest = tests.has(file.file.split('/').pop()!.replace(/\.[a-z]+$/, ''));
            const complexity = Math.min(1, worst / 30);
            const size = Math.min(1, m.codeLines / 600);
            const churnScore = churn / maxChurn;
            const probability = Math.min(1, 0.45 * complexity + 0.2 * size + 0.25 * churnScore + (hasTest ? 0 : 0.1));
            if (probability < 0.4) {
                continue;
            }
            const riskFactors: string[] = [];
            const recommendations: string[] = [];
            if (worst > 10) { riskFactors.push(`High cyclomatic complexity (${worst})`); recommendations.push('Break down into smaller functions'); }
            if (m.codeLines > 300) { riskFactors.push(`Large file (${m.codeLines} lines of code)`); recommendations.push('Split the file along its responsibilities'); }
            if (churn > 0) { riskFactors.push(`Changed in ${churn} commits in the last three months`); }
            if (!hasTest) { riskFactors.push('No test file of the same name'); recommendations.push('Add tests before changing it further'); }
            if (m.maxNesting > 5) { riskFactors.push(`Deep nesting (${m.maxNesting} levels)`); recommendations.push('Flatten nested conditionals with early returns'); }
            predictions.push({
                fileOrModule: file.file,
                probability,
                // More of the three signals available means more to go on: churn needs a git history.
                confidence: history ? 0.8 : 0.6,
                riskFactors,
                recommendations
            });
        }
        return predictions.sort((a, b) => b.probability - a.probability).slice(0, 25);
    }

    async identifyRefactoringOpportunities(workspaceRoot: string): Promise<RefactoringOpportunity[]> {
        const analysis = await this.scan(workspaceRoot);
        const opportunities: Array<Omit<RefactoringOpportunity, 'id'>> = [];
        for (const file of this.sources(analysis)) {
            for (const fn of file.metrics.functions) {
                const end = fn.line + fn.length - 1;
                if (fn.length > 60) {
                    opportunities.push({
                        type: 'extract-method',
                        location: `${file.file}:${fn.line}-${end}`,
                        description: `${fn.name}() is ${fn.length} lines long - extract its steps into named functions`,
                        benefit: Math.min(100, Math.round(fn.length / 2)),
                        effort: Math.max(0.5, Math.round(fn.length / 60 * 2) / 2),
                        priority: fn.length > 150 ? 'high' : 'medium'
                    });
                }
                if (fn.complexity > 10 || fn.maxNesting > 4) {
                    opportunities.push({
                        type: 'simplify',
                        location: `${file.file}:${fn.line}-${end}`,
                        description: `${fn.name}() has cyclomatic complexity ${fn.complexity} and nests ${fn.maxNesting} deep - simplify its conditionals`,
                        benefit: Math.min(100, fn.complexity * 3),
                        effort: Math.max(0.5, Math.round(fn.complexity / 10 * 2) / 2),
                        priority: fn.complexity > 20 ? 'high' : 'medium'
                    });
                }
                if (fn.parameters > 5) {
                    opportunities.push({
                        type: 'simplify',
                        location: `${file.file}:${fn.line}`,
                        description: `${fn.name}() takes ${fn.parameters} parameters - group them into an options object`,
                        benefit: 40,
                        effort: 1,
                        priority: 'low'
                    });
                }
            }
            for (const finding of file.metrics.findings.filter(f => f.kind === 'performance' && f.severity !== 'low')) {
                opportunities.push({
                    type: 'optimize',
                    location: `${file.file}:${finding.line}`,
                    description: finding.message,
                    benefit: 50,
                    effort: 1,
                    priority: 'medium'
                });
            }
        }
        const rank = { high: 0, medium: 1, low: 2 };
        return opportunities
            .sort((a, b) => rank[a.priority] - rank[b.priority] || b.benefit - a.benefit)
            .slice(0, 100)
            .map((opportunity, i) => ({ id: `refactor-${String(i + 1).padStart(3, '0')}`, ...opportunity }));
    }

    async predictPerformanceBottlenecks(workspaceRoot: string): Promise<PerformanceBottleneckPrediction[]> {
        const analysis = await this.scan(workspaceRoot);
        const advice: Record<string, { type: PerformanceBottleneckPrediction['type']; recommendations: string[] }> = {
            'nested-loop': { type: 'cpu', recommendations: ['Use a Map or Set for constant-time lookups instead of an inner loop', 'Consider processing in batches'] },
            'await-in-loop': { type: 'io', recommendations: ['Start the operations together and await Promise.all', 'Bound the concurrency if the target cannot take them all at once'] },
            'sync-io': { type: 'io', recommendations: ['Use the asynchronous form of the call'] },
            'json-clone': { type: 'memory', recommendations: ['Use structuredClone, or copy only what changes'] },
            'linear-search-in-loop': { type: 'cpu', recommendations: ['Build a Set or Map once, outside the loop'] }
        };
        const predictions: PerformanceBottleneckPrediction[] = [];
        for (const file of this.sources(analysis)) {
            for (const finding of file.metrics.findings.filter((f: Finding) => f.kind === 'performance')) {
                predictions.push({
                    location: `${file.file}:${finding.line}`,
                    type: advice[finding.rule]?.type ?? 'cpu',
                    severity: finding.severity,
                    description: finding.message,
                    // No measurement of running code is made here, so no slowdown is estimated.
                    estimatedImpact: 0,
                    recommendations: advice[finding.rule]?.recommendations ?? []
                });
            }
        }
        const rank = { critical: 0, high: 1, medium: 2, low: 3 };
        return predictions.sort((a, b) => rank[a.severity] - rank[b.severity]).slice(0, 100);
    }

    async assessSecurityRisks(workspaceRoot: string): Promise<SecurityRiskAssessment> {
        const analysis = await this.scan(workspaceRoot);
        const found: Array<{ file: string; finding: Finding }> = [];
        for (const file of this.sources(analysis)) {
            for (const finding of file.metrics.findings.filter(f => f.kind === 'security')) {
                found.push({ file: file.file, finding });
            }
        }
        const high = found.filter(f => f.finding.severity === 'high').length;
        const medium = found.filter(f => f.finding.severity === 'medium').length;
        const advice: Record<string, string> = {
            'eval': 'Replace eval() with a parser or a lookup table',
            'function-constructor': 'Replace new Function() with a parser or a lookup table',
            'inner-html': 'Set textContent, or sanitise markup before assigning it',
            'document-write': 'Create elements instead of writing markup',
            'hardcoded-secret': 'Move credentials out of the source and rotate the ones committed',
            'weak-hash': 'Use SHA-256 or better',
            'shell-interpolation': 'Pass arguments as an array to execFile instead of building a command string',
            'sql-concatenation': 'Use parameterized queries',
            'insecure-transport': 'Use https'
        };
        const rules = Array.from(new Set(found.map(f => f.finding.rule)));
        return {
            riskLevel: high >= 3 ? 'critical' : high > 0 ? 'high' : medium > 0 ? 'medium' : 'low',
            vulnerabilityTypes: Array.from(new Set(found.map(f => f.finding.message))),
            affectedAreas: Array.from(new Set(found.map(f => `${f.file}:${f.finding.line}`))),
            recommendations: rules.map(rule => advice[rule]).filter(Boolean)
            // No CVSS score: these are pattern matches in source text, not assessed vulnerabilities.
        };
    }

    /**
     * 0-100 for a file or directory. Coverage counts only when a coverage summary
     * (coverage/coverage-summary.json) exists; otherwise its weight is shared among the rest.
     */
    async getCodeQualityScore(target: string): Promise<number> {
        const analysis = await this.scan(target);
        const files = this.sources(analysis);
        if (files.length === 0) {
            return 0;
        }
        const lines = files.reduce((sum, f) => sum + f.metrics.codeLines, 0) || 1;
        const weighted = (value: (f: FileAnalysis) => number) => files.reduce((sum, f) => sum + value(f) * f.metrics.codeLines, 0) / lines;
        const complexity = weighted(f => 100 - Math.min(100, f.metrics.averageFunctionComplexity / 15 * 100));
        const duplication = weighted(f => 100 - f.metrics.duplicateLineRatio * 100);
        const documentation = weighted(f => Math.min(100, f.metrics.commentRatio / 0.15 * 100));
        const style = weighted(f => (f.metrics.naming.consistency * 100 + (100 - Math.min(100, f.metrics.longLines / Math.max(1, f.metrics.lines) * 500))) / 2);
        const coverage = await this.coverageOf(analysis.root);
        const parts: Array<[number, number]> = [[complexity, 0.25], [duplication, 0.2], [documentation, 0.15], [style, 0.15]];
        if (coverage !== undefined) {
            parts.push([coverage, 0.25]);
        }
        const totalWeight = parts.reduce((sum, [, weight]) => sum + weight, 0);
        const score = parts.reduce((sum, [value, weight]) => sum + value * weight, 0) / totalWeight;
        this.record('qualityScore', score);
        return score;
    }

    /** Line coverage from an Istanbul summary, if the workspace has one. */
    private async coverageOf(root: string): Promise<number | undefined> {
        try {
            const fs = await import('fs');
            const path = await import('path');
            const summary = JSON.parse(await fs.promises.readFile(path.join(toFsPath(root), 'coverage', 'coverage-summary.json'), 'utf8'));
            const pct = summary?.total?.lines?.pct;
            return typeof pct === 'number' ? pct : undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * The recorded values of a metric within a time range. A value is recorded each
     * time the corresponding analysis runs (codeQualityScore, complexity, lines,
     * technicalDebt, architectureScore, qualityScore); there is no history before the first run.
     */
    async getMetricTrend(metric: string, timeRange: { start: number; end: number }): Promise<Array<{ timestamp: number; value: number }>> {
        return (this.trends.get(metric) || []).filter(point => point.timestamp >= timeRange.start && point.timestamp <= timeRange.end);
    }

    // Private helper methods

    private pruneOldMetrics(metrics: CodeEvolutionMetrics[]): void {
        const cutoffTime = Date.now() - (this.HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000);
        const index = metrics.findIndex(m => m.timestamp >= cutoffTime);
        if (index > 0) {
            metrics.splice(0, index);
        }
    }

    private generateDebtRecommendations(debtByCategory: Map<string, number>, criticalIssues: DebtIssue[]): string[] {
        const recommendations: string[] = [];
        const critical = criticalIssues.filter(i => i.severity === 'critical').length;
        if (critical > 0) {
            recommendations.push(`Address ${critical} critical security issue${critical === 1 ? '' : 's'} first`);
        }
        if ((debtByCategory.get('complexity') || 0) > 10) {
            recommendations.push('Prioritize complexity reduction through refactoring');
        }
        if ((debtByCategory.get('duplication') || 0) > 5) {
            recommendations.push('Eliminate code duplication through extraction and reuse');
        }
        if ((debtByCategory.get('deprecated') || 0) > 0) {
            recommendations.push('Replace deprecated API calls before they are removed');
        }
        return recommendations;
    }
}
