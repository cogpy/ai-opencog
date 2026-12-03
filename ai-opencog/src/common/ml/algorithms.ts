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

import { Random } from './autograd';
import {
    Example, FitReport, Metrics, ModelOptions, Prediction, SupervisedModel, TargetEncoder,
    classificationMetrics, regressionMetrics, toVector
} from './models';

function argmax(values: number[]): number {
    let best = 0;
    for (let i = 1; i < values.length; i++) {
        if (values[i] > values[best]) {
            best = i;
        }
    }
    return best;
}

function entropy(probabilities: number[]): number {
    let h = 0;
    for (const p of probabilities) {
        if (p > 0) {
            h -= p * Math.log(p);
        }
    }
    // Normalised: 0 is certain, 1 is a uniform guess.
    return probabilities.length > 1 ? h / Math.log(probabilities.length) : 0;
}

function distance(a: number[], b: number[]): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
        const d = a[i] - (b[i] ?? 0);
        sum += d * d;
    }
    return Math.sqrt(sum);
}

// ----- ensembles -----------------------------------------------------------------

export type EnsembleStrategy = 'bagging' | 'boosting' | 'stacking' | 'voting';
export type CombiningMethod = 'average' | 'weighted_average' | 'majority_vote' | 'meta_learner';

export interface EnsembleOptions {
    strategy?: EnsembleStrategy;
    combiningMethod?: CombiningMethod;
    /** One entry per member. With none given, five small networks of varied width are used. */
    members?: ModelOptions[];
    weights?: number[];
    seed?: number;
}

export interface EnsemblePrediction extends Prediction {
    /** The share of members that agree with the combined answer (classification). */
    agreement?: number;
    memberPredictions: Prediction[];
}

/**
 * Several networks combined.
 *
 * - bagging: each member trains on a bootstrap sample; a member's weight is its
 *   accuracy on the examples its sample left out.
 * - voting: each member trains on all the data and differs by its initial weights and width.
 * - boosting: SAMME (multi-class AdaBoost) by resampling; classification only.
 * - stacking: the members train on one half of the data, and a second-level
 *   model learns from their outputs on the other half.
 */
export class Ensemble {
    readonly members: SupervisedModel[];
    weights: number[];
    private readonly strategy: EnsembleStrategy;
    private readonly combining: CombiningMethod;
    private readonly rng: Random;
    private meta: SupervisedModel | undefined;
    private encoder: TargetEncoder | undefined;

    constructor(private readonly options: EnsembleOptions = {}) {
        this.strategy = options.strategy || 'bagging';
        this.combining = options.combiningMethod || (this.strategy === 'stacking' ? 'meta_learner' : 'weighted_average');
        const seed = options.seed ?? 42;
        this.rng = new Random(seed);
        const specs = options.members?.length
            ? options.members
            : [8, 12, 16, 12, 8].map(units => ({ hidden: [{ units, activation: 'tanh' }] } as ModelOptions));
        this.members = specs.map((spec, i) => new SupervisedModel({ ...spec, seed: (spec.seed ?? seed) + 101 * (i + 1) }));
        this.weights = options.weights?.length === this.members.length ? options.weights.slice() : this.members.map(() => 1);
    }

    get task() {
        return this.encoder?.task;
    }

    get parameterCount(): number {
        return this.members.reduce((sum, m) => sum + m.parameterCount, 0) + (this.meta?.parameterCount ?? 0);
    }

