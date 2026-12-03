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

import { softmax } from './autograd';

export type Shape3 = [number, number, number];

export interface DenseTensor3 {
    data: Float32Array;
    shape: Shape3;
}

function check(data: ArrayLike<number>, shape: Shape3): void {
    const size = shape[0] * shape[1] * shape[2];
    if (shape.length !== 3 || shape.some(n => !Number.isInteger(n) || n < 0) || data.length !== size) {
        throw new Error(`A tensor of shape [${shape.join(', ')}] holds ${size} values; this one has ${data.length}`);
    }
}

function triple(value: unknown, fallback: number): Shape3 {
    if (typeof value === 'number') {
        return [value, value, value];
    }
    if (Array.isArray(value) && value.length === 3) {
        return value as Shape3;
    }
    return [fallback, fallback, fallback];
}

/** Zero mean and unit variance over the whole tensor. A constant tensor becomes zeros. */
export function standardize(data: ArrayLike<number>, shape: Shape3): DenseTensor3 {
    check(data, shape);
    const n = data.length;
    let mean = 0;
    for (let i = 0; i < n; i++) { mean += data[i] / n; }
    let variance = 0;
    for (let i = 0; i < n; i++) { variance += (data[i] - mean) * (data[i] - mean) / n; }
    const std = Math.sqrt(variance);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) { out[i] = std > 0 ? (data[i] - mean) / std : 0; }
    return { data: out, shape };
}

/** Rescale to the range 0..1. */
export function minMax(data: ArrayLike<number>, shape: Shape3): DenseTensor3 {
    check(data, shape);
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < data.length; i++) { lo = Math.min(lo, data[i]); hi = Math.max(hi, data[i]); }
    const out = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) { out[i] = hi > lo ? (data[i] - lo) / (hi - lo) : 0; }
    return { data: out, shape };
}

export function activation(data: ArrayLike<number>, shape: Shape3, name = 'relu'): DenseTensor3 {
    check(data, shape);
    const functions: Record<string, (x: number) => number> = {
        relu: x => Math.max(0, x),
        tanh: Math.tanh,
        sigmoid: x => 1 / (1 + Math.exp(-x)),
        linear: x => x
    };
    const f = functions[name.toLowerCase()];
    if (!f) {
        throw new Error(`Unsupported activation '${name}': use relu, tanh, sigmoid or linear`);
    }
    return { data: Float32Array.from(data as ArrayLike<number>, f), shape };
}

/** Max or mean pooling over non-overlapping windows; a trailing partial window is dropped. */
export function pool(data: ArrayLike<number>, shape: Shape3, size: unknown = 2, mode: 'max' | 'mean' = 'max'): DenseTensor3 {
    check(data, shape);
    const window = triple(size, 2).map((w, i) => Math.max(1, Math.min(w, shape[i]))) as Shape3;
    const outShape = shape.map((n, i) => Math.floor(n / window[i])) as Shape3;
    const out = new Float32Array(outShape[0] * outShape[1] * outShape[2]);
    let o = 0;
    for (let a = 0; a < outShape[0]; a++) {
        for (let b = 0; b < outShape[1]; b++) {
            for (let c = 0; c < outShape[2]; c++) {
                let best = -Infinity, sum = 0;
                for (let da = 0; da < window[0]; da++) {
                    for (let db = 0; db < window[1]; db++) {
                        for (let dc = 0; dc < window[2]; dc++) {
                            const v = data[((a * window[0] + da) * shape[1] + b * window[1] + db) * shape[2] + c * window[2] + dc];
                            best = Math.max(best, v);
                            sum += v;
                        }
                    }
                }
                out[o++] = mode === 'max' ? best : sum / (window[0] * window[1] * window[2]);
            }
        }
    }
    return { data: out, shape: outShape };
}

/**
 * 3-D convolution (cross-correlation, as in every deep-learning library), valid
 * padding, stride 1. Without a kernel, a box filter of the given size is used.
 */
