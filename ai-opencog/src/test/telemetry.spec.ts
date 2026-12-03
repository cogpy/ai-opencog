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
import { CognitiveTelemetry, setSystemProbe, systemSnapshot } from '../common/telemetry';

describe('Cognitive telemetry', () => {
    let t: CognitiveTelemetry;
    beforeEach(() => { t = new CognitiveTelemetry(); });

    it('reports zero with zero samples before anything is recorded', () => {
        expect(t.recentOperations()).to.deep.equal({ count: 0, averageLatency: 0, errorRate: 0 });
        expect(t.operationsTotal).to.deep.equal({ count: 0, failed: 0, averageLatency: 0 });
        expect(t.reasoningStats('pln').totalInferences).to.equal(0);
        expect(t.reasoningStats('pln').successRate).to.equal(0);
        expect(t.learningStats('x').runs).to.equal(0);
        expect(t.cacheHitRate).to.equal(0);
        expect(t.cacheLookups).to.equal(0);
        expect(t.userStats('u').feedbackCount).to.equal(0);
        expect(t.gauge('atomSpaceSize')).to.equal(undefined);
        expect(t.ratePerMinute('reasoning')).to.equal(0);
    });

    it('averages operations and counts failures', () => {
        t.recordOperation(10);
        t.recordOperation(30, true);
        t.recordOperation(20);
        expect(t.recentOperations()).to.deep.equal({ count: 3, averageLatency: 20, errorRate: 1 / 3 });
        expect(t.operationsTotal).to.deep.equal({ count: 3, failed: 1, averageLatency: 20 });
        // A window that ended before they happened sees none of them; the totals still do.
        expect(t.recentOperations(60_000, Date.now() + 120_000).count).to.equal(0);
        expect(t.operationsTotal.count).to.equal(3);
    });

    it('keeps reasoning statistics per engine', () => {
        t.recordReasoning('pln', { latencyMs: 10, success: true, confidence: 0.8 });
        t.recordReasoning('pln', { latencyMs: 30, success: true, confidence: 0.6 });
        t.recordReasoning('pln', { latencyMs: 50, success: false, confidence: 0.99 });
        t.recordReasoning('pattern', { latencyMs: 5, success: true });
        t.recordReasoningFeedback('pln', true);
        t.recordReasoningFeedback('pln', false);
        t.recordReasoningFeedback('pln', true);
        t.recordReasoningFeedback('pln', true);

        expect(t.reasoningEngines()).to.deep.equal(['pattern', 'pln']);
        const pln = t.reasoningStats('pln');
        expect(pln.totalInferences).to.equal(3);
        expect(pln.failedInferences).to.equal(1);
        expect(pln.successRate).to.be.closeTo(2 / 3, 1e-12);
        expect(pln.averageLatency).to.equal(30);
        // The failed call's confidence is not counted.
        expect(pln.averageConfidence).to.be.closeTo(0.7, 1e-12);
        expect(pln.ratedInferences).to.equal(4);
        expect(pln.accuracy).to.equal(0.75);
        expect(t.reasoningStats('pattern').averageConfidence).to.equal(0);
        // Each reasoning call is also an operation.
        expect(t.operationsTotal).to.deep.equal({ count: 4, failed: 1, averageLatency: 95 / 4 });
    });

    it('keeps learning statistics per algorithm', () => {
        t.recordLearning('nn', { samples: 100, trainingTimeMs: 40, accuracy: 0.9, initialLoss: 2, finalLoss: 0.5 });
        t.recordLearning('nn', { samples: 50, trainingTimeMs: 10, accuracy: 0.7, initialLoss: 1, finalLoss: 1.5 });
        t.recordLearning('nn');
        const nn = t.learningStats('nn');
        expect(nn.runs).to.equal(3);
        expect(nn.sampleSize).to.equal(150);
        expect(nn.trainingTime).to.equal(50);
        expect(nn.accuracy).to.be.closeTo(0.8, 1e-12);
        expect(nn.accuracyRuns).to.equal(2);
        // 1 - 0.5/2 = 0.75; a loss that rose is clipped to 0.
        expect(nn.convergenceRate).to.be.closeTo(0.375, 1e-12);
        expect(nn.convergenceRuns).to.equal(2);
        expect(nn.overfittingRisk).to.equal(0);
        t.recordValidation('nn', 0.5);
        expect(t.learningStats('nn').overfittingRisk).to.be.closeTo(0.2, 1e-12);
        t.recordValidation('nn', 0.95);
        expect(t.learningStats('nn').overfittingRisk).to.equal(0);
        expect(t.learningHistory('nn').map(p => p.convergence)).to.deep.equal([0.75, 0]);
        expect(t.learningHistory('nn', Date.now() + 1000)).to.deep.equal([]);
        expect(t.learningAlgorithms()).to.deep.equal(['nn']);
    });

    it('measures the cache, patterns, gauges and user feedback', () => {
        t.recordCache(true); t.recordCache(true); t.recordCache(true); t.recordCache(false);
        expect(t.cacheLookups).to.equal(4);
        expect(t.cacheHitRate).to.equal(0.75);

        t.recordPatterns(['a', 'b', 'a']);
        expect(t.activePatterns).to.equal(2);

        t.setGauge('atomSpaceSize', 42);
        expect(t.gauge('atomSpaceSize')).to.equal(42);

        t.recordUserFeedback('u', { helpful: true, rating: 4, outcome: 'accepted' });
        t.recordUserFeedback('u', { helpful: false, rating: 2 });
        t.recordUserFeedback('u', { actionTaken: 'applied' });
        expect(t.userStats('u')).to.deep.equal({ userId: 'u', feedbackCount: 3, helpfulCount: 1, acceptedCount: 2, ratingSum: 6, ratedCount: 2 });
    });

    it('scales event counts to a rate per minute over the window asked for', () => {
        t.recordLearning('a');
        t.recordLearning('a');
        t.recordLearning('b');
        const now = Date.now();
        expect(t.ratePerMinute('learning', 60_000, now + 10)).to.equal(3);
        expect(t.ratePerMinute('learning', 30_000, now + 10)).to.equal(6);
        expect(t.ratePerMinute('learning', 60_000, now + 61_000)).to.equal(0);
        expect(t.ratePerMinute('reasoning')).to.equal(0);
    });

    it('forgets everything on reset', () => {
        t.recordReasoning('pln', { latencyMs: 10, success: true });
        t.recordLearning('nn', { accuracy: 1 });
        t.recordCache(true);
        t.recordPatterns(['a']);
        t.setGauge('g', 1);
        t.recordUserFeedback('u', { helpful: true });
        t.reset();
        expect(t.reasoningEngines()).to.deep.equal([]);
        expect(t.learningAlgorithms()).to.deep.equal([]);
        expect(t.cacheLookups).to.equal(0);
        expect(t.activePatterns).to.equal(0);
        expect(t.gauge('g')).to.equal(undefined);
        expect(t.userStats('u').feedbackCount).to.equal(0);
        expect(t.operationsTotal.count).to.equal(0);
        expect(t.ratePerMinute('reasoning')).to.equal(0);
    });
});

