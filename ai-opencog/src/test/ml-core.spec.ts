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
import { Matrix, Optimizer, Random, softmax } from '../common/ml/autograd';
import { Architecture, Network, SupervisedModel, TargetEncoder, toVector, classificationMetrics } from '../common/ml/models';

/**
 * The gradient autodiff reports for every parameter, against the slope measured
 * by nudging that parameter. If these agree, training is real.
 */
function maxGradientError(parameters: Matrix[], loss: () => Matrix): number {
    loss().backward();
    const analytic = parameters.map(p => Float64Array.from(p.grad));
    let worst = 0;
    const h = 1e-5;
    parameters.forEach((p, k) => {
        for (let i = 0; i < p.size; i++) {
            const original = p.data[i];
            p.data[i] = original + h;
            const up = loss().value;
            p.data[i] = original - h;
            const down = loss().value;
            p.data[i] = original;
            const numeric = (up - down) / (2 * h);
            worst = Math.max(worst, Math.abs(numeric - analytic[k][i]) / Math.max(1, Math.abs(numeric), Math.abs(analytic[k][i])));
        }
    });
    return worst;
}

describe('Automatic differentiation', () => {
    const rng = new Random(7);
    const random = (rows: number, cols: number) => Matrix.parameter(rows, cols, () => rng.normal() * 0.5);

    it('matches finite differences through every operation', () => {
        const a = random(3, 4), b = random(4, 2), bias = random(1, 2), c = random(3, 2);
        const loss = () => {
            const h = a.matmul(b).add(bias).tanh();
            const s = h.add(c.sigmoid()).scale(1.7).transpose().transpose();
            const picked = s.gather([0, 3, 5, 1], 2, 2).softmaxRows();
            const stacked = Matrix.stackRows([s.rowAt(0), s.meanRows(), picked.meanRows()]);
            return Matrix.sum([stacked.relu().meanSquaredError(Matrix.from([[0.1, 0.2], [0.3, 0.4], [0.5, 0.6]])), s.softmaxCrossEntropy([0, 1, 1])]);
        };
        expect(maxGradientError([a, b, bias, c], loss)).to.be.lessThan(1e-6);
    });

    for (const [architecture, shape] of [['feedforward', [6]], ['cnn', [3, 4, 1]], ['rnn', [3, 2]], ['transformer', [3, 2]]] as Array<[Architecture, number[]]>) {
        it(`gives exact gradients for the ${architecture} network`, () => {
            const network = new Network(architecture, shape, [{ units: 4, activation: 'tanh' }], 3,
                { seed: 3, filters: 3, kernel: [2, 2], recurrentUnits: 4, modelDim: 4 });
            const inputs = [0, 1].map(() => Array.from({ length: shape.reduce((x, y) => x * y, 1) }, () => rng.normal()));
            // The convolution's ReLU has a kink; tanh-free paths are checked away from it by construction of random inputs.
            expect(maxGradientError(network.parameters, () => network.forward(inputs).softmaxCrossEntropy([2, 0]))).to.be.lessThan(1e-5);
        });
    }

    it('keeps cross-entropy finite for extreme logits', () => {
        const loss = Matrix.from([[1000, -1000], [-1000, 1000]]).softmaxCrossEntropy([1, 1]);
        expect(Number.isFinite(loss.value)).to.equal(true);
        expect(softmax([1000, 1000]).map(p => Math.round(p * 100) / 100)).to.deep.equal([0.5, 0.5]);
    });

    it('does not move a frozen parameter', () => {
        const w = Matrix.parameter(1, 2, () => 1), frozen = Matrix.parameter(1, 2, () => 1);
        frozen.frozen = true;
        const optimizer = new Optimizer([w, frozen], { type: 'sgd', learningRate: 0.1 });
        w.add(frozen).meanSquaredError(Matrix.from([[0, 0]])).backward();
        optimizer.update();
        expect(Array.from(frozen.data)).to.deep.equal([1, 1]);
        expect(w.data[0]).to.be.lessThan(1);
    });

    it('is reproducible from a seed', () => {
        const a = new Random(5), b = new Random(5);
        expect([a.next(), a.next(), a.normal()]).to.deep.equal([b.next(), b.next(), b.normal()]);
        expect(new Random(6).next()).to.not.equal(new Random(5).next());
    });
});

