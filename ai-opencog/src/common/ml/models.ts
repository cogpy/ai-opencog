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

import { Matrix, Optimizer, OptimizerOptions, Random, softmax } from './autograd';

export type Architecture = 'feedforward' | 'cnn' | 'rnn' | 'transformer';
export type Task = 'classification' | 'regression';

export interface Example {
    input: unknown;
    target?: unknown;
}

export interface ModelOptions {
    architecture?: Architecture;
    /** Dense layers between the feature extractor and the output. */
    hidden?: Array<{ units: number; activation?: string }>;
    /** feedforward: [d]; cnn: [height, width, channels?]; rnn and transformer: [steps, features]. */
    inputShape?: number[];
    /** cnn: number of filters and the kernel's height and width. */
    filters?: number;
    kernel?: [number, number];
    /** rnn: size of the recurrent state. */
    recurrentUnits?: number;
    /** transformer: width of the token embedding. */
    modelDim?: number;
    optimizer?: OptimizerOptions;
    epochs?: number;
    batchSize?: number;
    /** Training stops early once the loss improves by less than this over `patience` epochs. */
    tolerance?: number;
    patience?: number;
    seed?: number;
}

export interface FitReport {
    loss: number;
    initialLoss: number;
    lossHistory: number[];
    epochs: number;
    converged: boolean;
    examples: number;
}

export interface Prediction {
    task: Task;
    /** classification: the predicted label, as it was given in training. */
    label?: unknown;
    classIndex?: number;
    probabilities?: number[];
    /** classification: the probability of the predicted class. */
    confidence?: number;
    /** regression: the predicted value(s). */
    value?: number | number[];
}

export interface Metrics {
    task: Task;
    examples: number;
    loss: number;
    /** classification only */
    accuracy?: number;
    precision?: number;
    recall?: number;
    f1Score?: number;
    confusionMatrix?: number[][];
    labels?: unknown[];
    /** regression only */
    meanSquaredError?: number;
    meanAbsoluteError?: number;
    r2?: number;
    predictions: Prediction[];
}

// ----- reading inputs and targets ---------------------------------------------

function isTensor(value: any): value is { data: ArrayLike<number>; shape?: number[] } {
    return value && typeof value === 'object' && value.data !== undefined
        && (Array.isArray(value.data) || ArrayBuffer.isView(value.data));
}

/** Any numeric input as a flat vector: a number, (nested) arrays, a typed array, a tensor, or an object of numbers. */
export function toVector(input: unknown): number[] {
    if (typeof input === 'number') {
        return [input];
    }
    if (typeof input === 'boolean') {
        return [input ? 1 : 0];
    }
    if (ArrayBuffer.isView(input)) {
        return Array.from(input as unknown as ArrayLike<number>);
    }
    if (Array.isArray(input)) {
        const out: number[] = [];
        for (const item of input) {
            out.push(...toVector(item));
        }
        return out;
    }
    if (isTensor(input)) {
        return toVector(input.data);
    }
    if (input && typeof input === 'object') {
        const out: number[] = [];
        for (const key of Object.keys(input as object).sort()) {
            const value = (input as any)[key];
            if (typeof value === 'number' || typeof value === 'boolean' || Array.isArray(value) || ArrayBuffer.isView(value) || isTensor(value)) {
                out.push(...toVector(value));
            }
        }
        if (out.length > 0) {
            return out;
        }
    }
    throw new Error(`A numeric input is required; got ${input === null ? 'null' : typeof input}`);
}

function shapeOf(input: unknown): number[] | undefined {
    if (isTensor(input) && Array.isArray(input.shape)) {
        return input.shape.filter(n => typeof n === 'number');
    }
    if (Array.isArray(input) && input.length > 0 && Array.isArray(input[0])) {
        return [input.length, toVector(input[0]).length];
    }
    return undefined;
}

function unwrapTarget(target: unknown): unknown {
    return isTensor(target) ? Array.from(target.data as ArrayLike<number>) : target;
}

