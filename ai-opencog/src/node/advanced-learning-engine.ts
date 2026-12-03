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

import {
    AdvancedLearningData,
    AdvancedLearningModel,
    AdvancedLearningResult,
    AdvancedLearningType
} from '../common/opencog-types';
import { Architecture, Example, Metrics, ModelOptions, Prediction, SupervisedModel } from '../common/ml/models';
import { telemetry } from '../common/telemetry';
import { ActiveLearner, Ensemble, MetaLearner, OnlineLearner, transferModel } from '../common/ml/algorithms';

type Kind = 'network' | 'ensemble' | 'meta' | 'transfer' | 'online' | 'active';

interface Entry {
    record: AdvancedLearningModel;
    kind: Kind;
    network?: SupervisedModel;
    ensemble?: Ensemble;
    meta?: MetaLearner;
    online?: OnlineLearner;
    active?: ActiveLearner;
    /** Everything this model has been trained on, for models that retrain on the whole set. */
    seen: Example[];
    trainingTime: number;
}

const KINDS: Partial<Record<AdvancedLearningType, Kind>> = {
    deep_neural_network: 'network',
    convolutional_neural_network: 'network',
    recurrent_neural_network: 'network',
    transformer: 'network',
    meta_learning: 'meta',
    transfer_learning: 'transfer',
    ensemble_learning: 'ensemble',
    ensemble: 'ensemble',
    online_learning: 'online',
    online: 'online',
    active_learning: 'active',
    active: 'active'
};

const ARCHITECTURES: Partial<Record<AdvancedLearningType, Architecture>> = {
    deep_neural_network: 'feedforward',
    convolutional_neural_network: 'cnn',
    recurrent_neural_network: 'rnn',
    transformer: 'transformer'
};

const CAPABILITIES: Record<Kind, string[]> = {
    network: ['train', 'predict', 'evaluate', 'incremental_update'],
    ensemble: ['train', 'ensemble_prediction', 'evaluate', 'member_agreement'],
    meta: ['meta_training', 'few_shot_adaptation', 'predict'],
    transfer: ['transfer_learning', 'feature_extraction', 'fine_tuning', 'predict', 'evaluate'],
    online: ['online_update', 'prequential_evaluation', 'drift_detection', 'predict'],
    active: ['active_query', 'uncertainty_sampling', 'query_by_committee', 'predict']
};

/**
 * Read a configuration, in any of the forms callers use, as options for a model.
 *
 * A NeuralNetworkConfig lists layers the way Keras does, ending with the output
 * layer. Here the output layer is sized from the data (the number of classes, or
 * the width of a regression target), so the last dense layer of such a list is
 * taken to be that output layer and the dense layers before it are the hidden ones.
 */
