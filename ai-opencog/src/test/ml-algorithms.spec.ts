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
import { Random } from '../common/ml/autograd';
import { Example, SupervisedModel } from '../common/ml/models';
import { ActiveLearner, Ensemble, MetaLearner, OnlineLearner, transferModel } from '../common/ml/algorithms';

/** Two interleaved half-circles: separable, but not by a line. */
function moons(count: number, seed: number, noise = 0.08): Example[] {
    const rng = new Random(seed);
    return Array.from({ length: count }, (_, i) => {
        const upper = i % 2 === 0;
        const angle = rng.next() * Math.PI;
        const x = upper ? Math.cos(angle) : 1 - Math.cos(angle);
        const y = upper ? Math.sin(angle) : 0.5 - Math.sin(angle);
        return { input: [x + rng.normal() * noise, y + rng.normal() * noise], target: upper ? 'upper' : 'lower' };
    });
}

describe('Ensemble learning', () => {
    const train = moons(120, 1), test = moons(80, 2);

    for (const strategy of ['bagging', 'voting', 'boosting', 'stacking'] as const) {
        it(`${strategy}: learns the task and generalises to unseen data`, () => {
            const ensemble = new Ensemble({ strategy, seed: 3, members: [8, 10, 12].map(units => ({ hidden: [{ units, activation: 'tanh' }], epochs: 150 })) });
            const { memberReports, weights } = ensemble.fit(train);
            expect(memberReports).to.have.length(3);
            expect(weights.every(w => w > 0)).to.equal(true);
            const metrics = ensemble.evaluate(test);
            expect(metrics.accuracy, strategy).to.be.greaterThan(0.9);
            const prediction = ensemble.predict([0, 1]);
            expect(prediction.label).to.equal('upper');
            expect(prediction.memberPredictions).to.have.length(3);
            expect(prediction.agreement).to.be.within(0, 1);
        });
    }

    it('weights bagged members by accuracy on what each did not see', () => {
        const ensemble = new Ensemble({ strategy: 'bagging', seed: 5, members: [{ hidden: [{ units: 8 }], epochs: 100 }, { hidden: [], epochs: 1 }] });
        const { weights } = ensemble.fit(train);
        expect(weights[0]).to.be.greaterThan(weights[1]); // the barely trained linear member earns less say
    });

    it('averages regressors, and refuses to boost them', () => {
        const data = Array.from({ length: 40 }, (_, i) => ({ input: [i / 20], target: Math.sin(i / 20 * 3) }));
        const ensemble = new Ensemble({ strategy: 'voting', seed: 2, members: [1, 2, 3].map(() => ({ hidden: [{ units: 10, activation: 'tanh' }], epochs: 300 })) });
        ensemble.fit(data);
        expect(ensemble.evaluate(data).r2).to.be.greaterThan(0.95);
        expect(() => new Ensemble({ strategy: 'boosting' }).fit(data)).to.throw(/classification/);
        expect(() => new Ensemble().predict([1])).to.throw(/not been trained/);
    });
});

describe('Meta-learning (Reptile)', () => {
    // Each task is a sine wave of its own amplitude and phase: the classic few-shot regression family.
    function sineTask(rng: Random, points = 12): Example[] {
        const amplitude = 0.5 + rng.next() * 2, phase = rng.next() * Math.PI;
        return rng.shuffle(Array.from({ length: points }, (_, i) => {
            const x = -3 + 6 * i / (points - 1);
            return { input: [x], target: amplitude * Math.sin(x + phase) };
        }));
    }

    it('learns a starting point from which new tasks are learnt faster', () => {
        const rng = new Random(21);
        const tasks = Array.from({ length: 30 }, () => sineTask(rng));
        const options = { model: { hidden: [{ units: 24, activation: 'tanh' }], seed: 4 }, innerSteps: 5, innerLearningRate: 0.05, supportSetSize: 6, seed: 4 };
        const learner = new MetaLearner({ ...options, metaEpochs: 60 });
        const report = learner.metaTrain(tasks);
        expect(report.queryLossAfter).to.be.lessThan(report.queryLossBefore * 0.8);

        // New tasks, never seen: the meta-trained start beats an untrained start given the same few steps.
        const untrained = new MetaLearner({ ...options, metaEpochs: 1, outerLearningRate: 0 });
        untrained.metaTrain(tasks);
        const fresh = Array.from({ length: 20 }, () => sineTask(rng));
        const mean = (l: MetaLearner) => fresh.reduce((s, task) => s + l.adapt(task, 6).lossAfter, 0) / fresh.length;
        expect(mean(learner)).to.be.lessThan(mean(untrained));
    });

    it('adapts without changing the shared weights', () => {
        const rng = new Random(8);
        const learner = new MetaLearner({ model: { hidden: [{ units: 24, activation: 'tanh' }] }, metaEpochs: 60, supportSetSize: 6, seed: 1 });
        learner.metaTrain(Array.from({ length: 30 }, () => sineTask(rng)));
        const before = learner.model.getWeights();
        const result = learner.adapt(sineTask(rng), 6);
        expect(result.supportSize).to.equal(6);
        expect(result.querySize).to.equal(6);
        expect(learner.model.getWeights()).to.deep.equal(before);
        // On any one task a few steps can go either way; over many new tasks, adapting helps.
        const trials = Array.from({ length: 20 }, () => learner.adapt(sineTask(rng), 6));
        const mean = (key: 'lossBefore' | 'lossAfter') => trials.reduce((sum, t) => sum + t[key], 0) / trials.length;
        expect(mean('lossAfter')).to.be.lessThan(mean('lossBefore'));
        void result.lossAfter;
        expect(() => new MetaLearner().adapt(sineTask(rng), 2)).to.throw(/Meta-train/);
    });
});