    private bootstrap(examples: Example[], sampleWeights?: number[]): { sample: Example[]; left: Example[] } {
        const picked = new Set<number>();
        const sample: Example[] = [];
        let cumulative: number[] | undefined;
        if (sampleWeights) {
            let total = 0;
            cumulative = sampleWeights.map(w => (total += w));
        }
        for (let i = 0; i < examples.length; i++) {
            let index: number;
            if (cumulative) {
                const r = this.rng.next() * cumulative[cumulative.length - 1];
                index = cumulative.findIndex(c => c >= r);
            } else {
                index = this.rng.integer(examples.length);
            }
            picked.add(index);
            sample.push(examples[index]);
        }
        // Every class must be in every sample, or a member cannot be built to tell it apart.
        if (this.encoder!.task === 'classification') {
            const have = new Set(sample.map(e => this.encoder!.classIndex(e.target)));
            examples.forEach((e, i) => {
                const c = this.encoder!.classIndex(e.target);
                if (!have.has(c)) {
                    have.add(c);
                    picked.add(i);
                    sample.push(e);
                }
            });
        }
        return { sample, left: examples.filter((_, i) => !picked.has(i)) };
    }

    fit(examples: Example[]): { memberReports: FitReport[]; weights: number[]; metrics: Metrics } {
        if (examples.length === 0) {
            throw new Error('No training examples were given');
        }
        this.encoder = new TargetEncoder(examples.map(e => e.target));
        const classification = this.encoder.task === 'classification';
        const reports: FitReport[] = [];
        const score = (model: SupervisedModel, data: Example[]) => {
            const m = model.evaluate(data);
            return classification ? m.accuracy! : Math.max(0, m.r2!);
        };

        switch (this.strategy) {
            case 'voting':
                for (const member of this.members) {
                    reports.push(member.fit(examples));
                }
                break;
            case 'bagging':
                this.members.forEach((member, i) => {
                    const { sample, left } = this.bootstrap(examples);
                    reports.push(member.fit(sample));
                    if (this.combining === 'weighted_average' && !this.options.weights) {
                        // Out-of-bag accuracy: measured on what this member never saw.
                        this.weights[i] = Math.max(1e-6, score(member, left.length ? left : examples));
                    }
                });
                break;
            case 'boosting': {
                if (!classification) {
                    throw new Error('Boosting is implemented for classification; use bagging, voting or stacking for regression');
                }
                let sampleWeights = examples.map(() => 1 / examples.length);
                const classes = this.encoder.outputs;
                this.members.forEach((member, i) => {
                    const { sample } = this.bootstrap(examples, sampleWeights);
                    reports.push(member.fit(sample));
                    const wrong = examples.map(e => member.predict(e.input).classIndex !== this.encoder!.classIndex(e.target));
                    const error = Math.min(Math.max(wrong.reduce((s, w, k) => s + (w ? sampleWeights[k] : 0), 0), 1e-10), 1 - 1e-10);
                    const alpha = Math.log((1 - error) / error) + Math.log(classes - 1);
                    this.weights[i] = Math.max(alpha, 1e-6);
                    if (alpha > 0) {
                        sampleWeights = sampleWeights.map((w, k) => wrong[k] ? w * Math.exp(alpha) : w);
                        const total = sampleWeights.reduce((s, w) => s + w, 0);
                        sampleWeights = sampleWeights.map(w => w / total);
                    }
                });
                break;
            }
            case 'stacking': {
                const shuffled = this.rng.shuffle(examples);
                const half = Math.max(1, Math.floor(shuffled.length / 2));
                const base = shuffled.slice(0, half);
                const held = shuffled.length > half ? shuffled.slice(half) : shuffled;
                // The base members must know every class, so each sees one example of any class missing from its half.
                const baseSet = classification ? this.withEveryClass(base, examples) : base;
                for (const member of this.members) {
                    reports.push(member.fit(baseSet));
                }
                this.meta = new SupervisedModel({ hidden: [], epochs: 300, seed: (this.options.seed ?? 42) + 7 });
                this.meta.fit(this.withEveryClass(held, examples).map(e => ({ input: this.memberOutputs(e.input), target: e.target })));
                break;
            }
        }
        return { memberReports: reports, weights: this.weights.slice(), metrics: this.evaluate(examples) };
    }

    private withEveryClass(subset: Example[], all: Example[]): Example[] {
        if (this.encoder!.task !== 'classification') {
            return subset;
        }
        const have = new Set(subset.map(e => this.encoder!.classIndex(e.target)));
        const out = subset.slice();
        for (const e of all) {
            const c = this.encoder!.classIndex(e.target);
            if (!have.has(c)) {
                have.add(c);
                out.push(e);
            }
        }
        return out;
    }