export function toModelOptions(config: any, type?: AdvancedLearningType): { options: ModelOptions; notes: string[] } {
    const notes: string[] = [];
    const c = config || {};
    const byConfigType: Record<string, Architecture> = { feedforward: 'feedforward', cnn: 'cnn', rnn: 'rnn', lstm: 'rnn', gru: 'rnn', transformer: 'transformer' };
    const architecture: Architecture = (typeof c.type === 'string' && byConfigType[c.type]) || (type && ARCHITECTURES[type]) || c.architecture || 'feedforward';
    const options: ModelOptions = { architecture };

    if (Array.isArray(c.layers)) {
        const dense = c.layers.filter((l: any) => l && l.type === 'dense' && l.units > 0);
        const endsWithDense = c.layers.length > 0 && c.layers[c.layers.length - 1]?.type === 'dense';
        options.hidden = (endsWithDense ? dense.slice(0, -1) : dense).map((l: any) => ({ units: l.units, activation: l.activation || 'relu' }));
        for (const layer of c.layers) {
            if (!layer) { continue; }
            switch (layer.type) {
                case 'dense':
                    break;
                case 'conv2d':
                    options.filters = layer.filters ?? options.filters;
                    if (layer.kernelSize !== undefined) {
                        options.kernel = Array.isArray(layer.kernelSize) ? [layer.kernelSize[0], layer.kernelSize[1]] : [layer.kernelSize, layer.kernelSize];
                    }
                    break;
                case 'lstm':
                case 'gru':
                    options.recurrentUnits = layer.units ?? options.recurrentUnits;
                    notes.push(`The '${layer.type}' layer is run as a plain (Elman) recurrent layer: gated cells are not implemented`);
                    break;
                case 'attention':
                    options.modelDim = layer.units ?? options.modelDim;
                    break;
                default:
                    notes.push(`The '${layer.type}' layer is not implemented and was left out`);
            }
        }
    } else if (Array.isArray(c.hidden)) {
        options.hidden = c.hidden.map((h: any) => typeof h === 'number' ? { units: h, activation: 'relu' } : h);
    } else if (Array.isArray(c.hiddenLayers)) {
        options.hidden = c.hiddenLayers.map((units: number) => ({ units, activation: c.activation || 'relu' }));
    }
    if (typeof c.type === 'string' && (c.type === 'lstm' || c.type === 'gru') && !notes.some(n => n.includes('Elman'))) {
        notes.push(`A '${c.type}' network is run as a plain (Elman) recurrent network: gated cells are not implemented`);
    }

    if (Array.isArray(c.inputShape) && c.inputShape.length > 0) {
        options.inputShape = c.inputShape;
    }
    if (c.optimizer && typeof c.optimizer === 'object') {
        const type = String(c.optimizer.type || 'adam').toLowerCase();
        if (type !== 'adam' && type !== 'sgd') {
            notes.push(`The '${c.optimizer.type}' optimizer is not implemented; Adam is used`);
        }
        options.optimizer = { ...c.optimizer, type: type === 'sgd' ? 'sgd' : 'adam' };
    } else if (typeof c.learningRate === 'number') {
        options.optimizer = { learningRate: c.learningRate };
    }
    for (const key of ['epochs', 'batchSize', 'seed', 'filters', 'recurrentUnits', 'modelDim', 'tolerance', 'patience'] as const) {
        if (typeof c[key] === 'number') {
            (options as any)[key] = c[key];
        }
    }
    return { options, notes };
}

function toExample(datum: AdvancedLearningData | Example): Example {
    return { input: (datum as any).input, target: (datum as any).target };
}

/**
 * Every advanced-learning model the backend holds, and the real algorithm behind
 * each one. The services that expose advanced learning keep no logic of their
 * own: they hand the call to this class, which trains, predicts and measures
 * with the networks in `common/ml`.
 */
export class AdvancedLearningEngine {

    private readonly entries = new Map<string, Entry>();
    private nextId = 1;

    // ----- lifecycle -----------------------------------------------------------