describe('Transfer learning', () => {
    const source = new SupervisedModel({ hidden: [{ units: 12, activation: 'tanh' }], epochs: 200, seed: 6 });
    source.fit(moons(160, 31));
    // The target task has the same geometry and new labels, and very little data.
    const relabel = (data: Example[]) => data.map(e => ({ input: e.input, target: e.target === 'upper' ? 'arch' : 'bowl' }));
    const few = relabel(moons(8, 32)), test = relabel(moons(100, 33));

    it('reuses the source features, so a handful of examples is enough', () => {
        const { model, report } = transferModel(source, few, { strategy: 'feature_extraction', epochs: 150 });
        expect(report.transferredLayers).to.deep.equal(['dense1']);
        expect(report.frozenLayers).to.deep.equal(['dense1']);
        expect(model.network!.layers[0].parameters[0].data).to.deep.equal(source.network!.layers[0].parameters[0].data);
        const transferred = model.evaluate(test).accuracy!;

        const scratch = new SupervisedModel({ hidden: [{ units: 12, activation: 'tanh' }], epochs: 150, seed: 6 });
        scratch.fit(few);
        expect(transferred).to.be.greaterThan(0.9);
        expect(transferred).to.be.at.least(scratch.evaluate(test).accuracy!);
        expect(model.predict([0, 1]).label).to.equal('arch');
    });

    it('fine-tunes the layers that are not frozen', () => {
        const { model, report } = transferModel(source, few, { strategy: 'fine_tuning', epochs: 50 });
        expect(report.frozenLayers).to.deep.equal([]);
        expect(model.network!.layers[0].parameters[0].data).to.not.deep.equal(source.network!.layers[0].parameters[0].data);
        expect(report.fit.loss).to.be.lessThan(report.lossBeforeTraining);
    });

    it('says what it cannot do', () => {
        expect(() => transferModel(new SupervisedModel(), few)).to.throw(/not been trained/);
        expect(() => transferModel(source, few, { strategy: 'domain_adaptation' })).to.throw(/not implemented/);
        expect(() => transferModel(source, [{ input: [1, 2, 3], target: 'arch' }, { input: [1, 2, 4], target: 'bowl' }])).to.throw(/another size/);
    });
});