function isOneHot(values: number[]): boolean {
    return values.length > 1 && values.every(v => v === 0 || v === 1) && values.reduce((s, v) => s + v, 0) === 1;
}

/**
 * Decides, from the targets it is first shown, whether the task is classification
 * or regression, and maps targets to what the network trains on and back.
 */
export class TargetEncoder {
    readonly task: Task;
    /** classification: the labels, in class-index order. */
    readonly labels: unknown[] = [];
    outputs: number;
    private readonly scalarLabels: boolean;
    private readonly oneHot: boolean;

    constructor(targets: unknown[]) {
        const values = targets.map(unwrapTarget);
        if (values.length === 0 || values.some(v => v === undefined || v === null)) {
            throw new Error('Every training example needs a target');
        }
        const scalars = values.every(v => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isInteger(v)));
        const vectors = values.every(v => Array.isArray(v) || ArrayBuffer.isView(v));
        this.oneHot = vectors && values.every(v => isOneHot(toVector(v)));
        this.scalarLabels = scalars;
        if (scalars) {
            this.task = 'classification';
            const seen = new Map<string, unknown>();
            for (const v of values) {
                seen.set(`${typeof v}:${String(v)}`, v);
            }
            this.labels = Array.from(seen.values()).sort((a, b) =>
                typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b)));
            // A single class cannot be learnt as a distinction, but the model still needs two outputs to be one.
            this.outputs = Math.max(2, this.labels.length);
        } else if (this.oneHot) {
            this.task = 'classification';
            this.outputs = toVector(values[0]).length;
            this.labels = Array.from({ length: this.outputs }, (_, i) => i);
        } else {
            this.task = 'regression';
            this.outputs = toVector(values[0]).length;
        }
    }

    /** Whether this target is a class the encoder has not seen, and could take on. */
    isNewLabel(target: unknown): boolean {
        const value = unwrapTarget(target);
        return this.scalarLabels && (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isInteger(value)))
            && !this.labels.some(label => label === value);
    }

    /** Take on a new class. Returns true when the model needs another output for it. */
    addLabel(target: unknown): boolean {
        this.labels.push(unwrapTarget(target));
        if (this.labels.length > this.outputs) {
            this.outputs = this.labels.length;
            return true;
        }
        return false;
    }

    classIndex(target: unknown): number {
        const value = unwrapTarget(target);
        if (this.oneHot) {
            return toVector(value).indexOf(1);
        }
        const index = this.labels.findIndex(label => label === value);
        if (index < 0) {
            throw new Error(`Target '${String(value)}' is not one of the classes this model was trained on: ${this.labels.map(String).join(', ')}`);
        }
        return index;
    }

    vector(target: unknown): number[] {
        const v = toVector(unwrapTarget(target));
        if (v.length !== this.outputs) {
            throw new Error(`Target has ${v.length} values; this model predicts ${this.outputs}`);
        }
        return v;
    }
}

// ----- the network -----------------------------------------------------------------

interface Layer {
    name: string;
    parameters: Matrix[];
}

/**
 * A feature extractor chosen by architecture, then dense layers, then an output
 * layer. Each architecture is its textbook form:
 *
 * - feedforward: the input itself.
 * - cnn: one 2-D convolution (valid padding, stride 1) with ReLU, averaged over positions.
 * - rnn: an Elman recurrence h_t = tanh(x_t Wx + h_(t-1) Wh + b); the last state.
 * - transformer: a linear token embedding plus a learned position embedding, one
 *   single-head self-attention block with a residual feed-forward layer, averaged over tokens.
 */
export class Network {
    readonly layers: Layer[] = [];
    private readonly rng: Random;
    private readonly inputSize: number;
    private patchIndex: Int32Array | undefined;
    private patchCount = 0;