    private memberOutputs(input: unknown): number[] {
        return this.members.flatMap(m => {
            const p = m.predict(input);
            return p.probabilities ?? toVector(p.value);
        });
    }

    predict(input: unknown): EnsemblePrediction {
        if (!this.encoder) {
            throw new Error('This ensemble has not been trained yet');
        }
        const memberPredictions = this.members.map(m => m.predict(input));
        if (this.meta && this.combining === 'meta_learner') {
            const combined = this.meta.predict(this.memberOutputs(input));
            return {
                ...combined,
                agreement: combined.task === 'classification'
                    ? memberPredictions.filter(p => p.classIndex === combined.classIndex).length / memberPredictions.length
                    : undefined,
                memberPredictions
            };
        }
        const weights = this.combining === 'average' || this.combining === 'majority_vote' ? this.members.map(() => 1) : this.weights;
        const total = weights.reduce((s, w) => s + w, 0);
        if (this.encoder.task === 'regression') {
            const values = memberPredictions.map(p => toVector(p.value));
            const mean = values[0].map((_, j) => values.reduce((s, v, i) => s + v[j] * weights[i], 0) / total);
            return { task: 'regression', value: mean.length === 1 ? mean[0] : mean, memberPredictions };
        }
        const scores = new Array<number>(this.encoder.outputs).fill(0);
        memberPredictions.forEach((p, i) => {
            if (this.combining === 'majority_vote') {
                scores[p.classIndex!] += weights[i];
            } else {
                p.probabilities!.forEach((q, c) => { scores[c] += q * weights[i]; });
            }
        });
        const probabilities = scores.map(v => v / total);
        const classIndex = argmax(probabilities);
        return {
            task: 'classification',
            classIndex,
            label: this.encoder.labels[classIndex] ?? classIndex,
            probabilities,
            confidence: probabilities[classIndex],
            agreement: memberPredictions.filter(p => p.classIndex === classIndex).length / memberPredictions.length,
            memberPredictions
        };
    }

    evaluate(examples: Example[]): Metrics {
        const predictions = examples.map(e => this.predict(e.input));
        if (this.encoder!.task === 'classification') {
            const actual = examples.map(e => this.encoder!.classIndex(e.target));
            const loss = -actual.reduce((s, a, i) => s + Math.log(Math.max(predictions[i].probabilities![a], 1e-300)), 0) / actual.length;
            return { loss, predictions, ...classificationMetrics(actual, predictions.map(p => p.classIndex!), this.encoder!.outputs), labels: this.encoder!.labels };
        }
        const actual = examples.map(e => this.encoder!.vector(e.target));
        const m = regressionMetrics(actual, predictions.map(p => toVector(p.value)));
        return { loss: m.meanSquaredError!, predictions, ...m };
    }
}

// ----- meta-learning ---------------------------------------------------------------

export interface MetaLearningOptions {
    model?: ModelOptions;
    innerLearningRate?: number;
    outerLearningRate?: number;
    innerSteps?: number;
    /** Passes over the set of tasks. */
    metaEpochs?: number;
    supportSetSize?: number;
    seed?: number;
}

export interface MetaReport {
    tasks: number;
    metaEpochs: number;
    /** Mean loss on each task's query examples after adapting to its support examples, before meta-training. */
    queryLossBefore: number;
    /** The same measure after meta-training. Lower means the model now adapts faster. */
    queryLossAfter: number;
}

/**
 * Reptile (Nichol, Achiam & Schulman, 2018): a first-order meta-learner. For
 * each task the weights take a few gradient steps on that task and the shared
 * initialisation moves a fraction of the way toward where they ended up. What is
 * learnt is a starting point from which a few steps on a new task go a long way.
 */
export class MetaLearner {
    readonly model: SupervisedModel;
    private readonly rng: Random;
    metaIterations = 0;

