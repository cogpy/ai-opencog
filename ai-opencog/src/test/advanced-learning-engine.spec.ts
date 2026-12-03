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
import { Example } from '../common/ml/models';
import { telemetry } from '../common/telemetry';
import { AdvancedLearningEngine, toModelOptions } from '../node/advanced-learning-engine';
import { AdvancedLearningServiceImpl } from '../node/advanced-learning-service';

/** Two well-separated clouds: 'left' around (-2, 0), 'right' around (2, 0). */
function blobs(count: number, seed: number): Example[] {
    const rng = new Random(seed);
    return Array.from({ length: count }, (_, i) => {
        const right = i % 2 === 0;
        return { input: [(right ? 2 : -2) + rng.normal() * 0.4, rng.normal() * 0.4], target: right ? 'right' : 'left' };
    });
}

const NETWORK = { hidden: [8], epochs: 150, seed: 11 };

describe('AdvancedLearningEngine', () => {
    let engine: AdvancedLearningEngine;
    beforeEach(() => {
        engine = new AdvancedLearningEngine();
        telemetry.reset();
    });

    it('creates a model that claims nothing before it is trained', () => {
        const model = engine.create('deep_neural_network', NETWORK);
        expect(model.status).to.equal('initialized');
        expect(model.accuracy).to.equal(undefined);
        expect(model.performance.trainingAccuracy).to.equal(0);
        expect(model.metadata.parameters).to.equal(0);
        expect(engine.has(model.id)).to.equal(true);
        expect(engine.get(model.id)).to.equal(model);
        expect(() => engine.predict(model.id, [0, 0])).to.throw(/has not been trained/);
        expect(() => engine.evaluate(model.id, blobs(4, 1))).to.throw(/has not been trained/);
    });

    it('trains a network on separable data, predicts and generalises', () => {
        const model = engine.create('deep_neural_network', NETWORK);
        const result = engine.train(model.id, blobs(80, 1));
        expect(result.success).to.equal(true);
        expect(result.metrics.accuracy).to.be.greaterThan(0.97);
        expect(result.metrics.loss).to.be.lessThan(result.metrics.initialLoss);
        expect(result.metadata!.labels).to.have.members(['left', 'right']);

        const held = engine.evaluate(model.id, blobs(60, 2));
        expect(held.metrics.accuracy).to.be.greaterThan(0.97);

        const right = engine.predict(model.id, [2.2, 0.1]).predictions![0];
        const left = engine.predict(model.id, [-1.9, -0.2]).predictions![0];
        expect(right.label).to.equal('right');
        expect(left.label).to.equal('left');
        expect(right.confidence).to.be.greaterThan(0.9);
        expect(right.probabilities.reduce((s: number, p: number) => s + p, 0)).to.be.closeTo(1, 1e-9);

        const record = engine.get(model.id)!;
        expect(record.status).to.equal('trained');
        expect(record.accuracy).to.equal(held.metrics.accuracy);
        expect(record.performance.trainingAccuracy).to.equal(result.metrics.accuracy);
        expect(record.performance.validationAccuracy).to.equal(held.metrics.accuracy);
        // 2 inputs -> 8 hidden -> 2 classes: (2*8 + 8) + (8*2 + 2) weights
        expect(record.metadata.parameters).to.equal(42);
        expect(record.metadata.memoryUsage).to.equal(42 * 8);
        expect(record.metadata.datasetSize).to.equal(80);
    });

    it('gives the same result for the same seed', () => {
        const run = () => {
            const e = new AdvancedLearningEngine();
            const m = e.create('deep_neural_network', NETWORK);
            e.train(m.id, blobs(40, 3));
            return e.predict(m.id, [0.3, 0.1]).predictions![0].probabilities;
        };
        expect(run()).to.deep.equal(run());
    });

    it('reports what it trained to telemetry', () => {
        const model = engine.create('deep_neural_network', NETWORK);
        const result = engine.train(model.id, blobs(40, 1));
        const stats = telemetry.learningStats('deep_neural_network');
        expect(stats.runs).to.equal(1);
        expect(stats.sampleSize).to.equal(40);
        expect(stats.accuracy).to.equal(result.metrics.accuracy);
        expect(stats.convergenceRate).to.be.greaterThan(0.5);
    });

    it('updates a trained model with more data and bumps its version', () => {
        const model = engine.create('deep_neural_network', NETWORK);
        engine.train(model.id, blobs(40, 1));
        const result = engine.update(model.id, blobs(40, 4));
        expect(result.metrics.accuracy).to.be.greaterThan(0.97);
        expect(engine.get(model.id)!.version).to.equal(2);
        expect(engine.get(model.id)!.metadata.datasetSize).to.equal(80);
    });

    it('learns a regression and reports r2', () => {
        const data = Array.from({ length: 50 }, (_, i) => ({ input: [i / 25 - 1], target: 3 * (i / 25 - 1) + 1 }));
        const model = engine.create('deep_neural_network', { hidden: [8], epochs: 400, seed: 2 });
        const result = engine.train(model.id, data);
        expect(result.metrics.task).to.equal('regression');
        expect(result.metrics.r2).to.be.greaterThan(0.98);
        const value = engine.predict(model.id, [0.5]).predictions![0].value as number;
        expect(value).to.be.closeTo(2.5, 0.3);
    });

    it('learns online, scoring each example before learning from it', () => {
        const model = engine.create('online_learning', { seed: 5 });
        let last;
        for (const example of blobs(200, 6)) {
            last = engine.onlineUpdate(model.id, example);
        }
        const stats = engine.onlineStats(model.id);
        expect(stats.examplesProcessed).to.equal(200);
        expect(stats.classes).to.have.members(['left', 'right']);
        expect(stats.prequentialAccuracy).to.be.greaterThan(0.8);
        expect(stats.recentAccuracy).to.be.greaterThan(0.9);
        expect(last!.metrics.examplesProcessed).to.equal(200);
        expect(last!.metrics.accuracy).to.equal(stats.prequentialAccuracy);
        expect(engine.predict(model.id, [2, 0]).predictions![0].label).to.equal('right');
        // train() on an online model is the same stream.
        engine.train(model.id, blobs(10, 7));
        expect(engine.onlineStats(model.id).examplesProcessed).to.equal(210);
    });

    it('asks for the labels of the points it is least sure of', () => {
        const model = engine.create('active_learning', { model: { hidden: [8], epochs: 200 }, seed: 3, batchSize: 2 });
        engine.addLabels(model.id, blobs(40, 8));
        const pool = [[2.5, 0], [-2.5, 0], [0.05, 0], [3, 0.2], [-0.05, 0.1], [-3, -0.2]];
        const queries = engine.query(model.id, pool);
        expect(queries).to.have.length(2);
        // The two points on the boundary between the clouds are the uncertain ones.
        expect(queries.map(q => q.index).sort()).to.deep.equal([2, 4]);
        expect(queries[0].uncertainty).to.be.at.least(queries[1].uncertainty);
        const all = engine.query(model.id, pool, 6);
        const byIndex = new Map(all.map(q => [q.index, q.uncertainty]));
        expect(byIndex.get(2)).to.be.greaterThan(byIndex.get(0)! * 2);
        expect(byIndex.get(4)).to.be.greaterThan(byIndex.get(5)! * 2);
    });

    it('trains an ensemble and a transfer model from a trained source', () => {
        const ensemble = engine.create('ensemble_learning', { strategy: 'bagging', ensembleSize: 3, seed: 4 });
        const fitted = engine.train(ensemble.id, blobs(60, 1));
        expect(fitted.metrics.accuracy).to.be.greaterThan(0.95);
        expect(fitted.metrics.members).to.equal(3);
        expect(engine.get(ensemble.id)!.metadata.ensembleSize).to.equal(3);

        const source = engine.create('deep_neural_network', NETWORK);
        engine.train(source.id, blobs(60, 1));
        const transfer = engine.create('transfer_learning', { sourceModel: source.id, transferStrategy: 'fine_tuning', epochs: 50 });
        const moved = engine.train(transfer.id, blobs(20, 9));
        expect(moved.metrics.accuracy).to.be.greaterThan(0.95);
        expect(([] as string[]).concat(moved.metrics.transferredLayers as any)).to.include('dense1');

        const orphan = engine.create('transfer_learning', { sourceModel: 'nope' });
        expect(() => engine.train(orphan.id, blobs(10, 1))).to.throw(/needs a trained source model/);
    });

    it('refuses unknown models, wrong kinds and unimplemented types', () => {
        expect(() => engine.train('missing', [])).to.throw('Model not found: missing');
        expect(() => engine.predict('missing', [1])).to.throw('Model not found: missing');
        expect(() => engine.create('quantum_learning' as any, {})).to.throw(/is not implemented/);
        const network = engine.create('deep_neural_network', NETWORK);
        expect(() => engine.onlineUpdate(network.id, blobs(1, 1)[0])).to.throw(/not a online one/);
        expect(() => engine.query(network.id, [[0, 0]])).to.throw(/not a active one/);
    });

    it('lists, counts and deletes models; averages only measured ones', () => {
        const a = engine.create('deep_neural_network', NETWORK);
        const b = engine.create('deep_neural_network', NETWORK);
        engine.create('online_learning', {});
        const trained = engine.train(a.id, blobs(40, 1));
        const stats = engine.stats();
        expect(stats.totalModels).to.equal(3);
        expect(stats.typeDistribution).to.deep.equal({ deep_neural_network: 2, online_learning: 1 });
        // b is untrained: it does not drag the average down.
        expect(stats.averageAccuracy).to.deep.equal({ deep_neural_network: trained.metrics.accuracy });
        expect(stats.memoryUsage).to.equal(42 * 8);
        expect(engine.list('online_learning')).to.have.length(1);
        expect(engine.delete(b.id)).to.equal(true);
        expect(engine.delete(b.id)).to.equal(false);
        expect(engine.list()).to.have.length(2);
    });

    it('reads a Keras-style layer list and says what it could not honour', () => {
        const { options, notes } = toModelOptions({
            type: 'lstm',
            layers: [{ type: 'lstm', units: 12 }, { type: 'dense', units: 16, activation: 'tanh' }, { type: 'batch_norm' }, { type: 'dense', units: 3 }],
            optimizer: { type: 'rmsprop', learningRate: 0.01 },
            epochs: 7
        });
        expect(options.architecture).to.equal('rnn');
        expect(options.recurrentUnits).to.equal(12);
        // The last dense layer is the output layer, sized from the data.
        expect(options.hidden).to.deep.equal([{ units: 16, activation: 'tanh' }]);
        expect(options.epochs).to.equal(7);
        expect(options.optimizer).to.deep.include({ type: 'adam', learningRate: 0.01 });
        expect(notes.some(n => /Elman/.test(n))).to.equal(true);
        expect(notes.some(n => /'batch_norm' layer is not implemented/.test(n))).to.equal(true);
        expect(notes.some(n => /'rmsprop' optimizer is not implemented/.test(n))).to.equal(true);
    });
});