    constructor(
        readonly architecture: Architecture,
        readonly inputShape: number[],
        readonly hidden: Array<{ units: number; activation?: string }>,
        public outputs: number,
        private readonly options: ModelOptions = {}
    ) {
        this.rng = new Random(options.seed ?? 42);
        this.inputSize = inputShape.reduce((a, b) => a * b, 1);
        let width = this.buildExtractor();
        hidden.forEach((layer, i) => {
            this.layers.push({ name: `dense${i + 1}`, parameters: [this.weights(width, layer.units), this.zeros(1, layer.units)] });
            width = layer.units;
        });
        this.layers.push({ name: 'output', parameters: [this.weights(width, outputs), this.zeros(1, outputs)] });
    }

    get parameters(): Matrix[] {
        return this.layers.flatMap(layer => layer.parameters);
    }

    get parameterCount(): number {
        return this.parameters.reduce((sum, p) => sum + p.size, 0);
    }

    /** Glorot-uniform initial weights. */
    private weights(fanIn: number, fanOut: number, rows = fanIn, cols = fanOut): Matrix {
        const limit = Math.sqrt(6 / (fanIn + fanOut));
        return Matrix.parameter(rows, cols, () => (this.rng.next() * 2 - 1) * limit);
    }

    private zeros(rows: number, cols: number): Matrix {
        return Matrix.parameter(rows, cols, () => 0);
    }

    private buildExtractor(): number {
        const shape = this.inputShape;
        switch (this.architecture) {
            case 'feedforward':
                return this.inputSize;
            case 'cnn': {
                const [height, width, channels = 1] = shape;
                const kh = Math.min(this.options.kernel?.[0] ?? 3, height);
                const kw = Math.min(this.options.kernel?.[1] ?? 3, width);
                const filters = this.options.filters ?? 8;
                const outH = height - kh + 1, outW = width - kw + 1;
                this.patchCount = outH * outW;
                const patchSize = kh * kw * channels;
                this.patchIndex = new Int32Array(this.patchCount * patchSize);
                let n = 0;
                for (let y = 0; y < outH; y++) {
                    for (let x = 0; x < outW; x++) {
                        for (let dy = 0; dy < kh; dy++) {
                            for (let dx = 0; dx < kw; dx++) {
                                for (let c = 0; c < channels; c++) {
                                    this.patchIndex[n++] = ((y + dy) * width + (x + dx)) * channels + c;
                                }
                            }
                        }
                    }
                }
                this.layers.push({ name: 'conv', parameters: [this.weights(patchSize, filters), this.zeros(1, filters)] });
                return filters;
            }
            case 'rnn': {
                const features = this.inputSize / shape[0];
                const units = this.options.recurrentUnits ?? 16;
                this.layers.push({ name: 'recurrent', parameters: [this.weights(features, units), this.weights(units, units), this.zeros(1, units)] });
                return units;
            }
            case 'transformer': {
                const steps = shape[0];
                const features = this.inputSize / steps;
                const dim = this.options.modelDim ?? 16;
                this.layers.push({
                    name: 'embedding',
                    parameters: [this.weights(features, dim), Matrix.parameter(steps, dim, () => this.rng.normal() * 0.02)]
                });
                this.layers.push({ name: 'attention', parameters: [this.weights(dim, dim), this.weights(dim, dim), this.weights(dim, dim)] });
                this.layers.push({
                    name: 'feedforward',
                    parameters: [this.weights(dim, dim * 2), this.zeros(1, dim * 2), this.weights(dim * 2, dim), this.zeros(1, dim)]
                });
                return dim;
            }
        }
    }

    private layer(name: string): Matrix[] {
        return this.layers.find(l => l.name === name)!.parameters;
    }