    constructor(readonly options: MetaLearningOptions = {}) {
        this.model = new SupervisedModel({ hidden: [{ units: 16, activation: 'tanh' }], ...options.model, seed: options.model?.seed ?? options.seed ?? 42 });
        this.rng = new Random((options.seed ?? 42) + 3);
    }

    private get innerSteps(): number { return Math.max(1, this.options.innerSteps ?? 5); }
    private get innerRate(): number { return this.options.innerLearningRate ?? 0.05; }
    private get outerRate(): number { return this.options.outerLearningRate ?? 0.3; }

    private split(task: Example[], shots = this.options.supportSetSize): { support: Example[]; query: Example[] } {
        const n = Math.min(Math.max(1, shots ?? Math.ceil(task.length / 2)), task.length);
        const support = task.slice(0, n);
        const query = task.slice(n);
        return { support, query: query.length ? query : support };
    }

    /** The loss on a task's query set after adapting to its support set, leaving the shared weights as they were. */
    private adaptedQueryLoss(task: Example[]): number {
        const saved = this.model.getWeights();
        const { support, query } = this.split(task);
        this.model.adapt(support, this.innerSteps, this.innerRate);
        const loss = this.model.loss(query);
        this.model.setWeights(saved);
        return loss;
    }

    metaTrain(tasks: Example[][]): MetaReport {
        const usable = tasks.filter(task => task.length > 0);
        if (usable.length === 0) {
            throw new Error('Meta-learning needs at least one task with examples');
        }
        const all = usable.flat();
        this.model.build(all);
        this.model.observe(all);
        const mean = (f: (task: Example[]) => number) => usable.reduce((s, t) => s + f(t), 0) / usable.length;
        const queryLossBefore = mean(task => this.adaptedQueryLoss(task));
        const metaEpochs = Math.max(1, this.options.metaEpochs ?? 30);
        for (let epoch = 0; epoch < metaEpochs; epoch++) {
            for (const task of this.rng.shuffle(usable)) {
                const before = this.model.getWeights();
                this.model.adapt(this.split(task).support, this.innerSteps, this.innerRate);
                const after = this.model.getWeights();
                // Move the shared starting point part of the way toward the task's solution.
                this.model.setWeights(before.map((w, k) => w.map((v, i) => v + this.outerRate * (after[k][i] - v))));
                this.metaIterations++;
            }
        }
        return { tasks: usable.length, metaEpochs, queryLossBefore, queryLossAfter: mean(task => this.adaptedQueryLoss(task)) };
    }

    /**
     * Adapt to a new task from its first `shots` examples and report how the
     * adapted model does on the rest. The shared weights are not changed.
     */
    adapt(task: Example[], shots: number): { metrics: Metrics; supportSize: number; querySize: number; lossBefore: number; lossAfter: number } {
        if (!this.model.isBuilt) {
            throw new Error('Meta-train this model on some tasks before adapting it to a new one');
        }
        const { support, query } = this.split(task, shots);
        const saved = this.model.getWeights();
        const lossBefore = this.model.loss(query);
        this.model.adapt(support, this.innerSteps, this.innerRate);
        const metrics = this.model.evaluate(query);
        this.model.setWeights(saved);
        return { metrics, supportSize: support.length, querySize: query === support ? 0 : query.length, lossBefore, lossAfter: metrics.loss };
    }
}

// ----- transfer learning -------------------------------------------------------------

export interface TransferOptions {
    strategy?: 'feature_extraction' | 'fine_tuning' | 'domain_adaptation';
    /** Indices into the network's layers to keep fixed. */
    frozenLayers?: number[];
    /** Layers before this index are kept fixed. */
    fineTuneFromLayer?: number;
    epochs?: number;
}

export interface TransferReport {
    transferredLayers: string[];
    frozenLayers: string[];
    fit: FitReport;
    /** The loss on the target data with the transferred weights, before any training on it. */
    lossBeforeTraining: number;
}

