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

/**
 * Reverse-mode automatic differentiation over dense matrices.
 *
 * Every learning algorithm in this extension is built on this file: a model is
 * a forward computation written with the operations below, and `backward()`
 * gives the exact gradient of its loss with respect to every parameter. There
 * is no numerical approximation here and nothing is simulated; the gradients
 * are checked against finite differences in the tests.
 *
 * It is written for small models (thousands of parameters), in plain
 * TypeScript with no native dependency, so it runs in the backend and in a
 * browser alike.
 */
export class Matrix {

    readonly data: Float64Array;
    /** d(loss)/d(this), filled in by `backward()`. */
    grad: Float64Array;
    /** Parameters are what an optimizer updates; constants and intermediates are not. */
    isParameter = false;
    /** A frozen parameter keeps its value: the optimizer skips it. */
    frozen = false;

    private parents: Matrix[] = [];
    private backwardStep: (() => void) | undefined;

    constructor(readonly rows: number, readonly cols: number, data?: ArrayLike<number>) {
        if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 0 || cols < 0) {
            throw new Error(`Invalid matrix shape ${rows}x${cols}`);
        }
        this.data = new Float64Array(rows * cols);
        if (data) {
            if (data.length !== rows * cols) {
                throw new Error(`Expected ${rows * cols} values for a ${rows}x${cols} matrix, got ${data.length}`);
            }
            this.data.set(data as ArrayLike<number>);
        }
        this.grad = new Float64Array(rows * cols);
    }

    static from(values: number[][]): Matrix {
        const rows = values.length;
        const cols = rows ? values[0].length : 0;
        const m = new Matrix(rows, cols);
        for (let r = 0; r < rows; r++) {
            if (values[r].length !== cols) {
                throw new Error('Ragged rows cannot form a matrix');
            }
            m.data.set(values[r], r * cols);
        }
        return m;
    }

    static row(values: ArrayLike<number>): Matrix {
        return new Matrix(1, values.length, values);
    }

    static scalar(value: number): Matrix {
        return new Matrix(1, 1, [value]);
    }

    /** A trainable matrix with the given initial values. */
    static parameter(rows: number, cols: number, init: (index: number) => number): Matrix {
        const m = new Matrix(rows, cols);
        for (let i = 0; i < m.data.length; i++) {
            m.data[i] = init(i);
        }
        m.isParameter = true;
        return m;
    }

    get size(): number {
        return this.data.length;
    }

    get value(): number {
        if (this.size !== 1) {
            throw new Error(`value is for a 1x1 matrix; this one is ${this.rows}x${this.cols}`);
        }
        return this.data[0];
    }

    toRows(): number[][] {
        const out: number[][] = [];
        for (let r = 0; r < this.rows; r++) {
            out.push(Array.from(this.data.subarray(r * this.cols, (r + 1) * this.cols)));
        }
        return out;
    }

    private static result(rows: number, cols: number, parents: Matrix[]): Matrix {
        const out = new Matrix(rows, cols);
        out.parents = parents;
        return out;
    }

    // ----- linear algebra ---------------------------------------------------

    matmul(other: Matrix): Matrix {
        if (this.cols !== other.rows) {
            throw new Error(`Cannot multiply ${this.rows}x${this.cols} by ${other.rows}x${other.cols}`);
        }
        const a = this, b = other, n = a.rows, k = a.cols, m = b.cols;
        const out = Matrix.result(n, m, [a, b]);
        for (let i = 0; i < n; i++) {
            for (let p = 0; p < k; p++) {
                const av = a.data[i * k + p];
                if (av === 0) { continue; }
                for (let j = 0; j < m; j++) {
                    out.data[i * m + j] += av * b.data[p * m + j];
                }
            }
        }
        out.backwardStep = () => {
            for (let i = 0; i < n; i++) {
                for (let j = 0; j < m; j++) {
                    const g = out.grad[i * m + j];
                    if (g === 0) { continue; }
                    for (let p = 0; p < k; p++) {
                        a.grad[i * k + p] += g * b.data[p * m + j];
                        b.grad[p * m + j] += g * a.data[i * k + p];
                    }
                }
            }
        };
        return out;
    }

    /** Elementwise sum. `other` may also be a single row, added to every row. */
    add(other: Matrix): Matrix {
        const a = this, b = other;
        const broadcast = b.rows === 1 && a.rows !== 1 && b.cols === a.cols;
        if (!broadcast && (a.rows !== b.rows || a.cols !== b.cols)) {
            throw new Error(`Cannot add ${a.rows}x${a.cols} and ${b.rows}x${b.cols}`);
        }
        const out = Matrix.result(a.rows, a.cols, [a, b]);
        for (let i = 0; i < out.size; i++) {
            out.data[i] = a.data[i] + b.data[broadcast ? i % a.cols : i];
        }
        out.backwardStep = () => {
            for (let i = 0; i < out.size; i++) {
                a.grad[i] += out.grad[i];
                b.grad[broadcast ? i % a.cols : i] += out.grad[i];
            }
        };
        return out;
    }

    scale(factor: number): Matrix {
        const a = this;
        const out = Matrix.result(a.rows, a.cols, [a]);
        for (let i = 0; i < out.size; i++) {
            out.data[i] = a.data[i] * factor;
        }
        out.backwardStep = () => {
            for (let i = 0; i < out.size; i++) {
                a.grad[i] += out.grad[i] * factor;
            }
        };
        return out;
    }

    transpose(): Matrix {
        const a = this;
        const out = Matrix.result(a.cols, a.rows, [a]);
        for (let r = 0; r < a.rows; r++) {
            for (let c = 0; c < a.cols; c++) {
                out.data[c * a.rows + r] = a.data[r * a.cols + c];
            }
        }
        out.backwardStep = () => {
            for (let r = 0; r < a.rows; r++) {
                for (let c = 0; c < a.cols; c++) {
                    a.grad[r * a.cols + c] += out.grad[c * a.rows + r];
                }
            }
        };
        return out;
    }

    // ----- elementwise non-linearities ---------------------------------------

    private map(f: (x: number) => number, derivative: (x: number, y: number) => number): Matrix {
        const a = this;
        const out = Matrix.result(a.rows, a.cols, [a]);
        for (let i = 0; i < out.size; i++) {
            out.data[i] = f(a.data[i]);
        }
        out.backwardStep = () => {
            for (let i = 0; i < out.size; i++) {
                a.grad[i] += out.grad[i] * derivative(a.data[i], out.data[i]);
            }
        };
        return out;
    }

    relu(): Matrix {
        return this.map(x => x > 0 ? x : 0, x => x > 0 ? 1 : 0);
    }

    tanh(): Matrix {
        return this.map(Math.tanh, (_x, y) => 1 - y * y);
    }

    sigmoid(): Matrix {
        return this.map(x => x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x)), (_x, y) => y * (1 - y));
    }

    activate(name: string | undefined): Matrix {
        switch ((name || 'linear').toLowerCase()) {
            case 'relu': return this.relu();
            case 'tanh': return this.tanh();
            case 'sigmoid': return this.sigmoid();
            case 'linear': case 'none': case 'softmax': return this; // softmax belongs to the loss
            default: throw new Error(`Unsupported activation '${name}'`);
        }
    }

    // ----- shape operations ----------------------------------------------------

    /**
     * Pick elements by flat index into a new matrix of the given shape. This is
     * how a convolution reads its patches and how a sequence model reads one
     * time step; gradients flow back to wherever each element came from.
     */
    gather(indices: ArrayLike<number>, rows: number, cols: number): Matrix {
        if (indices.length !== rows * cols) {
            throw new Error(`gather needs ${rows * cols} indices, got ${indices.length}`);
        }
        const a = this;
        const out = Matrix.result(rows, cols, [a]);
        for (let i = 0; i < out.size; i++) {
            const index = indices[i];
            if (index < 0 || index >= a.size) {
                throw new Error(`gather index ${index} is outside a matrix of ${a.size} elements`);
            }
            out.data[i] = a.data[index];
        }
        out.backwardStep = () => {
            for (let i = 0; i < out.size; i++) {
                a.grad[indices[i]] += out.grad[i];
            }
        };
        return out;
    }

    rowAt(index: number): Matrix {
        const indices = new Int32Array(this.cols);
        for (let c = 0; c < this.cols; c++) {
            indices[c] = index * this.cols + c;
        }
        return this.gather(indices, 1, this.cols);
    }

    /** The mean of the rows: an m x n matrix becomes 1 x n. */
    meanRows(): Matrix {
        const a = this;
        const out = Matrix.result(1, a.cols, [a]);
        for (let r = 0; r < a.rows; r++) {
            for (let c = 0; c < a.cols; c++) {
                out.data[c] += a.data[r * a.cols + c] / a.rows;
            }
        }
        out.backwardStep = () => {
            for (let r = 0; r < a.rows; r++) {
                for (let c = 0; c < a.cols; c++) {
                    a.grad[r * a.cols + c] += out.grad[c] / a.rows;
                }
            }
        };
        return out;
    }

    /** Softmax of each row, as a differentiable operation (used by attention). */
    softmaxRows(): Matrix {
        const a = this;
        const out = Matrix.result(a.rows, a.cols, [a]);
        for (let r = 0; r < a.rows; r++) {
            softmaxInto(a.data, r * a.cols, a.cols, out.data);
        }
        out.backwardStep = () => {
            for (let r = 0; r < a.rows; r++) {
                const base = r * a.cols;
                let dot = 0;
                for (let c = 0; c < a.cols; c++) {
                    dot += out.grad[base + c] * out.data[base + c];
                }
                for (let c = 0; c < a.cols; c++) {
                    a.grad[base + c] += out.data[base + c] * (out.grad[base + c] - dot);
                }
            }
        };
        return out;
    }

    /** Stack 1 x n rows into an m x n matrix. */
    static stackRows(rows: Matrix[]): Matrix {
        if (rows.length === 0) {
            throw new Error('Nothing to stack');
        }
        const cols = rows[0].cols;
        const out = Matrix.result(rows.length, cols, rows);
        rows.forEach((row, r) => {
            if (row.rows !== 1 || row.cols !== cols) {
                throw new Error('stackRows needs 1 x n rows of one width');
            }
            out.data.set(row.data, r * cols);
        });
        out.backwardStep = () => {
            rows.forEach((row, r) => {
                for (let c = 0; c < cols; c++) {
                    row.grad[c] += out.grad[r * cols + c];
                }
            });
        };
        return out;
    }

    // ----- losses ----------------------------------------------------------------

    /**
     * Mean cross-entropy of each row's softmax against a class index. Softmax and
     * the logarithm are combined, which keeps the result finite for any logits.
     */
    softmaxCrossEntropy(targets: ArrayLike<number>): Matrix {
        const a = this;
        if (targets.length !== a.rows) {
            throw new Error(`${a.rows} rows of logits but ${targets.length} targets`);
        }
        const probabilities = new Float64Array(a.size);
        const out = Matrix.result(1, 1, [a]);
        for (let r = 0; r < a.rows; r++) {
            softmaxInto(a.data, r * a.cols, a.cols, probabilities);
            const target = targets[r];
            if (!Number.isInteger(target) || target < 0 || target >= a.cols) {
                throw new Error(`Target class ${target} is outside 0..${a.cols - 1}`);
            }
            out.data[0] -= Math.log(Math.max(probabilities[r * a.cols + target], 1e-300)) / a.rows;
        }
        out.backwardStep = () => {
            const g = out.grad[0] / a.rows;
            for (let r = 0; r < a.rows; r++) {
                for (let c = 0; c < a.cols; c++) {
                    a.grad[r * a.cols + c] += g * (probabilities[r * a.cols + c] - (c === targets[r] ? 1 : 0));
                }
            }
        };
        return out;
    }

    /** Mean squared error against a constant target of the same shape. */
    meanSquaredError(target: Matrix): Matrix {
        const a = this;
        if (a.rows !== target.rows || a.cols !== target.cols) {
            throw new Error(`Prediction is ${a.rows}x${a.cols} but the target is ${target.rows}x${target.cols}`);
        }
        const out = Matrix.result(1, 1, [a]);
        for (let i = 0; i < a.size; i++) {
            const d = a.data[i] - target.data[i];
            out.data[0] += d * d / a.size;
        }
        out.backwardStep = () => {
            for (let i = 0; i < a.size; i++) {
                a.grad[i] += out.grad[0] * 2 * (a.data[i] - target.data[i]) / a.size;
            }
        };
        return out;
    }

    /** The sum of several 1 x 1 losses. */
    static sum(values: Matrix[]): Matrix {
        const out = Matrix.result(1, 1, values);
        for (const v of values) {
            out.data[0] += v.value;
        }
        out.backwardStep = () => {
            for (const v of values) {
                v.grad[0] += out.grad[0];
            }
        };
        return out;
    }

    // ----- differentiation ----------------------------------------------------------

    /**
     * Fill in `grad` for everything this 1 x 1 value was computed from.
     * Gradients of earlier calls are cleared first.
     */
    backward(): void {
        if (this.size !== 1) {
            throw new Error('backward() starts from a 1x1 loss');
        }
        const order: Matrix[] = [];
        const seen = new Set<Matrix>();
        // Iterative post-order walk: a long recurrent chain would overflow the call stack.
        const stack: Array<[Matrix, number]> = [[this, 0]];
        seen.add(this);
        while (stack.length) {
            const top = stack[stack.length - 1];
            const [node, next] = top;
            if (next < node.parents.length) {
                top[1]++;
                const parent = node.parents[next];
                if (!seen.has(parent)) {
                    seen.add(parent);
                    stack.push([parent, 0]);
                }
            } else {
                order.push(node);
                stack.pop();
            }
        }
        for (const node of order) {
            node.grad.fill(0);
        }
        this.grad[0] = 1;
        for (let i = order.length - 1; i >= 0; i--) {
            order[i].backwardStep?.();
        }
    }
}