    /** The features of one example, as a 1 x n row. */
    private extract(input: number[]): Matrix {
        const steps = this.inputShape[0];
        switch (this.architecture) {
            case 'cnn': {
                const [kernel, bias] = this.layer('conv');
                const patches = Matrix.row(input).gather(this.patchIndex!, this.patchCount, kernel.rows);
                return patches.matmul(kernel).add(bias).relu().meanRows();
            }
            case 'rnn': {
                const [wx, wh, bias] = this.layer('recurrent');
                const sequence = new Matrix(steps, this.inputSize / steps, input);
                let state = new Matrix(1, wh.rows);
                for (let t = 0; t < steps; t++) {
                    state = sequence.rowAt(t).matmul(wx).add(state.matmul(wh)).add(bias).tanh();
                }
                return state;
            }
            case 'transformer': {
                const [embed, position] = this.layer('embedding');
                const [wq, wk, wv] = this.layer('attention');
                const [w1, b1, w2, b2] = this.layer('feedforward');
                const tokens = new Matrix(steps, this.inputSize / steps, input).matmul(embed).add(position);
                const attention = tokens.matmul(wq).matmul(tokens.matmul(wk).transpose()).scale(1 / Math.sqrt(embed.cols)).softmaxRows();
                const attended = tokens.add(attention.matmul(tokens.matmul(wv)));
                return attended.add(attended.matmul(w1).add(b1).relu().matmul(w2).add(b2)).meanRows();
            }
            default:
                return Matrix.row(input);
        }
    }

    /** The outputs (logits or regression values) for a batch: one row per example. */
    forward(inputs: number[][]): Matrix {
        for (const input of inputs) {
            if (input.length !== this.inputSize) {
                throw new Error(`This model takes ${this.inputSize} input values (shape [${this.inputShape.join(', ')}]); got ${input.length}`);
            }
        }
        let x = this.architecture === 'feedforward'
            ? Matrix.from(inputs)
            : Matrix.stackRows(inputs.map(input => this.extract(input)));
        const dense = this.layers.filter(l => l.name.startsWith('dense'));
        dense.forEach((layer, i) => {
            x = x.matmul(layer.parameters[0]).add(layer.parameters[1]).activate(this.hidden[i].activation || 'relu');
        });
        const [w, b] = this.layer('output');
        return x.matmul(w).add(b);
    }

    /** Add output units, keeping what the existing ones have learnt. */
    widenOutput(outputs: number): void {
        const layer = this.layers[this.layers.length - 1];
        const [w, b] = layer.parameters;
        if (outputs <= w.cols) {
            return;
        }
        const wider = this.weights(w.rows, outputs);
        const bias = this.zeros(1, outputs);
        for (let r = 0; r < w.rows; r++) {
            for (let c = 0; c < w.cols; c++) {
                wider.data[r * outputs + c] = w.data[r * w.cols + c];
            }
        }
        bias.data.set(b.data);
        layer.parameters = [wider, bias];
        this.outputs = outputs;
    }

    getWeights(): number[][] {
        return this.parameters.map(p => Array.from(p.data));
    }

    setWeights(weights: ArrayLike<number>[]): void {
        const parameters = this.parameters;
        if (weights.length !== parameters.length || weights.some((w, i) => w.length !== parameters[i].size)) {
            throw new Error('These weights are for a network of another shape');
        }
        parameters.forEach((p, i) => p.data.set(weights[i]));
    }

    /** Freeze or unfreeze layers by their index in `layers`. */
    setFrozen(layerIndices: number[], frozen: boolean): void {
        for (const index of layerIndices) {
            const layer = this.layers[index];
            if (!layer) {
                throw new Error(`No layer ${index}: this network has ${this.layers.length} (${this.layers.map(l => l.name).join(', ')})`);
            }
            layer.parameters.forEach(p => { p.frozen = frozen; });
        }
    }
}

// ----- a trainable model ---------------------------------------------------------------

/** Running mean and variance of each input feature, so inputs reach the network standardised. */
class Normalizer {
    count = 0;
    mean: Float64Array;
    private m2: Float64Array;

    constructor(size: number) {
        this.mean = new Float64Array(size);
        this.m2 = new Float64Array(size);
    }

