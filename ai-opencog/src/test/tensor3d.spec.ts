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
import { activation, applyOperation, attention, convolve, fuse, minMax, pool, standardize, Shape3 } from '../common/ml/tensor3d';

const close = (actual: ArrayLike<number>, expected: number[], tolerance = 1e-5) => {
    expect(actual.length).to.equal(expected.length);
    expected.forEach((value, i) => expect(actual[i]).to.be.closeTo(value, tolerance, `element ${i}`));
};

describe('3-D tensor operations', () => {
    const cube: Shape3 = [2, 2, 2];
    const values = [1, 2, 3, 4, 5, 6, 7, 8];

    it('standardises to zero mean and unit variance', () => {
        const out = standardize(values, cube);
        const mean = out.data.reduce((s, v) => s + v, 0) / 8;
        const variance = out.data.reduce((s, v) => s + (v - mean) ** 2, 0) / 8;
        expect(mean).to.be.closeTo(0, 1e-6);
        expect(variance).to.be.closeTo(1, 1e-5);
        // mean 4.5, population std sqrt(5.25)
        expect(out.data[0]).to.be.closeTo((1 - 4.5) / Math.sqrt(5.25), 1e-6);
        expect(out.shape).to.deep.equal(cube);
    });

    it('standardises a constant tensor to zeros', () => {
        close(standardize([3, 3, 3, 3, 3, 3, 3, 3], cube).data, [0, 0, 0, 0, 0, 0, 0, 0]);
    });

    it('rescales to 0..1', () => {
        close(minMax(values, cube).data, values.map(v => (v - 1) / 7));
        close(minMax([2, 2, 2, 2, 2, 2, 2, 2], cube).data, [0, 0, 0, 0, 0, 0, 0, 0]);
    });

    it('applies activations elementwise', () => {
        const data = [-2, -1, 0, 1, 2, 3, -3, 0.5];
        close(activation(data, cube, 'relu').data, [0, 0, 0, 1, 2, 3, 0, 0.5]);
        close(activation(data, cube, 'tanh').data, data.map(Math.tanh));
        close(activation(data, cube, 'Sigmoid').data, data.map(x => 1 / (1 + Math.exp(-x))));
        close(activation(data, cube, 'linear').data, data);
        expect(() => activation(data, cube, 'swish')).to.throw(/Unsupported activation/);
    });

    it('pools a 2x2x2 cube to its maximum or mean', () => {
        const max = pool(values, cube, 2, 'max');
        expect(max.shape).to.deep.equal([1, 1, 1]);
        close(max.data, [8]);
        close(pool(values, cube, 2, 'mean').data, [4.5]);
    });

    it('pools along one axis with an anisotropic window and drops a partial window', () => {
        // shape [1, 2, 5], window [1, 2, 2]: columns (0,1) and (2,3); column 4 is dropped.
        const data = [1, 9, 2, 3, 100, 4, 5, 6, 7, 200];
        const out = pool(data, [1, 2, 5], [1, 2, 2], 'max');
        expect(out.shape).to.deep.equal([1, 1, 2]);
        close(out.data, [9, 7]);
        close(pool(data, [1, 2, 5], [1, 2, 2], 'mean').data, [(1 + 9 + 4 + 5) / 4, (2 + 3 + 6 + 7) / 4]);
    });

    it('convolves with a hand-computed kernel', () => {
        // shape [1, 3, 3], kernel [1, 2, 2] = [1, 0, 0, -1]: each output is top-left minus bottom-right.
        const data = [1, 2, 3, 4, 5, 6, 7, 8, 10];
        const out = convolve(data, [1, 3, 3], [1, 0, 0, -1], [1, 2, 2]);
        expect(out.shape).to.deep.equal([1, 2, 2]);
        close(out.data, [1 - 5, 2 - 6, 4 - 8, 5 - 10]);
    });

    it('uses a box filter when no kernel is given, and rejects a kernel of the wrong size', () => {
        const out = convolve(values, cube, undefined, 2);
        expect(out.shape).to.deep.equal([1, 1, 1]);
        close(out.data, [4.5]);
        expect(() => convolve(values, cube, [1, 2, 3], 2)).to.throw(/kernel of size/);
    });

    it('turns each fibre into a distribution', () => {
        const out = attention(values, cube);
        for (let start = 0; start < 8; start += 2) {
            expect(out.data[start] + out.data[start + 1]).to.be.closeTo(1, 1e-6);
        }
        // softmax([1, 2]) = [1/(1+e), e/(1+e)]
        close(Array.from(out.data.slice(0, 2)), [1 / (1 + Math.E), Math.E / (1 + Math.E)]);
        // A high temperature flattens the distribution.
        expect(attention(values, cube, 100).data[0]).to.be.closeTo(0.5, 0.01);
    });

    it('dispatches named operations and refuses unknown ones', () => {
        close(applyOperation(values, cube, 'normalize3d').data, Array.from(standardize(values, cube).data));
        close(applyOperation(values, cube, 'normalization', { method: 'minmax' }).data, Array.from(minMax(values, cube).data));
        close(applyOperation(values, cube, 'pool3d', { poolSize: 2, type: 'mean' }).data, [4.5]);
        close(applyOperation(values, cube, 'conv3d', { kernelSize: 2 }).data, [4.5]);
        close(applyOperation([-1, 1, -1, 1, -1, 1, -1, 1], cube, 'activation', { function: 'relu' }).data, [0, 1, 0, 1, 0, 1, 0, 1]);
        close(applyOperation(values, cube, 'dropout').data, values);
        expect(() => applyOperation(values, cube, 'fourier')).to.throw(/Unsupported 3D tensor operation 'fourier'/);
    });

    it('rejects data that does not fill the shape', () => {
        expect(() => standardize([1, 2, 3], cube)).to.throw(/holds 8 values; this one has 3/);
    });

    describe('fusion', () => {
        const a = { data: [1, 2, 3, 4], shape: [1, 2, 2] as Shape3 };
        const b = { data: [5, 6, 7, 8], shape: [1, 2, 2] as Shape3 };

        it('concatenates along the first dimension', () => {
            const out = fuse([a, b], 'concatenation');
            expect(out.shape).to.deep.equal([2, 2, 2]);
            close(out.data, [1, 2, 3, 4, 5, 6, 7, 8]);
        });

        it('adds as an elementwise mean', () => {
            const out = fuse([a, b], 'addition');
            close(out.data, [3, 4, 5, 6]);
            expect(out.weights).to.deep.equal([0.5, 0.5]);
        });

        it('weights by signal under attention', () => {
            const out = fuse([a, b], 'attention');
            // mean |a| = 2.5, mean |b| = 6.5: weights softmax([2.5, 6.5])
            const wb = 1 / (1 + Math.exp(-4));
            expect(out.weights![0] + out.weights![1]).to.be.closeTo(1, 1e-9);
            expect(out.weights![1]).to.be.closeTo(wb, 1e-9);
            close(out.data, a.data.map((v, i) => v * (1 - wb) + b.data[i] * wb), 1e-4);
        });

        it('refuses mismatched shapes, unknown strategies and nothing at all', () => {
            const c = { data: [1, 2], shape: [1, 1, 2] as Shape3 };
            expect(() => fuse([a, c], 'concatenation')).to.throw(/other two agree/);
            expect(() => fuse([a, c], 'addition')).to.throw(/same shape/);
            expect(() => fuse([a, b], 'learned')).to.throw(/Unsupported fusion strategy/);
            expect(() => fuse([])).to.throw(/empty/);
        });
    });
});