    create(type: AdvancedLearningType, config: any, idPrefix = 'adv_model'): AdvancedLearningModel {
        const kind = KINDS[type];
        if (!kind) {
            throw new Error(`'${type}' is not implemented. Implemented: ${Object.keys(KINDS).join(', ')}`);
        }
        const { options, notes } = toModelOptions(kind === 'ensemble' ? {} : (config?.model ?? config), type);
        const id = `${idPrefix}_${this.nextId++}`;
        const now = Date.now();
        const entry: Entry = {
            kind,
            seen: [],
            trainingTime: 0,
            record: {
                id,
                type,
                algorithm: type,
                config,
                parameters: config,
                state: { trained: false },
                version: 1,
                created: now,
                lastUpdated: now,
                status: 'initialized',
                metrics: {},
                performance: { trainingAccuracy: 0, validationAccuracy: 0, convergenceMetrics: {} },
                capabilities: CAPABILITIES[kind],
                metadata: { datasetSize: 0, epochs: 0, parameters: 0, memoryUsage: 0, notes }
            }
        };
        const seed = typeof config?.seed === 'number' ? config.seed : undefined;
        switch (kind) {
            case 'network':
                entry.network = new SupervisedModel(options);
                break;
            case 'ensemble': {
                const members = Array.isArray(config?.baseModels) && config.baseModels.length
                    ? config.baseModels.map((base: any) => {
                        const converted = toModelOptions(base);
                        notes.push(...converted.notes);
                        return converted.options;
                    })
                    : (typeof config?.ensembleSize === 'number'
                        ? Array.from({ length: Math.max(2, config.ensembleSize) }, (_, i) => ({ hidden: [{ units: 8 + 2 * (i % 4), activation: 'tanh' }] } as ModelOptions))
                        : undefined);
                entry.ensemble = new Ensemble({ strategy: config?.strategy, combiningMethod: config?.combiningMethod, weights: config?.weights, members, seed });
                break;
            }
            case 'meta':
                if (config?.algorithm && config.algorithm !== 'reptile') {
                    notes.push(`'${config.algorithm}' is not implemented; Reptile, a first-order meta-learner of the same family, is used`);
                }
                entry.meta = new MetaLearner({
                    model: config?.model ? options : undefined,
                    innerLearningRate: config?.innerLearningRate,
                    outerLearningRate: config?.outerLearningRate,
                    innerSteps: config?.innerSteps,
                    supportSetSize: config?.supportSetSize,
                    metaEpochs: config?.metaEpochs,
                    seed
                });
                break;
            case 'transfer':
                // The model is made when it is given target data: it starts from the source model as it is then.
                break;
            case 'online':
                if (config?.algorithm && !['sgd', 'online_gradient_descent'].includes(config.algorithm)) {
                    notes.push(`'${config.algorithm}' is not implemented; online gradient descent is used`);
                }
                entry.online = new OnlineLearner({ model: config?.model ? options : undefined, adaptationRate: config?.adaptationRate, bufferSize: config?.bufferSize, seed });
                break;
            case 'active':
                entry.active = new ActiveLearner({
                    model: config?.model ? options : undefined,
                    strategy: config?.strategy,
                    acquisitionFunction: config?.acquisitionFunction,
                    batchSize: config?.batchSize,
                    diversityWeight: config?.diversityWeight,
                    seed
                });
                break;
        }
        this.entries.set(id, entry);
        return entry.record;
    }

    private entry(id: string, kind?: Kind): Entry {
        const entry = this.entries.get(id);
        if (!entry) {
            throw new Error(`Model not found: ${id}`);
        }
        if (kind && entry.kind !== kind) {
            throw new Error(`Model ${id} is a ${entry.record.type} model, not a ${kind} one`);
        }
        return entry;
    }

    get(id: string): AdvancedLearningModel | undefined {
        return this.entries.get(id)?.record;
    }

    has(id: string): boolean {
        return this.entries.has(id);
    }

    list(type?: AdvancedLearningType): AdvancedLearningModel[] {
        const records = Array.from(this.entries.values(), e => e.record);
        return type ? records.filter(r => r.type === type) : records;
    }

    delete(id: string): boolean {
        return this.entries.delete(id);
    }

    // ----- shared bookkeeping --------------------------------------------------------

    /** The model that answers predictions for an entry, if it has one yet. */
    private predictor(entry: Entry): { predict(input: unknown): Prediction; evaluate(examples: Example[]): Metrics } | undefined {
        switch (entry.kind) {
            case 'ensemble': return entry.ensemble!.task ? entry.ensemble : undefined;
            case 'meta': return entry.meta!.model.isBuilt ? entry.meta!.model : undefined;
            case 'online': return entry.online!.model.isBuilt ? entry.online!.model : undefined;
            case 'active': return entry.active!.model.isBuilt ? entry.active!.model : undefined;
            default: return entry.network?.isBuilt ? entry.network : undefined;
        }
    }

    private parameterCount(entry: Entry): number {
        return entry.ensemble?.parameterCount ?? entry.meta?.model.parameterCount ?? entry.online?.model.parameterCount
            ?? entry.active?.model.parameterCount ?? entry.network?.parameterCount ?? 0;
    }