    observe(x: number[]): void {
        this.count++;
        for (let i = 0; i < x.length; i++) {
            const delta = x[i] - this.mean[i];
            this.mean[i] += delta / this.count;
            this.m2[i] += delta * (x[i] - this.mean[i]);
        }
    }

    clone(): Normalizer {
        const copy = new Normalizer(this.mean.length);
        copy.count = this.count;
        copy.mean.set(this.mean);
        copy.m2.set(this.m2);
        return copy;
    }

    apply(x: number[]): number[] {
        return x.map((v, i) => {
            const std = this.count > 1 ? Math.sqrt(this.m2[i] / (this.count - 1)) : 0;
            return (v - this.mean[i]) / (std > 1e-9 ? std : 1);
        });
    }
}

const DEFAULT_HIDDEN = [{ units: 16, activation: 'relu' }];

/**
 * A network together with everything needed to use it on raw data: the input
 * shape and standardisation, the target encoding, the optimizer and the
 * training loop. The network is built the first time data is seen, because the
 * input width and the classes come from the data.
 */
export class SupervisedModel {
    network: Network | undefined;
    encoder: TargetEncoder | undefined;
    protected normalizer: Normalizer | undefined;
    private optimizer: Optimizer | undefined;
    private readonly rng: Random;
    /** Examples this model has been trained on, counting repeats across epochs once. */
    examplesSeen = 0;
    epochsRun = 0;

    constructor(readonly options: ModelOptions = {}) {
        this.rng = new Random((options.seed ?? 42) + 1);
    }

    get architecture(): Architecture {
        return this.options.architecture || 'feedforward';
    }

    get isBuilt(): boolean {
        return this.network !== undefined;
    }

    get task(): Task | undefined {
        return this.encoder?.task;
    }

    get parameterCount(): number {
        return this.network?.parameterCount ?? 0;
    }

    private inferShape(input: unknown): number[] {
        const size = toVector(input).length;
        const given = this.options.inputShape?.length ? this.options.inputShape : shapeOf(input);
        const shape = given && given.reduce((a, b) => a * b, 1) === size ? given.filter(n => n > 0) : undefined;
        switch (this.architecture) {
            case 'cnn':
                if (shape && shape.length >= 2) {
                    return [shape[0], shape[1], size / (shape[0] * shape[1])];
                }
                return [1, size, 1];
            case 'rnn':
            case 'transformer':
                if (shape && shape.length >= 2) {
                    return [shape[0], size / shape[0]];
                }
                return [size, 1];
            default:
                return [size];
        }
    }

    /** Build the network for these examples, if it is not built yet. */
    build(examples: Example[]): void {
        if (this.network) {
            return;
        }
        if (examples.length === 0) {
            throw new Error('No training examples were given');
        }
        this.encoder = new TargetEncoder(examples.map(e => e.target));
        const shape = this.inferShape(examples[0].input);
        this.network = new Network(this.architecture, shape, this.options.hidden ?? DEFAULT_HIDDEN, this.encoder.outputs, this.options);
        this.normalizer = new Normalizer(shape.reduce((a, b) => a * b, 1));
        this.optimizer = new Optimizer(this.network.parameters, this.options.optimizer);
    }

    private requireBuilt(): Network {
        if (!this.network) {
            throw new Error('This model has not been trained yet');
        }
        return this.network;
    }

    setLearningRate(learningRate: number): void {
        this.requireBuilt();
        this.optimizer!.learningRate = learningRate;
    }

    get learningRate(): number | undefined {
        return this.optimizer?.learningRate;
    }

    private lossOf(inputs: number[][], targets: unknown[]): Matrix {
        const outputs = this.network!.forward(inputs);
        if (this.encoder!.task === 'classification') {
            return outputs.softmaxCrossEntropy(targets.map(t => this.encoder!.classIndex(t)));
        }
        return outputs.meanSquaredError(Matrix.from(targets.map(t => this.encoder!.vector(t))));
    }