describe('System snapshot', () => {
    afterEach(() => setSystemProbe(undefined));

    it('reads the installed probe', () => {
        setSystemProbe(() => ({ cpuPercent: 12, memoryUsedMb: 100, memoryTotalMb: 1000, uptimeMs: 5 }));
        expect(systemSnapshot()).to.deep.equal({ cpuPercent: 12, memoryUsedMb: 100, memoryTotalMb: 1000, uptimeMs: 5 });
    });

    it('claims no CPU figure without a probe', () => {
        setSystemProbe(undefined);
        const snapshot = systemSnapshot();
        expect(snapshot.cpuPercent).to.equal(undefined);
        expect(snapshot.uptimeMs).to.be.a('number').and.to.be.at.least(0);
    });

    it('measures the Node process through the node probe', () => {
        const { measureNodeProcess } = require('../node/system-probe');
        measureNodeProcess();
        let x = 0;
        for (let i = 0; i < 3e6; i++) { x += Math.sqrt(i); }
        expect(x).to.be.greaterThan(0);
        const snapshot = measureNodeProcess();
        expect(snapshot.memoryUsedMb).to.be.greaterThan(1);
        expect(snapshot.memoryTotalMb).to.be.greaterThan(snapshot.memoryUsedMb);
        expect(snapshot.uptimeMs).to.be.greaterThan(0);
        if (snapshot.cpuPercent !== undefined) {
            expect(snapshot.cpuPercent).to.be.at.least(0);
        }
    });
});