/**
 * A new model for a target task that starts from a source model's layers. Every
 * layer but the output is copied (the target task has its own outputs), along
 * with the source's input scaling. `feature_extraction` trains only the new
 * output layer; `fine_tuning` trains everything not listed as frozen.
 */
export function transferModel(source: SupervisedModel, target: Example[], options: TransferOptions = {}): { model: SupervisedModel; report: TransferReport } {
    if (!source.isBuilt) {
        throw new Error('The source model has not been trained, so there is nothing to transfer');
    }
    if (options.strategy === 'domain_adaptation') {
        throw new Error("The 'domain_adaptation' strategy is not implemented; use 'feature_extraction' or 'fine_tuning'");
    }
    const model = new SupervisedModel({ ...source.options, inputShape: source.network!.inputShape, seed: (source.options.seed ?? 42) + 17 });
    model.build(target);
    model.copyPreprocessingFrom(source);
    const transferred: string[] = [];
    const from = source.network!.layers, to = model.network!.layers;
    to.forEach((layer, i) => {
        if (layer.name === 'output') {
            return;
        }
        const origin = from[i];
        if (origin && origin.name === layer.name && origin.parameters.every((p, k) => p.size === layer.parameters[k].size)) {
            layer.parameters.forEach((p, k) => p.data.set(origin.parameters[k].data));
            transferred.push(layer.name);
        }
    });
    const body = to.map((_, i) => i).slice(0, -1);
    const frozen = options.strategy === 'fine_tuning'
        ? (options.frozenLayers?.length ? options.frozenLayers : body.filter(i => i < (options.fineTuneFromLayer ?? 0)))
        : body;
    model.network!.setFrozen(frozen.filter(i => i < to.length - 1), true);
    const lossBeforeTraining = model.loss(target);
    const fit = model.fit(target, { epochs: options.epochs });
    return {
        model,
        report: { transferredLayers: transferred, frozenLayers: frozen.filter(i => i < to.length - 1).map(i => to[i].name), fit, lossBeforeTraining }
    };
}

// ----- online learning -----------------------------------------------------------------

export interface OnlineOptions {
    model?: ModelOptions;
    /** The learning rate of each single-example update. */
    adaptationRate?: number;
    /** How many recent predictions the windowed accuracy covers. */
    bufferSize?: number;
    seed?: number;
}

export interface OnlineStep {
    /** What the model predicted for this example before learning from it; absent for the very first. */
    predictedBefore?: Prediction;
    correctBefore?: boolean;
    loss: number;
    driftDetected: boolean;
}

/**
 * Learns one example at a time and is scored the way an online learner should
 * be: each example is predicted first and learnt from second (prequential
 * evaluation), so the accuracy it reports is on data it had not seen.
 *
 * A Page-Hinkley test on the error watches for the stream changing under it.
 */
export class OnlineLearner {
    readonly model: SupervisedModel;
    examples = 0;
    private evaluated = 0;
    private correct = 0;
    private errorSum = 0;
    private readonly recent: number[] = [];
    private lossAverage = 0;
    driftsDetected = 0;
    // Page-Hinkley state
    private phMean = 0;
    private phCount = 0;
    private phCumulative = 0;
    private phMinimum = 0;

    constructor(readonly options: OnlineOptions = {}) {
        this.model = new SupervisedModel({
            hidden: [{ units: 12, activation: 'tanh' }],
            ...options.model,
            optimizer: { type: 'adam', learningRate: options.adaptationRate ?? 0.02, ...options.model?.optimizer },
            seed: options.model?.seed ?? options.seed ?? 42
        });
    }