    private result(entry: Entry, started: number, metrics: Partial<Metrics> & Record<string, any>, extra: Partial<AdvancedLearningResult> = {}): AdvancedLearningResult {
        const elapsed = Date.now() - started;
        const { predictions, confusionMatrix, labels, examples, task, ...numbers } = metrics as any;
        const record = entry.record;
        const quality = task === 'regression' ? numbers.r2 : numbers.accuracy;
        record.lastUpdated = Date.now();
        record.status = 'trained';
        record.metadata.parameters = this.parameterCount(entry);
        // Weights are 64-bit floats.
        record.metadata.memoryUsage = record.metadata.parameters * 8;
        record.state = { trained: true, task, classes: labels, parameters: record.metadata.parameters };
        if (quality !== undefined) {
            record.accuracy = quality;
        }
        record.metrics = { ...numbers, task };
        return {
            success: true,
            modelId: record.id,
            algorithm: record.type,
            metrics: { loss: numbers.loss ?? 0, ...numbers, task, trainingTime: elapsed },
            predictions,
            modelState: record.state,
            metadata: { confusionMatrix, labels, examples, notes: record.metadata.notes },
            ...extra
        };
    }

    private afterTraining(entry: Entry, started: number, datasetSize: number, epochs: number, quality: number | undefined,
        losses?: { initialLoss: number; finalLoss: number }): void {
        const elapsed = Date.now() - started;
        telemetry.recordLearning(entry.record.type, { samples: datasetSize, trainingTimeMs: elapsed, accuracy: quality, ...losses });
        entry.trainingTime += elapsed;
        entry.record.trainingTime = entry.trainingTime;
        entry.record.metadata.datasetSize = datasetSize;
        entry.record.metadata.epochs += epochs;
        if (quality !== undefined) {
            entry.record.performance.trainingAccuracy = quality;
        }
    }

    private static quality(metrics: Metrics): number | undefined {
        return metrics.task === 'regression' ? metrics.r2 : metrics.accuracy;
    }

    // ----- training, prediction, evaluation ------------------------------------------------

    /** Train a model on labelled data. What "train" means follows from the model's kind. */
    train(id: string, data: Array<AdvancedLearningData | Example>): AdvancedLearningResult {
        const entry = this.entry(id);
        const examples = data.map(toExample);
        const started = Date.now();
        switch (entry.kind) {
            case 'network': {
                const fit = entry.network!.fit(examples);
                const metrics = entry.network!.evaluate(examples);
                entry.seen.push(...examples);
                this.afterTraining(entry, started, entry.seen.length, fit.epochs, AdvancedLearningEngine.quality(metrics), { initialLoss: fit.initialLoss, finalLoss: fit.loss });
                entry.record.performance.convergenceMetrics = { initialLoss: fit.initialLoss, finalLoss: fit.loss, epochs: fit.epochs };
                return this.result(entry, started, { ...metrics, convergence: fit.converged, epochs: fit.epochs, initialLoss: fit.initialLoss });
            }
            case 'ensemble': {
                entry.seen = examples;
                const fit = entry.ensemble!.fit(examples);
                this.afterTraining(entry, started, examples.length, Math.max(...fit.memberReports.map(r => r.epochs)), AdvancedLearningEngine.quality(fit.metrics));
                entry.record.metadata.ensembleSize = entry.ensemble!.members.length;
                return this.result(entry, started, { ...fit.metrics, memberWeights: fit.weights, members: fit.memberReports.length });
            }
            case 'meta':
                // A flat list is one task.
                return this.metaTrain(id, [data]);
            case 'transfer':
                return this.transfer(id, data);
            case 'online': {
                let last: AdvancedLearningResult | undefined;
                for (const datum of data) {
                    last = this.onlineUpdate(id, datum);
                }
                if (!last) {
                    throw new Error('No training examples were given');
                }
                return last;
            }
            case 'active':
                return this.addLabels(id, data);
        }
    }

