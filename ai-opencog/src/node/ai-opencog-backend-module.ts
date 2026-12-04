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

import { ContainerModule } from 'inversify';
import { installNodeSystemProbe } from './system-probe';
import { ConnectionHandler, RpcConnectionHandler } from '@theia/core/lib/common/messaging';
import { 
    OPENCOG_SERVICE_PATH,
    KNOWLEDGE_MANAGEMENT_SERVICE_PATH,
    DEDUCTIVE_REASONING_SERVICE_PATH,
    INDUCTIVE_REASONING_SERVICE_PATH,
    ABDUCTIVE_REASONING_SERVICE_PATH,
    SUPERVISED_LEARNING_SERVICE_PATH,
    UNSUPERVISED_LEARNING_SERVICE_PATH,
    REINFORCEMENT_LEARNING_SERVICE_PATH,
    DISTRIBUTED_REASONING_SERVICE_PATH,
    PRODUCTION_OPTIMIZATION_SERVICE_PATH
} from '../common';
import {
    OpenCogServiceSymbol,
    KnowledgeManagementServiceSymbol,
    DeductiveReasoningServiceSymbol,
    InductiveReasoningServiceSymbol,
    AbductiveReasoningServiceSymbol,
    SupervisedLearningServiceSymbol,
    UnsupervisedLearningServiceSymbol,
    ReinforcementLearningServiceSymbol,
    AdvancedLearningServiceSymbol,
    DistributedReasoningServiceSymbol,
    ProductionOptimizationServiceSymbol
} from '../common/service-symbols';
import { AdvancedLearningService, ADVANCED_LEARNING_SERVICE_PATH } from '../common/advanced-learning-service';
import { AtomSpaceService } from './atomspace-service';
import { KnowledgeManagementServiceImpl } from './knowledge-management-service-impl';
// Phase 2 backend components
import { CodeAnalysisAgent } from './code-analysis-agent';
import { Agent } from '@theia/ai-core/lib/common/agent';
// Phase 3 reasoning engines
import { PLNReasoningEngine, PatternMatchingEngine, CodeAnalysisReasoningEngine } from './reasoning-engines';
// Phase 3 reasoning services
import { DeductiveReasoningServiceImpl } from './deductive-reasoning-service';
import { InductiveReasoningServiceImpl } from './inductive-reasoning-service';
import { AbductiveReasoningServiceImpl } from './abductive-reasoning-service';
// Phase 3 learning services
import { SupervisedLearningServiceImpl } from './supervised-learning-service';
import { UnsupervisedLearningServiceImpl } from './unsupervised-learning-service';
import { ReinforcementLearningServiceImpl } from './reinforcement-learning-service';
import { AdvancedLearningServiceImpl } from './advanced-learning-service';
// Phase 5 distributed reasoning
import { DistributedReasoningServiceImpl } from './distributed-reasoning-service-impl';
// Phase 5 production optimization
import { telemetry } from '../common/telemetry';
import { ProductionOptimizationServiceImpl } from './production-optimization-service-impl';
// Phase 7 analytics services
import { CodeAnalyticsServiceImpl } from './analytics/code-analytics-service-impl';
import { CognitiveAnalyticsServiceImpl } from './analytics/cognitive-analytics-service-impl';
import { InsightGenerationServiceImpl } from './analytics/insight-generation-service-impl';
import { 
    CodeAnalyticsService, 
    CodeAnalyticsServicePath,
    CognitiveAnalyticsService,
    CognitiveAnalyticsServicePath,
    InsightGenerationService,
    InsightGenerationServicePath
} from '../common/analytics';

// The monitoring services measure this process through the operating system.
installNodeSystemProbe();