    /** One optimizer step on a batch. Returns the loss before the step. */
    step(examples: Example[]): number {
        const loss = this.lossOf(examples.map(e => this.normalizer!.apply(toVector(e.input))), examples.map(e => e.target));
        loss.backward();
        this.optimizer!.update();
        return loss.value;
    }

    /** The mean loss over examples, with no update. */
    loss(examples: Example[]): number {
        this.requireBuilt();
        return this.lossOf(examples.map(e => this.normalizer!.apply(toVector(e.input))), examples.map(e => e.target)).value;
    }

    /** Train for up to `epochs` passes over the examples, in shuffled mini-batches. */
    fit(examples: Example[], overrides: { epochs?: number; batchSize?: number } = {}): FitReport {
        this.build(examples);
        for (const example of examples) {
            this.normalizer!.observe(toVector(example.input));
        }
        const epochs = overrides.epochs ?? this.options.epochs ?? 200;
        const batchSize = Math.max(1, overrides.batchSize ?? this.options.batchSize ?? 16);
        const tolerance = this.options.tolerance ?? 1e-5;
        const patience = this.options.patience ?? 10;
        const initialLoss = this.loss(examples);
        const lossHistory: number[] = [];
        let best = initialLoss, stale = 0, converged = false, ran = 0;
        for (let epoch = 0; epoch < epochs; epoch++) {
            const order = this.rng.shuffle(examples);
            let total = 0;
            for (let i = 0; i < order.length; i += batchSize) {
                const batch = order.slice(i, i + batchSize);
                total += this.step(batch) * batch.length;
            }
            const epochLoss = total / order.length;
            lossHistory.push(epochLoss);
            ran++;
            if (best - epochLoss > tolerance) {
                best = epochLoss;
                stale = 0;
            } else if (++stale >= patience) {
                converged = true;
                break;
            }
        }
        this.examplesSeen += examples.length;
        this.epochsRun += ran;
        return { loss: this.loss(examples), initialLoss, lossHistory, epochs: ran, converged, examples: examples.length };
    }

    /**
     * Plain gradient-descent steps on these examples at the given rate, leaving the
     * model's own optimizer untouched. This is the inner loop of meta-learning and
     * of few-shot adaptation.
     */
    adapt(examples: Example[], steps: number, learningRate: number): number {
        const network = this.requireBuilt();
        const sgd = new Optimizer(network.parameters, { type: 'sgd', learningRate });
        const inputs = examples.map(e => this.normalizer!.apply(toVector(e.input)));
        const targets = examples.map(e => e.target);
        let last = NaN;
        for (let i = 0; i < steps; i++) {
            const loss = this.lossOf(inputs, targets);
            loss.backward();
            sgd.update();
            last = loss.value;
        }
        return last;
    }

    /** Let the input statistics take these examples into account, without training. */
    observe(examples: Example[]): void {
        this.requireBuilt();
        for (const example of examples) {
            this.normalizer!.observe(toVector(example.input));
        }
    }

    /** Use another model's input standardisation: features copied from it expect its scaling. */
    copyPreprocessingFrom(other: SupervisedModel): void {
        this.requireBuilt();
        const source = other.normalizer;
        if (!source || source.mean.length !== this.normalizer!.mean.length) {
            throw new Error('The source model takes inputs of another size');
        }
        this.normalizer = source.clone();
    }

    /** Learn from one example, as an online learner does. A class not seen before gets its own output. */
    learnOne(example: Example): number {
        this.build([example]);
        if (this.encoder!.task === 'classification' && this.encoder!.isNewLabel(example.target)) {
            if (this.encoder!.addLabel(example.target)) {
                this.network!.widenOutput(this.encoder!.outputs);
                this.optimizer = new Optimizer(this.network!.parameters, { ...this.options.optimizer, learningRate: this.optimizer!.learningRate });
            }
        }
        this.normalizer!.observe(toVector(example.input));
        this.examplesSeen++;
        return this.step([example]);
    }