describe('AdvancedLearningServiceImpl', () => {
    it('hands every call to the engine and reports measured figures', async () => {
        const service = new AdvancedLearningServiceImpl();
        const model = await service.createAdvancedModel('deep_neural_network', NETWORK);
        expect((await service.getStats()).averagePerformance).to.deep.equal({});

        const trained = await service.trainAdvancedModel(model.id, blobs(60, 1) as any);
        expect(trained.metrics.accuracy).to.be.greaterThan(0.97);
        const evaluated = await service.evaluateModel(model.id, blobs(40, 2) as any);
        expect(evaluated.metrics.accuracy).to.be.greaterThan(0.97);
        expect((await service.predict(model.id, [-2, 0])).predictions![0].label).to.equal('left');
        expect((await service.updateModel(model.id, blobs(20, 3) as any)).success).to.equal(true);

        const info = await service.getModelInfo(model.id);
        expect(info!.version).to.equal(2);
        const stats = await service.getStats();
        expect(stats.totalModels).to.equal(1);
        expect(stats.averagePerformance).to.deep.equal({ deep_neural_network: info!.accuracy });
        expect(stats.memoryUsage).to.equal(42 * 8);
        expect(await service.listModels('online_learning')).to.deep.equal([]);
        expect(await service.deleteModel(model.id)).to.equal(true);
        expect(await service.getModelInfo(model.id)).to.equal(undefined);

        let error: Error | undefined;
        try { await service.trainAdvancedModel('gone', []); } catch (e) { error = e as Error; }
        expect(error?.message).to.equal('Model not found: gone');
    });
});