/** Softmax of `length` values starting at `offset`, written to the same place in `out`. */
export function softmaxInto(values: ArrayLike<number>, offset: number, length: number, out: Float64Array): void {
    let max = -Infinity;
    for (let i = 0; i < length; i++) {
        max = Math.max(max, values[offset + i]);
    }
    let sum = 0;
    for (let i = 0; i < length; i++) {
        const e = Math.exp(values[offset + i] - max);
        out[offset + i] = e;
        sum += e;
    }
    for (let i = 0; i < length; i++) {
        out[offset + i] /= sum;
    }
}

export function softmax(values: ArrayLike<number>): number[] {
    const out = new Float64Array(values.length);
    softmaxInto(values, 0, values.length, out);
    return Array.from(out);
}

/**
 * A small seeded generator (mulberry32). Weight initialisation, shuffling and
 * bootstrap sampling all draw from one of these, so training a model twice
 * with the same seed and data gives the same model.
 */
export class Random {
    private state: number;

    constructor(seed = 42) {
        this.state = seed >>> 0;
    }

    /** Uniform in [0, 1). */
    next(): number {
        this.state = (this.state + 0x6D2B79F5) >>> 0;
        let t = this.state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    /** Standard normal, by Box-Muller. */
    normal(): number {
        const u = Math.max(this.next(), 1e-12);
        return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.next());
    }