    predict(id: string, input: unknown): AdvancedLearningResult {
        const entry = this.entry(id);
        const predictor = this.predictor(entry);
        if (!predictor) {
            throw new Error(`Model ${id} has not been trained yet`);
        }
        const started = Date.now();
        const prediction = predictor.predict(input);
        return {
            success: true,
            modelId: id,
            algorithm: entry.record.type,
            // `accuracy` is not known for one unlabeled input; what is known is the model's confidence in its answer.
            metrics: { loss: 0, confidence: prediction.confidence, trainingTime: Date.now() - started },
            predictions: [prediction],
            modelState: entry.record.state
        };
    }

    evaluate(id: string, data: Array<AdvancedLearningData | Example>): AdvancedLearningResult {
        const entry = this.entry(id);
        const predictor = this.predictor(entry);
        if (!predictor) {
            throw new Error(`Model ${id} has not been trained yet`);
        }
        const started = Date.now();
        const metrics = predictor.evaluate(data.map(toExample));
        const quality = AdvancedLearningEngine.quality(metrics);
        if (quality !== undefined) {
            entry.record.performance.validationAccuracy = quality;
            telemetry.recordValidation(entry.record.type, quality);
        }
        const trainedStatus = entry.record.status;
        const result = this.result(entry, started, metrics);
        entry.record.status = trainedStatus;
        return result;
    }

    /** Learn from more data without starting over. */
    update(id: string, data: Array<AdvancedLearningData | Example>): AdvancedLearningResult {
        const entry = this.entry(id);
        if (entry.kind === 'ensemble') {
            // An ensemble's members are resampled from the whole set, so it retrains on everything seen.
            const all = [...entry.seen, ...data.map(toExample)];
            const result = this.train(id, all);
            entry.record.version++;
            return result;
        }
        const result = this.train(id, data);
        entry.record.version++;
        return result;
    }

    // ----- meta-learning ----------------------------------------------------------------------

    metaTrain(id: string, tasks: Array<Array<AdvancedLearningData | Example>>): AdvancedLearningResult {
        const entry = this.entry(id, 'meta');
        const started = Date.now();
        const report = entry.meta!.metaTrain(tasks.map(task => task.map(toExample)));
        this.afterTraining(entry, started, tasks.reduce((n, t) => n + t.length, 0), report.metaEpochs, undefined,
            { initialLoss: report.queryLossBefore, finalLoss: report.queryLossAfter });
        entry.record.performance.convergenceMetrics = { queryLossBefore: report.queryLossBefore, queryLossAfter: report.queryLossAfter };
        entry.record.metadata.tasksLearned = (entry.record.metadata.tasksLearned || 0) + report.tasks;
        return this.result(entry, started, {
            task: entry.meta!.model.task,
            loss: report.queryLossAfter,
            queryLossBefore: report.queryLossBefore,
            queryLossAfter: report.queryLossAfter,
            tasks: report.tasks,
            metaEpochs: report.metaEpochs,
            convergence: report.queryLossAfter < report.queryLossBefore
        });
    }

    adapt(id: string, taskData: Array<AdvancedLearningData | Example>, shots: number): AdvancedLearningResult {
        const entry = this.entry(id, 'meta');
        const started = Date.now();
        const adapted = entry.meta!.adapt(taskData.map(toExample), shots);
        const status = entry.record.status;
        const result = this.result(entry, started, {
            ...adapted.metrics,
            shots: adapted.supportSize,
            queryExamples: adapted.querySize,
            lossBeforeAdaptation: adapted.lossBefore,
            lossAfterAdaptation: adapted.lossAfter
        });
        entry.record.status = status;
        return result;
    }

    // ----- transfer learning ------------------------------------------------------------------