    process(example: Example): OnlineStep {
        let predictedBefore: Prediction | undefined;
        let correctBefore: boolean | undefined;
        let driftDetected = false;
        if (this.model.isBuilt) {
            predictedBefore = this.model.predict(example.input);
            let error: number;
            if (predictedBefore.task === 'classification') {
                correctBefore = predictedBefore.label === example.target
                    || (Array.isArray(example.target) && predictedBefore.classIndex === argmax(toVector(example.target)));
                error = correctBefore ? 0 : 1;
                this.correct += correctBefore ? 1 : 0;
            } else {
                const actual = toVector(example.target), predicted = toVector(predictedBefore.value);
                error = actual.reduce((s, v, i) => s + (v - predicted[i]) * (v - predicted[i]), 0) / actual.length;
            }
            this.evaluated++;
            this.errorSum += error;
            this.recent.push(error);
            if (this.recent.length > Math.max(1, this.options.bufferSize ?? 50)) {
                this.recent.shift();
            }
            driftDetected = this.pageHinkley(error);
        }
        const loss = this.model.learnOne(example);
        this.examples++;
        this.lossAverage = this.examples === 1 ? loss : 0.95 * this.lossAverage + 0.05 * loss;
        return { predictedBefore, correctBefore, loss, driftDetected };
    }

    /** Signals when the error has risen well above its own running mean. */
    private pageHinkley(error: number): boolean {
        const delta = 0.005, threshold = 8, warmUp = 30;
        this.phCount++;
        this.phMean += (error - this.phMean) / this.phCount;
        this.phCumulative += error - this.phMean - delta;
        this.phMinimum = Math.min(this.phMinimum, this.phCumulative);
        if (this.phCount > warmUp && this.phCumulative - this.phMinimum > threshold) {
            this.driftsDetected++;
            this.phMean = 0;
            this.phCount = 0;
            this.phCumulative = 0;
            this.phMinimum = 0;
            return true;
        }
        return false;
    }

    stats() {
        const classification = this.model.task === 'classification';
        const recentError = this.recent.length ? this.recent.reduce((s, v) => s + v, 0) / this.recent.length : undefined;
        return {
            examplesProcessed: this.examples,
            examplesEvaluated: this.evaluated,
            task: this.model.task,
            /** Share of examples predicted correctly before they were learnt from (classification). */
            prequentialAccuracy: classification && this.evaluated ? this.correct / this.evaluated : undefined,
            recentAccuracy: classification && recentError !== undefined ? 1 - recentError : undefined,
            /** Mean squared error of predictions made before learning (regression). */
            prequentialError: !classification && this.evaluated ? this.errorSum / this.evaluated : undefined,
            recentError: !classification ? recentError : undefined,
            averageLoss: this.lossAverage,
            driftsDetected: this.driftsDetected,
            learningRate: this.model.learningRate,
            classes: classification ? this.model.encoder!.labels.slice() : undefined
        };
    }
}

// ----- active learning -------------------------------------------------------------------

export interface ActiveOptions {
    model?: ModelOptions;
    strategy?: 'uncertainty_sampling' | 'query_by_committee' | 'expected_model_change' | 'variance_reduction';
    acquisitionFunction?: 'entropy' | 'margin' | 'least_confident' | 'expected_improvement';
    batchSize?: number;
    /** How much the spread of a batch counts against picking near-duplicates (0 = not at all). */
    diversityWeight?: number;
    committeeSize?: number;
    seed?: number;
}

export interface Query {
    /** Index into the pool that was passed in. */
    index: number;
    input: unknown;
    /** 0 = the model is sure, 1 = it has no idea. */
    uncertainty: number;
}

/**
 * Chooses which unlabeled examples are most worth labelling.
 *
 * A classifier's own probabilities give the uncertainty (entropy, margin or
 * least-confident). With `query_by_committee`, or for regression where a single
 * network has no probabilities, a small committee trained on the labels so far
 * is asked and its disagreement is the uncertainty. Before anything is labelled
 * every example is equally unknown, and the batch is spread out over the pool.
 */
export class ActiveLearner {
    model: SupervisedModel;
    readonly labeled: Example[] = [];
    private committee: SupervisedModel[] = [];