describe('Supervised models', () => {
    const xor = [[0, 0, 0], [0, 1, 1], [1, 0, 1], [1, 1, 0]].map(([a, b, y]) => ({ input: [a, b], target: y }));

    it('learns XOR, which no linear model can', () => {
        const model = new SupervisedModel({ hidden: [{ units: 8, activation: 'tanh' }], epochs: 400, batchSize: 4, seed: 1 });
        const report = model.fit(xor);
        expect(report.loss).to.be.lessThan(report.initialLoss / 10);
        const metrics = model.evaluate(xor);
        expect(metrics.accuracy).to.equal(1);
        expect(metrics.f1Score).to.equal(1);
        expect(model.predict([1, 0]).label).to.equal(1);
        expect(model.predict([1, 1]).confidence).to.be.greaterThan(0.9);
    });

    it('trains the same model twice from the same seed and data', () => {
        const train = () => { const m = new SupervisedModel({ epochs: 30, seed: 9 }); m.fit(xor); return m.getWeights(); };
        expect(train()).to.deep.equal(train());
    });

    it('fits a regression and reports its error honestly', () => {
        const data = Array.from({ length: 40 }, (_, i) => ({ input: [i / 10], target: 3 * (i / 10) - 2 }));
        const model = new SupervisedModel({ hidden: [], epochs: 600, optimizer: { learningRate: 0.05 }, seed: 2 });
        model.fit(data);
        const metrics = model.evaluate(data);
        expect(metrics.task).to.equal('regression');
        expect(metrics.r2).to.be.greaterThan(0.999);
        expect(model.predict([2]).value as number).to.be.closeTo(4, 0.05);
        expect(metrics.accuracy).to.equal(undefined);
    });

    it('learns what each architecture is for', () => {
        const rng = new Random(11);
        // rnn / transformer: is the first element of the sequence larger than the last?
        const sequences = Array.from({ length: 60 }, () => {
            const s = Array.from({ length: 4 }, () => rng.next());
            return { input: { data: s, shape: [4, 1] }, target: s[0] > s[3] ? 'first' : 'last' };
        });
        for (const architecture of ['rnn', 'transformer'] as Architecture[]) {
            const model = new SupervisedModel({ architecture, epochs: 250, seed: 4, optimizer: { learningRate: 0.02 } });
            model.fit(sequences);
            expect(model.evaluate(sequences).accuracy, architecture).to.be.greaterThan(0.9);
            expect(model.predict({ data: [0.9, 0.5, 0.5, 0.1], shape: [4, 1] }).label, architecture).to.equal('first');
        }
        // cnn: does the 4x4 image contain a bright 2x2 block anywhere?
        const images = Array.from({ length: 80 }, (_, n) => {
            const pixels = Array.from({ length: 16 }, () => rng.next() * 0.2);
            const has = n % 2 === 0;
            if (has) {
                const y = rng.integer(3), x = rng.integer(3);
                for (const [dy, dx] of [[0, 0], [0, 1], [1, 0], [1, 1]]) { pixels[(y + dy) * 4 + x + dx] = 1; }
            }
            return { input: { data: pixels, shape: [4, 4, 1] }, target: has };
        });
        const cnn = new SupervisedModel({ architecture: 'cnn', kernel: [2, 2], filters: 4, epochs: 300, seed: 5, optimizer: { learningRate: 0.02 } });
        cnn.fit(images);
        expect(cnn.evaluate(images).accuracy).to.be.greaterThan(0.95);
    });

    it('reads inputs and targets in the forms callers use', () => {
        expect(toVector({ data: new Float32Array([1, 2]), shape: [1, 1, 2] })).to.deep.equal([1, 2]);
        expect(toVector([[1, 2], [3]])).to.deep.equal([1, 2, 3]);
        expect(toVector({ b: 2, a: 1, note: 'x' })).to.deep.equal([1, 2]);
        expect(() => toVector('text')).to.throw(/numeric input/);
        expect(new TargetEncoder(['cat', 'dog', 'cat']).labels).to.deep.equal(['cat', 'dog']);
        expect(new TargetEncoder([[0, 1, 0], [1, 0, 0]]).task).to.equal('classification');
        expect(new TargetEncoder([0.5, 1.5]).task).to.equal('regression');
        expect(() => new TargetEncoder([1, undefined])).to.throw(/needs a target/);
    });

    it('computes precision, recall and F1 from the confusion matrix', () => {
        const m = classificationMetrics([0, 0, 1, 1, 1], [0, 1, 1, 1, 0], 2);
        expect(m.confusionMatrix).to.deep.equal([[1, 1], [1, 2]]);
        expect(m.accuracy).to.equal(0.6);
        expect(m.precision).to.be.closeTo((1 / 2 + 2 / 3) / 2, 1e-12);
        expect(m.recall).to.be.closeTo((1 / 2 + 2 / 3) / 2, 1e-12);
    });

    it('refuses to predict before it has learnt anything, and inputs of the wrong size after', () => {
        const model = new SupervisedModel({ epochs: 5 });
        expect(() => model.predict([1, 2])).to.throw(/not been trained/);
        model.fit(xor);
        expect(() => model.predict([1, 2, 3])).to.throw(/takes 2 input values/);
        expect(() => model.evaluate([{ input: [0, 0], target: 7 }])).to.throw(/not one of the classes/);
    });
});