    integer(exclusiveMax: number): number {
        return Math.floor(this.next() * exclusiveMax);
    }

    shuffle<T>(items: T[]): T[] {
        const out = items.slice();
        for (let i = out.length - 1; i > 0; i--) {
            const j = this.integer(i + 1);
            [out[i], out[j]] = [out[j], out[i]];
        }
        return out;
    }
}

export interface OptimizerOptions {
    type?: string;
    learningRate?: number;
    momentum?: number;
    beta1?: number;
    beta2?: number;
    epsilon?: number;
    clipNorm?: number;
    /** L2 weight decay, applied to the gradient. */
    weightDecay?: number;
}

/** Adam or SGD (with momentum) over a fixed list of parameters. */
export class Optimizer {
    learningRate: number;
    private readonly kind: 'adam' | 'sgd';
    private readonly m: Float64Array[];
    private readonly v: Float64Array[];
    private step = 0;

    constructor(readonly parameters: Matrix[], private readonly options: OptimizerOptions = {}) {
        const type = (options.type || 'adam').toLowerCase();
        if (type !== 'adam' && type !== 'sgd') {
            throw new Error(`Unsupported optimizer '${options.type}': use 'adam' or 'sgd'`);
        }
        this.kind = type;
        this.learningRate = options.learningRate ?? (type === 'adam' ? 0.01 : 0.05);
        this.m = parameters.map(p => new Float64Array(p.size));
        this.v = parameters.map(p => new Float64Array(p.size));
    }