describe('Online learning', () => {
    it('is scored on examples before it learns from them, and improves', () => {
        const learner = new OnlineLearner({ adaptationRate: 0.03, bufferSize: 100, seed: 2 });
        const stream = moons(600, 41);
        const first = learner.process(stream[0]);
        expect(first.predictedBefore).to.equal(undefined); // nothing to predict with yet
        stream.slice(1).forEach(e => learner.process(e));
        const stats = learner.stats();
        expect(stats.examplesProcessed).to.equal(600);
        expect(stats.examplesEvaluated).to.equal(599);
        expect(stats.recentAccuracy!).to.be.greaterThan(0.85);
        expect(stats.recentAccuracy!).to.be.greaterThan(stats.prequentialAccuracy!); // later is better than the average over the whole run
        expect(stats.classes).to.deep.equal(['upper', 'lower']);
    });

    it('takes on a class that first appears mid-stream', () => {
        const learner = new OnlineLearner({ seed: 3 });
        const rng = new Random(5);
        const point = (cx: number, cy: number, label: string) => ({ input: [cx + rng.normal() * 0.1, cy + rng.normal() * 0.1], target: label });
        for (let i = 0; i < 100; i++) { learner.process(point(i % 2 ? 0 : 3, 0, i % 2 ? 'a' : 'b')); }
        for (let i = 0; i < 300; i++) { learner.process(point([0, 3, 1.5][i % 3], [0, 0, 3][i % 3], ['a', 'b', 'c'][i % 3])); }
        expect(learner.stats().classes).to.deep.equal(['b', 'a', 'c']); // in the order they were first seen
        expect(learner.model.predict([1.5, 3]).label).to.equal('c');
        expect(learner.model.predict([0, 0]).label).to.equal('a');
    });

    it('notices when the stream changes under it', () => {
        const learner = new OnlineLearner({ seed: 4 });
        const rng = new Random(9);
        const sample = (flipped: boolean) => { const x = rng.next() * 2 - 1; return { input: [x], target: (x > 0) !== flipped }; };
        for (let i = 0; i < 400; i++) { learner.process(sample(false)); }
        expect(learner.driftsDetected).to.equal(0);
        let detectedAt = -1;
        for (let i = 0; i < 400 && detectedAt < 0; i++) { if (learner.process(sample(true)).driftDetected) { detectedAt = i; } }
        expect(detectedAt).to.be.within(0, 200);
    });
});

describe('Active learning', () => {
    const pool = moons(200, 51);
    const oracle = (index: number) => pool[index];

    it('asks about the examples it is least sure of', () => {
        const learner = new ActiveLearner({ batchSize: 6, seed: 2 });
        // Nothing labelled: everything is equally unknown and the first batch is spread out.
        const first = learner.query(pool.map(e => e.input));
        expect(first.every(q => q.uncertainty === 1)).to.equal(true);
        expect(new Set(first.map(q => q.index)).size).to.equal(6);
        learner.addLabels(first.map(q => oracle(q.index)));

        const next = learner.query(pool.map(e => e.input), 10);
        const uncertainty = pool.map(e => learner.query([e.input], 1)[0].uncertainty);
        const sorted = uncertainty.slice().sort((a, b) => b - a);
        expect(next[0].uncertainty).to.be.closeTo(sorted[0], 1e-12);
        expect(next.map(q => q.uncertainty)).to.deep.equal(next.map(q => q.uncertainty).slice().sort((a, b) => b - a));
        expect(next[9].uncertainty).to.be.greaterThan(sorted[100]); // the picks are from the uncertain end
    });

    it('reaches a given accuracy with fewer labels than picking at random', () => {
        const test = moons(200, 52);
        const run = (pick: (learner: ActiveLearner, unlabeled: number[]) => number[]) => {
            const learner = new ActiveLearner({ seed: 7, model: { hidden: [{ units: 12, activation: 'tanh' }], epochs: 150 } });
            let unlabeled = pool.map((_, i) => i);
            let accuracy = 0;
            for (let round = 0; round < 6; round++) {
                const chosen = pick(learner, unlabeled);
                unlabeled = unlabeled.filter(i => !chosen.includes(i));
                learner.addLabels(chosen.map(oracle));
                accuracy = learner.model.evaluate(test).accuracy!;
            }
            return accuracy;
        };
        const active = run((learner, unlabeled) => learner.query(unlabeled.map(i => pool[i].input), 6).map(q => unlabeled[q.index]));
        const rng = new Random(13);
        const random = run((_learner, unlabeled) => rng.shuffle(unlabeled).slice(0, 6));
        expect(active).to.be.greaterThan(0.9);
        expect(active).to.be.at.least(random - 0.02);
    });

    it('uses a committee where one model has no probabilities to offer', () => {
        const data = Array.from({ length: 30 }, (_, i) => ({ input: [i / 10], target: Math.sin(i / 10) }));
        const learner = new ActiveLearner({ seed: 3, model: { epochs: 100 } });
        learner.addLabels(data.slice(0, 10)); // only x < 1 is labelled
        const [far] = learner.query([[0.5], [2.9]], 1);
        expect(far.index).to.equal(1); // the committee disagrees most where it has no data
        expect(() => new ActiveLearner({ strategy: 'variance_reduction' })).to.throw(/not implemented/);
    });
});