export default new ContainerModule(bind => {
    bind(OpenCogServiceSymbol).to(AtomSpaceService).inSingletonScope();
    bind(KnowledgeManagementServiceSymbol).to(KnowledgeManagementServiceImpl).inSingletonScope();
    
    // Phase 2: Bind node-based code analysis agent
    bind(CodeAnalysisAgent).toSelf().inSingletonScope();
    bind(Agent).toService(CodeAnalysisAgent);
    
    // Phase 3: Bind reasoning engines
    bind(PLNReasoningEngine).toSelf().inSingletonScope();
    bind(PatternMatchingEngine).toSelf().inSingletonScope();
    bind(CodeAnalysisReasoningEngine).toSelf().inSingletonScope();
    
    // Phase 3: Bind reasoning services
    bind(DeductiveReasoningServiceSymbol).to(DeductiveReasoningServiceImpl).inSingletonScope();
    bind(InductiveReasoningServiceSymbol).to(InductiveReasoningServiceImpl).inSingletonScope();
    bind(AbductiveReasoningServiceSymbol).to(AbductiveReasoningServiceImpl).inSingletonScope();
    
    // Phase 3: Bind learning services
    bind(SupervisedLearningServiceSymbol).to(SupervisedLearningServiceImpl).inSingletonScope();
    bind(UnsupervisedLearningServiceSymbol).to(UnsupervisedLearningServiceImpl).inSingletonScope();
    bind(ReinforcementLearningServiceSymbol).to(ReinforcementLearningServiceImpl).inSingletonScope();
    
    // Phase 5: Bind advanced learning service
    bind(AdvancedLearningServiceSymbol).to(AdvancedLearningServiceImpl).inSingletonScope();
    
    // Phase 5: Bind distributed reasoning service
    bind(DistributedReasoningServiceSymbol).to(DistributedReasoningServiceImpl).inSingletonScope();
    
    // Phase 5: Bind production optimization service
    bind(ProductionOptimizationServiceSymbol).to(ProductionOptimizationServiceImpl).inSingletonScope()
        .onActivation((ctx, service: ProductionOptimizationServiceImpl) => {
            // Each cognitive service is judged healthy by a real call on it, resolved when the check runs.
            const get = <T>(id: symbol) => ctx.container.get<T>(id);
            // With OPENCOG_SERVER_URL set this probe talks to the CogServer, and fails while it is unreachable.
            service.registerHealthProbe('opencog-service', async () => get<any>(OpenCogServiceSymbol).describeAtomStore());
            service.registerHealthProbe('knowledge-management', async () => ({ graphs: (await get<any>(KnowledgeManagementServiceSymbol).getKnowledgeGraphs()).length }));
            service.registerHealthProbe('reasoning-engines', async () => {
                await get<any>(DeductiveReasoningServiceSymbol);
                await get<any>(InductiveReasoningServiceSymbol);
                await get<any>(AbductiveReasoningServiceSymbol);
                const engines = telemetry.reasoningEngines().map(id => ({ id, ...telemetry.reasoningStats(id) }));
                const calls = engines.reduce((sum, e) => sum + e.totalInferences, 0);
                const failures = engines.reduce((sum, e) => sum + e.failedInferences, 0);
                // Degraded when more than half of the reasoning calls recorded so far failed.
                return { calls, failures, degraded: calls >= 5 && failures / calls > 0.5 };
            });
            service.registerHealthProbe('learning-services', async () => ({ models: (await get<any>(AdvancedLearningServiceSymbol).getStats()).totalModels }));
            service.registerHealthProbe('distributed-reasoning', async () => {
                const health = await get<any>(DistributedReasoningServiceSymbol).healthCheck();
                return { issues: health.issues ?? [], degraded: !health.healthy };
            });
            return service;
        });
    
    // Phase 7: Bind analytics services
    bind(CodeAnalyticsService).to(CodeAnalyticsServiceImpl).inSingletonScope();
    bind(CognitiveAnalyticsService).to(CognitiveAnalyticsServiceImpl).inSingletonScope();
    bind(InsightGenerationService).to(InsightGenerationServiceImpl).inSingletonScope();
    
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(OPENCOG_SERVICE_PATH, () =>
            ctx.container.get(OpenCogServiceSymbol)
        )
    ).inSingletonScope();

    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(KNOWLEDGE_MANAGEMENT_SERVICE_PATH, () =>
            ctx.container.get(KnowledgeManagementServiceSymbol)
        )
    ).inSingletonScope();
    
    // Phase 3: Bind reasoning service connection handlers
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(DEDUCTIVE_REASONING_SERVICE_PATH, () =>
            ctx.container.get(DeductiveReasoningServiceSymbol)
        )
    ).inSingletonScope();
    
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(INDUCTIVE_REASONING_SERVICE_PATH, () =>
            ctx.container.get(InductiveReasoningServiceSymbol)
        )
    ).inSingletonScope();
    
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(ABDUCTIVE_REASONING_SERVICE_PATH, () =>
            ctx.container.get(AbductiveReasoningServiceSymbol)
        )
    ).inSingletonScope();
    
    // Phase 3: Bind learning service connection handlers
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(SUPERVISED_LEARNING_SERVICE_PATH, () =>
            ctx.container.get(SupervisedLearningServiceSymbol)
        )
    ).inSingletonScope();
    
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(UNSUPERVISED_LEARNING_SERVICE_PATH, () =>
            ctx.container.get(UnsupervisedLearningServiceSymbol)
        )
    ).inSingletonScope();
    
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(REINFORCEMENT_LEARNING_SERVICE_PATH, () =>
            ctx.container.get(ReinforcementLearningServiceSymbol)
        )
    ).inSingletonScope();
    
    // Phase 5: Bind advanced learning service connection handler
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(ADVANCED_LEARNING_SERVICE_PATH, () =>
            ctx.container.get(AdvancedLearningServiceSymbol)
        )
    ).inSingletonScope();
    
    // Phase 5: Bind distributed reasoning service connection handler
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(DISTRIBUTED_REASONING_SERVICE_PATH, () =>
            ctx.container.get(DistributedReasoningServiceSymbol)
        )
    ).inSingletonScope();
    
    // Phase 5: Bind production optimization service connection handler
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(PRODUCTION_OPTIMIZATION_SERVICE_PATH, () =>
            ctx.container.get(ProductionOptimizationServiceSymbol)
        )
    ).inSingletonScope();
    
    // Phase 7: Bind analytics service connection handlers
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(CodeAnalyticsServicePath, () =>
            ctx.container.get(CodeAnalyticsService)
        )
    ).inSingletonScope();
    
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(CognitiveAnalyticsServicePath, () =>
            ctx.container.get(CognitiveAnalyticsService)
        )
    ).inSingletonScope();
    
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(InsightGenerationServicePath, () =>
            ctx.container.get(InsightGenerationService)
        )
    ).inSingletonScope();
});