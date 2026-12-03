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
import * as path from 'path';
import { execFileSync } from 'child_process';
import { CodeAnalyticsServiceImpl } from '../node/analytics/code-analytics-service-impl';
import { COMPLEX, UTIL, makeTempDir, makeWorkspace, remove, write } from './workspace-fixture';

describe('Code analytics from the real workspace', () => {
    let root: string;
    let service: CodeAnalyticsServiceImpl;
    beforeEach(() => {
        root = makeWorkspace();
        service = new CodeAnalyticsServiceImpl();
    });
    afterEach(() => remove(root));

    it('prices technical debt from what is in the files', async () => {
        const debt = await service.analyzeTechnicalDebt(root);
        // one function over complexity 10; the same function over 60 lines; two high security findings; one .substr()
        expect(debt.debtByCategory.get('complexity')).to.equal(1);
        expect(debt.debtByCategory.get('code-smell')).to.equal(0.5);
        expect(debt.debtByCategory.get('security')).to.equal(4);
        expect(debt.debtByCategory.get('deprecated')).to.equal(0.25);
        const duplication = debt.debtByCategory.get('duplication')!;
        expect(debt.totalDebt).to.be.closeTo(5.75 + duplication, 1e-9);

        const issues = debt.criticalIssues.map(i => `${i.category}/${i.severity}@${i.location}`);
        expect(issues).to.have.members([
            'security/critical@src/danger.ts:2',
            'security/critical@src/danger.ts:4',
            'complexity/high@src/complex.ts:1'
        ]);
        expect(issues.slice(0, 2).every(i => i.startsWith('security/critical'))).to.equal(true);
        expect(debt.criticalIssues.find(i => i.category === 'complexity')!.description).to.equal('crunch() has cyclomatic complexity 66');
        expect(debt.recommendations).to.include('Address 2 critical security issues first');
        expect(debt.recommendations).to.include('Replace deprecated API calls before they are removed');
        expect(debt.trend).to.equal('stable');
        // Nothing found in the test file is reported: its eval() is not production code.
        expect(issues.some(i => i.includes('complex.spec.ts'))).to.equal(false);
    });

    it('reports the debt trend from one analysis to the next', async () => {
        await service.analyzeTechnicalDebt(root);
        write(root, 'src/danger.ts', 'export const fine = 1;');
        const after = await service.analyzeTechnicalDebt(root);
        expect(after.debtByCategory.get('security')).to.equal(0);
        expect(after.trend).to.equal('decreasing');
    });

    it('names the security findings and what to do about them', async () => {
        const risks = await service.assessSecurityRisks(root);
        expect(risks.riskLevel).to.equal('high');
        expect(risks.affectedAreas).to.deep.equal(['src/danger.ts:2', 'src/danger.ts:4']);
        expect(risks.vulnerabilityTypes).to.deep.equal(['eval() executes arbitrary code', 'A credential appears to be written into the source']);
        expect(risks.recommendations).to.deep.equal([
            'Replace eval() with a parser or a lookup table',
            'Move credentials out of the source and rotate the ones committed'
        ]);

        write(root, 'src/danger.ts', 'export const fine = 1;');
        const clean = await service.assessSecurityRisks(root);
        expect(clean).to.deep.include({ riskLevel: 'low', vulnerabilityTypes: [], affectedAreas: [], recommendations: [] });
    });

    it('ranks the file most likely to hold a defect, with the reasons', async () => {
        const predictions = await service.predictBugs(root);
        expect(predictions.map(p => p.fileOrModule)).to.deep.equal(['src/complex.ts']);
        const [complex] = predictions;
        // complexity saturates (66 > 30), 74 lines of code out of 600, no git history, has a test
        expect(complex.probability).to.be.closeTo(0.45 + 0.2 * 74 / 600, 1e-9);
        expect(complex.confidence).to.equal(0.6);
        expect(complex.riskFactors).to.deep.equal(['High cyclomatic complexity (66)']);
        expect(complex.recommendations).to.deep.equal(['Break down into smaller functions']);
    });

    it('adds churn from the git history when there is one', async () => {
        const git = (args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, stdio: 'pipe' });
        git(['init', '-q']);
        git(['add', '.']);
        git(['commit', '-q', '-m', 'add everything']);
        write(root, 'src/complex.ts', COMPLEX.replace('let total = 0;', 'let total = 1;'));
        git(['commit', '-q', '-am', 'fix: start at one']);

        const [complex] = await service.predictBugs(root);
        expect(complex.fileOrModule).to.equal('src/complex.ts');
        expect(complex.confidence).to.equal(0.8);
        expect(complex.riskFactors).to.include('Changed in 2 commits in the last three months');
        // the most-changed file in the repository: full churn weight
        expect(complex.probability).to.be.closeTo(0.45 + 0.2 * 74 / 600 + 0.25, 1e-9);

        const mine = await service.analyzeDeveloperProductivity('T', 'week');
        expect(mine).to.include({ period: 'week', commitsCount: 2, bugsFixed: 1, featuresCompleted: 1, codeReviewsCompleted: 0, focusTimePercentage: 0, productivityScore: 0 });
        expect(mine.linesWritten).to.equal(74 + 4 + 1 + 2 + 1);
        const stranger = await service.analyzeDeveloperProductivity('Somebody Else', 'week');
        expect(stranger).to.include({ commitsCount: 0, linesWritten: 0, bugsFixed: 0 });
    });

    it('reports no productivity where there is no history', async () => {
        await service.analyzeTechnicalDebt(root);
        const none = await service.analyzeDeveloperProductivity('anyone', 'month');
        expect(none).to.include({ period: 'month', commitsCount: 0, linesWritten: 0, featuresCompleted: 0, bugsFixed: 0, averageCycleTime: 0, productivityScore: 0 });
    });

    it('points refactoring at the function that needs it', async () => {
        const opportunities = await service.identifyRefactoringOpportunities(root);
        expect(opportunities.map(o => `${o.type}@${o.location}`)).to.have.members([
            'simplify@src/complex.ts:1-74',
            'extract-method@src/complex.ts:1-74',
            'optimize@src/complex.ts:65',
            'optimize@src/complex.ts:70'
        ]);
        expect(opportunities[0]).to.include({ id: 'refactor-001', type: 'simplify', priority: 'high', benefit: 100 });
        expect(opportunities[0].description).to.equal('crunch() has cyclomatic complexity 66 and nests 2 deep - simplify its conditionals');
        const extract = opportunities.find(o => o.type === 'extract-method')!;
        expect(extract).to.include({ priority: 'medium', benefit: 37, effort: 1 });
        expect(opportunities.map(o => o.id)).to.deep.equal(['refactor-001', 'refactor-002', 'refactor-003', 'refactor-004']);
    });

    it('locates the performance bottlenecks without inventing a slowdown', async () => {
        const bottlenecks = await service.predictPerformanceBottlenecks(root);
        expect(bottlenecks.map(b => `${b.type}@${b.location}`)).to.deep.equal(['cpu@src/complex.ts:65', 'io@src/complex.ts:70']);
        expect(bottlenecks[0].description).to.equal('A loop inside a loop is quadratic in its input');
        expect(bottlenecks[1].recommendations[0]).to.equal('Start the operations together and await Promise.all');
        expect(bottlenecks.every(b => b.estimatedImpact === 0 && b.severity === 'medium')).to.equal(true);
    });

    it('scores architecture from the files and their tests', async () => {
        const quality = await service.assessArchitectureQuality(root);
        // three source files; only complex.ts has a test of its name
        expect(quality.testability).to.be.closeTo(100 / 3, 1e-9);
        // no in-project imports among the sources, and no imports at all
        expect(quality.cohesion).to.equal(100);
        expect(quality.coupling).to.equal(0);
        for (const key of ['modularity', 'maintainability', 'overallScore'] as const) {
            expect(quality[key], key).to.be.within(0, 100);
        }
        expect(quality.overallScore).to.be.closeTo((quality.modularity + 100 + 100 + quality.maintainability + quality.testability) / 5, 1e-9);
        expect(quality.weakPoints).to.include('Low testability - 1 of 3 source files have a test file');
        expect(quality.strengths).to.include('Low coupling - good separation of concerns');
    });

    it('scores a clean file above a tangled one, the same way every time', async () => {
        const complex = await service.getCodeQualityScore(path.join(root, 'src', 'complex.ts'));
        const util = await service.getCodeQualityScore(path.join(root, 'src', 'util.ts'));
        expect(complex).to.be.within(0, 100);
        expect(util).to.be.within(0, 100);
        expect(util).to.be.greaterThan(complex);
        expect(await service.getCodeQualityScore(path.join(root, 'src', 'complex.ts'))).to.equal(complex);
        expect(await new CodeAnalyticsServiceImpl().getCodeQualityScore(path.join(root, 'src', 'complex.ts'))).to.equal(complex);
    });

    it('counts measured coverage only when a coverage summary exists', async () => {
        const without = await service.getCodeQualityScore(root);
        write(root, 'coverage/coverage-summary.json', JSON.stringify({ total: { lines: { pct: 0 } } }));
        const uncovered = await service.getCodeQualityScore(root);
        write(root, 'coverage/coverage-summary.json', JSON.stringify({ total: { lines: { pct: 100 } } }));
        const covered = await service.getCodeQualityScore(root);
        // the other four parts carry weight 0.75; coverage carries 0.25
        expect(uncovered).to.be.closeTo(without * 0.75, 1e-9);
        expect(covered).to.be.closeTo(without * 0.75 + 25, 1e-9);
    });

    it('tracks what changed between one snapshot and the next', async () => {
        const first = await service.trackCodeEvolution(root);
        expect(first).to.have.length(1);
        expect(first[0]).to.include({ linesAdded: 0, linesRemoved: 0, linesModified: 0, filesChanged: 0, complexityDelta: 0 });
        expect(first[0].codeQualityScore).to.be.within(0, 100);

        write(root, 'src/util.ts', [UTIL, 'export function g(x: number) {', '    if (x) { return 1; }', '    return 2;', '}'].join('\n'));
        write(root, 'src/extra.ts', 'export const a = 1;\nexport const b = 2;');
        const second = await service.trackCodeEvolution(root);
        expect(second).to.have.length(2);
        // util.ts grew from 1 line to 5; extra.ts is 2 new lines; one new decision, and one new file (complexity 1)
        expect(second[1]).to.include({ linesAdded: 6, linesRemoved: 0, linesModified: 1, filesChanged: 2, complexityDelta: 2 });

        remove(path.join(root, 'src', 'extra.ts'));
        const third = await service.trackCodeEvolution(root);
        expect(third[2]).to.include({ linesAdded: 0, linesRemoved: 2, filesChanged: 1, complexityDelta: -1 });
    });

    it('returns the recorded points of a metric, and none it never recorded', async () => {
        const start = Date.now();
        const debt = await service.analyzeTechnicalDebt(root);
        const evolution = await service.trackCodeEvolution(root);
        await service.trackCodeEvolution(root);
        const range = { start, end: Date.now() + 1000 };

        const debtTrend = await service.getMetricTrend('technicalDebt', range);
        expect(debtTrend.map(p => p.value)).to.deep.equal([debt.totalDebt]);
        const quality = await service.getMetricTrend('codeQualityScore', range);
        expect(quality.map(p => p.value)).to.deep.equal([evolution[0].codeQualityScore, evolution[0].codeQualityScore]);
        expect((await service.getMetricTrend('lines', range)).map(p => p.value)).to.deep.equal([79, 79]);
        expect((await service.getMetricTrend('complexity', range)).map(p => p.value)).to.deep.equal([68, 68]);

        expect(await service.getMetricTrend('technicalDebt', { start: 0, end: start - 1 })).to.deep.equal([]);
        expect(await service.getMetricTrend('neverRecorded', range)).to.deep.equal([]);
    });

    it('reports nothing for a workspace with no sources, and fails on one that does not exist', async () => {
        const empty = makeTempDir('opencog-empty-');
        try {
            const debt = await service.analyzeTechnicalDebt(empty);
            expect(debt.totalDebt).to.equal(0);
            expect(debt.criticalIssues).to.deep.equal([]);
            expect(debt.recommendations).to.deep.equal([]);
            expect(await service.predictBugs(empty)).to.deep.equal([]);
            expect(await service.identifyRefactoringOpportunities(empty)).to.deep.equal([]);
            expect(await service.predictPerformanceBottlenecks(empty)).to.deep.equal([]);
            expect((await service.assessSecurityRisks(empty)).riskLevel).to.equal('low');
            expect(await service.getCodeQualityScore(empty)).to.equal(0);
            const architecture = await service.assessArchitectureQuality(empty);
            expect(architecture.overallScore).to.equal(0);
            expect(architecture.weakPoints).to.deep.equal(['No JavaScript or TypeScript sources were found to assess']);
            const [evolution] = await service.trackCodeEvolution(empty);
            expect(evolution).to.include({ linesAdded: 0, filesChanged: 0, codeQualityScore: 0 });
        } finally {
            remove(empty);
        }
        let error: Error | undefined;
        try { await service.analyzeTechnicalDebt('/workspace-that-is-not-there'); } catch (e) { error = e as Error; }
        expect(error!.message).to.contain('does not exist');
    });
});