    /** Apply one update from the gradients `backward()` left on the parameters. */
    update(): void {
        const { beta1 = 0.9, beta2 = 0.999, epsilon = 1e-8, momentum = 0, clipNorm, weightDecay = 0 } = this.options;
        this.step++;

        let scale = 1;
        if (clipNorm && clipNorm > 0) {
            let norm = 0;
            for (const p of this.parameters) {
                if (p.frozen) { continue; }
                for (let i = 0; i < p.size; i++) {
                    norm += p.grad[i] * p.grad[i];
                }
            }
            norm = Math.sqrt(norm);
            if (norm > clipNorm) {
                scale = clipNorm / norm;
            }
        }

        this.parameters.forEach((p, index) => {
            if (p.frozen) {
                return;
            }
            const m = this.m[index], v = this.v[index];
            for (let i = 0; i < p.size; i++) {
                const g = p.grad[i] * scale + weightDecay * p.data[i];
                if (this.kind === 'adam') {
                    m[i] = beta1 * m[i] + (1 - beta1) * g;
                    v[i] = beta2 * v[i] + (1 - beta2) * g * g;
                    const mHat = m[i] / (1 - Math.pow(beta1, this.step));
                    const vHat = v[i] / (1 - Math.pow(beta2, this.step));
                    p.data[i] -= this.learningRate * mHat / (Math.sqrt(vHat) + epsilon);
                } else {
                    m[i] = momentum * m[i] + g;
                    p.data[i] -= this.learningRate * m[i];
                }
            }
        });
    }
}