    constructor(readonly options: ActiveOptions = {}) {
        if (options.strategy === 'expected_model_change' || options.strategy === 'variance_reduction') {
            throw new Error(`The '${options.strategy}' strategy is not implemented; use 'uncertainty_sampling' or 'query_by_committee'`);
        }
        if (options.acquisitionFunction === 'expected_improvement') {
            throw new Error("The 'expected_improvement' acquisition function is not implemented; use 'entropy', 'margin' or 'least_confident'");
        }
        this.model = this.newModel(0);
    }

    private newModel(offset: number): SupervisedModel {
        return new SupervisedModel({
            hidden: [{ units: 12, activation: 'tanh' }],
            ...this.options.model,
            seed: (this.options.model?.seed ?? this.options.seed ?? 42) + offset * 31
        });
    }

    private get usesCommittee(): boolean {
        return this.options.strategy === 'query_by_committee' || this.model.task === 'regression';
    }

    private uncertainty(input: unknown): number {
        if (!this.model.isBuilt) {
            return 1;
        }
        if (this.usesCommittee && this.committee.length > 1) {
            const predictions = this.committee.map(m => m.predict(input));
            if (this.model.task === 'classification') {
                const votes = new Array<number>(this.model.encoder!.outputs).fill(0);
                predictions.forEach(p => { votes[p.classIndex!] += 1 / predictions.length; });
                return entropy(votes);
            }
            // Regression: the spread of the committee's answers, squashed into 0..1.
            const values = predictions.map(p => toVector(p.value));
            const mean = values[0].map((_, j) => values.reduce((s, v) => s + v[j], 0) / values.length);
            const variance = values.reduce((s, v) => s + v.reduce((t, x, j) => t + (x - mean[j]) * (x - mean[j]), 0), 0) / values.length;
            return 1 - 1 / (1 + Math.sqrt(variance));
        }
        const p = this.model.predict(input).probabilities!.slice().sort((a, b) => b - a);
        switch (this.options.acquisitionFunction || 'entropy') {
            case 'margin': return 1 - (p[0] - (p[1] ?? 0));
            case 'least_confident': return (1 - p[0]) * p.length / (p.length - 1);
            default: return entropy(p);
        }
    }

    /** The `batchSize` examples of the pool most worth labelling, most uncertain first. */
    query(pool: unknown[], batchSize = this.options.batchSize ?? 5): Query[] {
        const candidates = pool.map((input, index) => ({ index, input, uncertainty: this.uncertainty(input), vector: toVector(input) }));
        const diversityWeight = this.options.diversityWeight ?? (this.model.isBuilt ? 0 : 1);
        const chosen: typeof candidates = [];
        const remaining = candidates.slice();
        let scale = 0;
        for (const a of candidates) {
            scale = Math.max(scale, distance(a.vector, candidates[0].vector));
        }
        while (chosen.length < Math.min(batchSize, pool.length)) {
            let best = 0, bestScore = -Infinity;
            remaining.forEach((c, i) => {
                const anchors = [...chosen.map(x => x.vector), ...(diversityWeight > 0 ? this.labeled.map(e => toVector(e.input)) : [])];
                const spread = anchors.length && scale > 0 ? Math.min(...anchors.map(a => distance(a, c.vector))) / scale : 0;
                const score = c.uncertainty + diversityWeight * spread;
                if (score > bestScore) {
                    bestScore = score;
                    best = i;
                }
            });
            chosen.push(remaining.splice(best, 1)[0]);
        }
        return chosen.map(({ index, input, uncertainty }) => ({ index, input, uncertainty }));
    }

    /** Add labels and retrain on everything labelled so far. */
    addLabels(examples: Example[]): { fit: FitReport; metrics: Metrics; labeled: number } {
        this.labeled.push(...examples);
        this.model = this.newModel(0);
        const fit = this.model.fit(this.labeled);
        this.committee = [];
        if (this.usesCommittee) {
            const size = Math.max(2, this.options.committeeSize ?? 3);
            for (let i = 1; i <= size; i++) {
                const member = this.newModel(i);
                member.fit(this.labeled);
                this.committee.push(member);
            }
        }
        return { fit, metrics: this.model.evaluate(this.labeled), labeled: this.labeled.length };
    }
}