    private outputsOf(input: unknown): number[] {
        const network = this.requireBuilt();
        return Array.from(network.forward([this.normalizer!.apply(toVector(input))]).data);
    }

    predict(input: unknown): Prediction {
        const outputs = this.outputsOf(input);
        if (this.encoder!.task === 'regression') {
            return { task: 'regression', value: outputs.length === 1 ? outputs[0] : outputs };
        }
        const probabilities = softmax(outputs);
        let classIndex = 0;
        for (let i = 1; i < probabilities.length; i++) {
            if (probabilities[i] > probabilities[classIndex]) {
                classIndex = i;
            }
        }
        return {
            task: 'classification',
            classIndex,
            label: this.encoder!.labels[classIndex] ?? classIndex,
            probabilities,
            confidence: probabilities[classIndex]
        };
    }

    evaluate(examples: Example[]): Metrics {
        this.requireBuilt();
        if (examples.length === 0) {
            throw new Error('No examples to evaluate on');
        }
        const predictions = examples.map(e => this.predict(e.input));
        const loss = this.loss(examples);
        if (this.encoder!.task === 'classification') {
            const actual = examples.map(e => this.encoder!.classIndex(e.target));
            return { loss, predictions, ...classificationMetrics(actual, predictions.map(p => p.classIndex!), this.encoder!.outputs), labels: this.encoder!.labels };
        }
        const actual = examples.map(e => this.encoder!.vector(e.target));
        const predicted = predictions.map(p => Array.isArray(p.value) ? p.value : [p.value as number]);
        return { loss, predictions, ...regressionMetrics(actual, predicted) };
    }

    /** A copy of the weights, to restore later or to give to another model of the same shape. */
    getWeights(): number[][] {
        return this.requireBuilt().getWeights();
    }

    setWeights(weights: ArrayLike<number>[]): void {
        this.requireBuilt().setWeights(weights);
    }
}

export function classificationMetrics(actual: number[], predicted: number[], classes: number): Omit<Metrics, 'loss' | 'predictions'> {
    const confusion = Array.from({ length: classes }, () => new Array<number>(classes).fill(0));
    actual.forEach((a, i) => { confusion[a][predicted[i]]++; });
    let correct = 0, precision = 0, recall = 0, f1 = 0, present = 0;
    for (let c = 0; c < classes; c++) {
        const tp = confusion[c][c];
        const actualCount = confusion[c].reduce((s, v) => s + v, 0);
        const predictedCount = confusion.reduce((s, row) => s + row[c], 0);
        correct += tp;
        if (actualCount === 0) {
            continue; // a class with no examples here says nothing about recall
        }
        present++;
        const p = predictedCount ? tp / predictedCount : 0;
        const r = tp / actualCount;
        precision += p;
        recall += r;
        f1 += p + r > 0 ? 2 * p * r / (p + r) : 0;
    }
    return {
        task: 'classification',
        examples: actual.length,
        accuracy: correct / actual.length,
        // Macro averages over the classes that occur in the data.
        precision: precision / present,
        recall: recall / present,
        f1Score: f1 / present,
        confusionMatrix: confusion
    };
}

export function regressionMetrics(actual: number[][], predicted: number[][]): Omit<Metrics, 'loss' | 'predictions'> {
    let squared = 0, absolute = 0, n = 0, sum = 0;
    for (const row of actual) {
        for (const v of row) { sum += v; n++; }
    }
    const mean = sum / n;
    let variance = 0;
    actual.forEach((row, i) => row.forEach((v, j) => {
        const d = v - predicted[i][j];
        squared += d * d;
        absolute += Math.abs(d);
        variance += (v - mean) * (v - mean);
    }));
    return {
        task: 'regression',
        examples: actual.length,
        meanSquaredError: squared / n,
        meanAbsoluteError: absolute / n,
        // 1 is a perfect fit, 0 is no better than predicting the mean.
        r2: variance > 0 ? 1 - squared / variance : (squared === 0 ? 1 : 0)
    };
}