export function convolve(data: ArrayLike<number>, shape: Shape3, kernel?: ArrayLike<number>, kernelSize: unknown = 3): DenseTensor3 {
    check(data, shape);
    const k = triple(kernelSize, 3).map((n, i) => Math.max(1, Math.min(n, shape[i]))) as Shape3;
    const volume = k[0] * k[1] * k[2];
    const weights = kernel ?? new Float32Array(volume).fill(1 / volume);
    if (weights.length !== volume) {
        throw new Error(`A kernel of size [${k.join(', ')}] holds ${volume} values; this one has ${weights.length}`);
    }
    const outShape = shape.map((n, i) => n - k[i] + 1) as Shape3;
    const out = new Float32Array(outShape[0] * outShape[1] * outShape[2]);
    let o = 0;
    for (let a = 0; a < outShape[0]; a++) {
        for (let b = 0; b < outShape[1]; b++) {
            for (let c = 0; c < outShape[2]; c++) {
                let sum = 0, w = 0;
                for (let da = 0; da < k[0]; da++) {
                    for (let db = 0; db < k[1]; db++) {
                        for (let dc = 0; dc < k[2]; dc++) {
                            sum += data[((a + da) * shape[1] + b + db) * shape[2] + c + dc] * weights[w++];
                        }
                    }
                }
                out[o++] = sum;
            }
        }
    }
    return { data: out, shape: outShape };
}

/** Softmax along the last dimension: each fibre becomes a distribution. */
export function attention(data: ArrayLike<number>, shape: Shape3, temperature = 1): DenseTensor3 {
    check(data, shape);
    const out = new Float32Array(data.length);
    const width = shape[2];
    for (let start = 0; start < data.length; start += width) {
        const row = softmax(Array.from({ length: width }, (_, i) => data[start + i] / temperature));
        out.set(row, start);
    }
    return { data: out, shape };
}

/** Apply a named operation. Unknown operations are refused rather than passed through. */
export function applyOperation(data: ArrayLike<number>, shape: Shape3, operation: string, parameters: Record<string, any> = {}): DenseTensor3 {
    switch (operation) {
        case 'normalization':
        case 'normalize3d':
        case 'batch_norm':
        case 'layer_norm':
            return parameters.method === 'minmax' ? minMax(data, shape) : standardize(data, shape);
        case 'activation':
            return activation(data, shape, parameters.function || parameters.activation || 'relu');
        case 'pooling':
        case 'pool3d':
            return pool(data, shape, parameters.size ?? parameters.poolSize ?? 2, parameters.mode === 'mean' || parameters.type === 'mean' ? 'mean' : 'max');
        case 'convolution':
        case 'conv3d':
            return convolve(data, shape, parameters.kernel, parameters.kernelSize ?? 3);
        case 'attention':
            return attention(data, shape, parameters.temperature ?? 1);
        case 'dropout':
            // Dropout only acts during training; applied to data it is the identity.
            check(data, shape);
            return { data: Float32Array.from(data as ArrayLike<number>), shape };
        default:
            throw new Error(`Unsupported 3D tensor operation '${operation}'`);
    }
}

/**
 * Combine tensors into one.
 *
 * - concatenation: along the first dimension; the other two must agree.
 * - addition: the elementwise mean; shapes must agree.
 * - attention: an elementwise weighted mean, each tensor weighted by the softmax
 *   of its mean absolute value, so a tensor carrying more signal counts for more.
 */
export function fuse(tensors: Array<{ data: ArrayLike<number>; shape: Shape3 }>, strategy = 'concatenation'): DenseTensor3 & { weights?: number[] } {
    if (tensors.length === 0) {
        throw new Error('Cannot fuse empty tensor array');
    }
    tensors.forEach(t => check(t.data, t.shape));
    const [first] = tensors;
    if (strategy === 'concatenation') {
        if (tensors.some(t => t.shape[1] !== first.shape[1] || t.shape[2] !== first.shape[2])) {
            throw new Error('Tensors can be concatenated along the first dimension only when the other two agree');
        }
        const out = new Float32Array(tensors.reduce((sum, t) => sum + t.data.length, 0));
        let offset = 0;
        for (const t of tensors) {
            out.set(t.data as ArrayLike<number>, offset);
            offset += t.data.length;
        }
        return { data: out, shape: [tensors.reduce((sum, t) => sum + t.shape[0], 0), first.shape[1], first.shape[2]] };
    }
    if (strategy !== 'addition' && strategy !== 'attention') {
        throw new Error(`Unsupported fusion strategy '${strategy}': use concatenation, addition or attention`);
    }
    if (tensors.some(t => t.shape.some((n, i) => n !== first.shape[i]))) {
        throw new Error(`Tensors must have the same shape to be fused by ${strategy}`);
    }
    const weights = strategy === 'attention'
        ? softmax(tensors.map(t => { let s = 0; for (let i = 0; i < t.data.length; i++) { s += Math.abs(t.data[i]) / t.data.length; } return s; }))
        : tensors.map(() => 1 / tensors.length);
    const out = new Float32Array(first.data.length);
    tensors.forEach((t, k) => {
        for (let i = 0; i < out.length; i++) {
            out[i] += t.data[i] * weights[k];
        }
    });
    return { data: out, shape: first.shape, weights };
}
