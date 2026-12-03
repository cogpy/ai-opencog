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

import { injectable } from '@theia/core/shared/inversify';
import { AdvancedLearningService } from '../common/advanced-learning-service';
import {
    AdvancedLearningType,
    AdvancedLearningData,
    AdvancedLearningResult,
    AdvancedLearningModel,
    TensorData,
    Tensor3D
} from '../common/opencog-types';
import { AdvancedLearningEngine } from './advanced-learning-engine';

/**
 * Backend implementation of the Advanced Learning Service.
 *
 * Every method hands its call to the AdvancedLearningEngine, which trains and
 * measures real models. Nothing here produces a number of its own: an accuracy
 * this service reports was measured on the data it was given.
 */
@injectable()
export class AdvancedLearningServiceImpl implements AdvancedLearningService {

    protected readonly engine = new AdvancedLearningEngine();

    async createAdvancedModel(type: AdvancedLearningType, config: any): Promise<AdvancedLearningModel> {
        return this.engine.create(type, config);
    }

    async trainAdvancedModel(modelId: string, data: AdvancedLearningData[]): Promise<AdvancedLearningResult> {
        return this.engine.train(modelId, data);
    }

    async predict(modelId: string, input: TensorData | Tensor3D | any): Promise<AdvancedLearningResult> {
        return this.engine.predict(modelId, input);
    }

    async evaluateModel(modelId: string, testData: AdvancedLearningData[]): Promise<AdvancedLearningResult> {
        return this.engine.evaluate(modelId, testData);
    }

    async updateModel(modelId: string, data: AdvancedLearningData[]): Promise<AdvancedLearningResult> {
        return this.engine.update(modelId, data);
    }

    async getModelInfo(modelId: string): Promise<AdvancedLearningModel | undefined> {
        return this.engine.get(modelId);
    }

    async listModels(type?: AdvancedLearningType): Promise<AdvancedLearningModel[]> {
        return this.engine.list(type);
    }

    async deleteModel(modelId: string): Promise<boolean> {
        return this.engine.delete(modelId);
    }

    async getStats(): Promise<{
        totalModels: number;
        typeDistribution: Record<AdvancedLearningType, number>;
        averagePerformance: Record<AdvancedLearningType, number>;
        memoryUsage: number;
    }> {
        const stats = this.engine.stats();
        return {
            totalModels: stats.totalModels,
            typeDistribution: stats.typeDistribution,
            averagePerformance: stats.averageAccuracy,
            memoryUsage: stats.memoryUsage
        };
    }
}