    transfer(id: string, targetData: Array<AdvancedLearningData | Example>): AdvancedLearningResult {
        const entry = this.entry(id, 'transfer');
        const config = entry.record.config || {};
        const sourceEntry = typeof config.sourceModel === 'string' ? this.entries.get(config.sourceModel) : undefined;
        const source = sourceEntry?.network ?? sourceEntry?.online?.model ?? sourceEntry?.active?.model ?? sourceEntry?.meta?.model;
        if (!source) {
            throw new Error(`Transfer needs a trained source model: '${config.sourceModel}' is not a model this service holds`);
        }
        const started = Date.now();
        const examples = targetData.map(toExample);
        const { model, report } = transferModel(source, examples, {
            strategy: config.transferStrategy,
            frozenLayers: config.frozenLayers,
            fineTuneFromLayer: config.fineTuneFromLayer,
            epochs: config.epochs
        });
        entry.network = model;
        entry.seen = examples;
        const metrics = model.evaluate(examples);
        this.afterTraining(entry, started, examples.length, report.fit.epochs, AdvancedLearningEngine.quality(metrics),
            { initialLoss: report.lossBeforeTraining, finalLoss: report.fit.loss });
        entry.record.metadata.transferredLayers = report.transferredLayers;
        entry.record.metadata.frozenLayers = report.frozenLayers;
        return this.result(entry, started, {
            ...metrics,
            convergence: report.fit.converged,
            epochs: report.fit.epochs,
            lossBeforeTraining: report.lossBeforeTraining,
            transferredLayers: report.transferredLayers,
            frozenLayers: report.frozenLayers
        });
    }

    // ----- online learning ----------------------------------------------------------------------

    onlineUpdate(id: string, datum: AdvancedLearningData | Example): AdvancedLearningResult {
        const entry = this.entry(id, 'online');
        const started = Date.now();
        const step = entry.online!.process(toExample(datum));
        const stats = entry.online!.stats();
        this.afterTraining(entry, started, stats.examplesProcessed, 0, stats.prequentialAccuracy);
        return this.result(entry, started, {
            task: stats.task,
            loss: step.loss,
            accuracy: stats.prequentialAccuracy,
            recentAccuracy: stats.recentAccuracy,
            prequentialError: stats.prequentialError,
            correctBeforeUpdate: step.correctBefore,
            driftDetected: step.driftDetected,
            examplesProcessed: stats.examplesProcessed,
            labels: stats.classes,
            predictions: step.predictedBefore ? [step.predictedBefore] : []
        });
    }

    onlineStats(id: string) {
        return this.entry(id, 'online').online!.stats();
    }

    // ----- active learning ------------------------------------------------------------------------

    query(id: string, pool: unknown[], batchSize?: number) {
        return this.entry(id, 'active').active!.query(pool, batchSize);
    }

    addLabels(id: string, labeled: Array<AdvancedLearningData | Example>): AdvancedLearningResult {
        const entry = this.entry(id, 'active');
        const started = Date.now();
        const outcome = entry.active!.addLabels(labeled.map(toExample));
        entry.seen = entry.active!.labeled.slice();
        this.afterTraining(entry, started, outcome.labeled, outcome.fit.epochs, AdvancedLearningEngine.quality(outcome.metrics));
        return this.result(entry, started, { ...outcome.metrics, labeledExamples: outcome.labeled, convergence: outcome.fit.converged });
    }

    // ----- statistics ---------------------------------------------------------------------------------

    stats() {
        const records = this.list();
        const typeDistribution: Record<string, number> = {};
        const sums: Record<string, { total: number; count: number }> = {};
        let totalTrainingTime = 0, memoryUsage = 0;
        for (const record of records) {
            typeDistribution[record.type] = (typeDistribution[record.type] || 0) + 1;
            // Only models that have been measured count toward an average.
            if (record.accuracy !== undefined) {
                const sum = sums[record.type] || (sums[record.type] = { total: 0, count: 0 });
                sum.total += record.accuracy;
                sum.count++;
            }
            totalTrainingTime += record.trainingTime || 0;
            memoryUsage += record.metadata.memoryUsage;
        }
        const averageAccuracy: Record<string, number> = {};
        for (const type of Object.keys(sums)) {
            averageAccuracy[type] = sums[type].total / sums[type].count;
        }
        return {
            totalModels: records.length,
            typeDistribution: typeDistribution as Record<AdvancedLearningType, number>,
            averageAccuracy: averageAccuracy as Record<AdvancedLearningType, number>,
            totalTrainingTime,
            memoryUsage
        };
    }
}
