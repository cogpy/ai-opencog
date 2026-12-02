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

import { ContainerModule } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { CommandContribution, MenuContribution } from '@theia/core/lib/common';
import { 
    OpenCogService,
    KnowledgeManagementService,
    DeductiveReasoningService,
    InductiveReasoningService,
    AbductiveReasoningService,
    SupervisedLearningService,
    UnsupervisedLearningService,
    ReinforcementLearningService,
    ProductionOptimizationService,
    ProductionDeploymentService,
    ProductionMonitoringService,
    CommunityEnhancementService,
    OpenCogServiceSymbol,
    KnowledgeManagementServiceSymbol,
    DeductiveReasoningServiceSymbol,
    InductiveReasoningServiceSymbol,
    AbductiveReasoningServiceSymbol,
    SupervisedLearningServiceSymbol,
    UnsupervisedLearningServiceSymbol,
    ReinforcementLearningServiceSymbol,
    AdvancedLearningServiceSymbol,
    ProductionOptimizationServiceSymbol,
    ProductionConfigurationServiceSymbol,
    ProductionDeploymentServiceSymbol,
    ProductionMonitoringServiceSymbol,
    CommunityEnhancementServiceSymbol
} from '../common';
import { ProductionConfigurationService } from '../common/production-configuration';
import { FeedbackIntegration } from '../common/feedback-integration';
import { CognitivePersonalization } from '../common/cognitive-personalization';
import { PreferenceContribution } from '@theia/core/lib/browser/preferences/preference-contribution';
import { PreferenceService } from '@theia/core/lib/browser/preferences/preference-service';
import { DistributedReasoningServiceSymbol } from '../common/service-symbols';
import { FrontendDistributedReasoningService } from './frontend-distributed-reasoning-service';
import { AiOpenCogPreferenceSchema } from './ai-opencog-preferences';
import { CognitiveStartupContribution } from './cognitive-startup-contribution';
import { OpenCogToolContribution } from './opencog-tool-contribution';
import { WidgetFactory } from '@theia/core/lib/browser/widget-manager';
import { Agent } from '@theia/ai-core/lib/common/agent';
import { AdvancedLearningService } from '../common/advanced-learning-service';
import { FrontendOpenCogService } from './frontend-opencog-service';
import { FrontendKnowledgeManagementService } from './frontend-knowledge-management-service';
import { FrontendAdvancedLearningService } from './frontend-advanced-learning-service';
import { CodeAnalysisAgent } from './code-analysis-agent';
import { LearningAdaptationAgent } from './learning-adaptation-agent';
// Phase 2 cognitive services
import { PatternRecognitionAgent } from './pattern-recognition-agent';
import { LearningAgent } from './enhanced-learning-agent';
import { SemanticCompletionProvider } from './semantic-completion';
import { IntelligentRefactoringProvider } from './intelligent-refactoring';
import { RealTimeCodeAnalyzer } from './real-time-analyzer';
import { CognitiveEditorIntegration } from './cognitive-editor-integration';
// Phase 3 AI Agent Enhancement - Cognitive Code Analysis Agents
import { ComprehensiveCodeAnalysisAgent } from './comprehensive-code-analysis-agent';
import { IntelligentAssistanceAgent } from './intelligent-assistance-agent';
import { AdvancedReasoningAgent } from './advanced-reasoning-agent';
import { AdvancedLearningAgent } from './advanced-learning-agent';
import { UserBehaviorLearningAgent } from './user-behavior-learning-agent';
import { UserBehaviorMonitorService } from './user-behavior-monitor-service';
import { SpecializedProblemSolvingAgent } from './specialized-problem-solving-agent';
// Phase 3 frontend services
import { 
    FrontendDeductiveReasoningService,
    FrontendInductiveReasoningService,
    FrontendAbductiveReasoningService
} from './frontend-reasoning-services';
import {
    FrontendSupervisedLearningService,
    FrontendUnsupervisedLearningService,
    FrontendReinforcementLearningService
} from './frontend-learning-services';
// Phase 4 sensor-motor system
import { CodeChangeSensor } from './code-change-sensor';
import { ActivitySensor } from './activity-sensor';
import { EnvironmentSensor } from './environment-sensor';
import { CodeModificationActuator } from './code-modification-actuator';
import { ToolControlActuator } from './tool-control-actuator';
import { EnvironmentManagementActuator } from './environment-management-actuator';
import { SensorMotorService } from './sensor-motor-service';

// Phase 4: Cognitive Visualization Widgets
import { CodeIntelligenceWidget } from './cognitive-widgets/code-intelligence-widget';
import { LearningProgressWidget } from './cognitive-widgets/learning-progress-widget';
import { KnowledgeExplorerWidget } from './cognitive-widgets/knowledge-explorer-widget';
import { CognitiveAssistantWidget } from './cognitive-widgets/cognitive-assistant-widget';
import { 
    CognitiveWidgetsContribution,
    LearningProgressContribution,
    KnowledgeExplorerContribution,
    CognitiveAssistantContribution,
    MultiModalCognitiveContribution
} from './cognitive-widgets/cognitive-widgets-contribution';
// OpenCog Chat Agent
import { OpenCogChatAgent } from './opencog-chat-agent';
import { ChatAgent } from '@theia/ai-chat/lib/common/chat-agents';
// Phase 5: Multi-Modal Cognitive Processing Widget
import { MultiModalCognitiveWidget } from './cognitive-widgets/multi-modal-cognitive-widget';
// Phase 5: Production Monitoring Widget
import { ProductionMonitoringWidget } from './production-monitoring-widget';
import { FrontendProductionOptimizationService } from './frontend-production-optimization-service';
import { ProductionMonitoringContribution } from './production-monitoring-contribution';
// Phase 6: Production Deployment Services
import { FrontendProductionConfigurationService } from './frontend-production-configuration';
import { FrontendCommunityEnhancementService } from './frontend-community-enhancement';

export default new ContainerModule(bind => {
    // Note: Frontend services typically connect to backend via RPC
    // Using symbols to avoid TS2693 "Type vs Value" errors
    
    // Bind the frontend OpenCog service
    bind(OpenCogServiceSymbol).to(FrontendOpenCogService).inSingletonScope();
    
    // Bind the frontend Knowledge Management service
    bind(KnowledgeManagementServiceSymbol).to(FrontendKnowledgeManagementService).inSingletonScope();
    
    // Bind the frontend Advanced Learning service
    bind(FrontendAdvancedLearningService).toSelf().inSingletonScope();
    bind(AdvancedLearningServiceSymbol).toService(FrontendAdvancedLearningService);
    
    // Phase 5: Bind the frontend Production Optimization service
    bind(ProductionOptimizationServiceSymbol).to(FrontendProductionOptimizationService).inSingletonScope();
    
    // Phase 6: Bind Production Deployment Services
    // The common production classes inject each other by class, so each is bound
    // by class and its symbol is an alias of the same singleton.
    bind(ProductionConfigurationService).to(FrontendProductionConfigurationService).inSingletonScope();
    bind(ProductionConfigurationServiceSymbol).toService(ProductionConfigurationService);
    bind(ProductionDeploymentService).toSelf().inSingletonScope();
    bind(ProductionDeploymentServiceSymbol).toService(ProductionDeploymentService);
    bind(ProductionMonitoringService).toSelf().inSingletonScope();
    bind(ProductionMonitoringServiceSymbol).toService(ProductionMonitoringService);
    bind(CognitivePersonalization).toSelf().inSingletonScope();
    bind(FeedbackIntegration).toSelf().inSingletonScope();
    bind(CommunityEnhancementService).to(FrontendCommunityEnhancementService).inSingletonScope();
    bind(CommunityEnhancementServiceSymbol).toService(CommunityEnhancementService);
    
    // Phase 3: Bind frontend reasoning services
    bind(DeductiveReasoningServiceSymbol).to(FrontendDeductiveReasoningService).inSingletonScope();
    bind(InductiveReasoningServiceSymbol).to(FrontendInductiveReasoningService).inSingletonScope();
    bind(AbductiveReasoningServiceSymbol).to(FrontendAbductiveReasoningService).inSingletonScope();
    
    // Phase 3: Bind frontend learning services
    bind(SupervisedLearningServiceSymbol).to(FrontendSupervisedLearningService).inSingletonScope();
    bind(UnsupervisedLearningServiceSymbol).to(FrontendUnsupervisedLearningService).inSingletonScope();
    bind(ReinforcementLearningServiceSymbol).to(FrontendReinforcementLearningService).inSingletonScope();
    
    // Bind the existing agents
    bind(CodeAnalysisAgent).toSelf().inSingletonScope();
    bind(LearningAdaptationAgent).toSelf().inSingletonScope();
    
    // Bind Phase 2 cognitive services
    bind(PatternRecognitionAgent).toSelf().inSingletonScope();
    bind(LearningAgent).toSelf().inSingletonScope();
    bind(SemanticCompletionProvider).toSelf().inSingletonScope();
    bind(IntelligentRefactoringProvider).toSelf().inSingletonScope();
    bind(RealTimeCodeAnalyzer).toSelf().inSingletonScope();
    
    // Bind Phase 3 AI Agent Enhancement - Cognitive Code Analysis Agents
    bind(ComprehensiveCodeAnalysisAgent).toSelf().inSingletonScope();
    bind(IntelligentAssistanceAgent).toSelf().inSingletonScope();
    bind(AdvancedReasoningAgent).toSelf().inSingletonScope();
    bind(AdvancedLearningAgent).toSelf().inSingletonScope();
    bind(UserBehaviorLearningAgent).toSelf().inSingletonScope();
    bind(SpecializedProblemSolvingAgent).toSelf().inSingletonScope();
    
    // Bind user behavior monitoring service
    bind(UserBehaviorMonitorService).toSelf().inSingletonScope();
    
    // Bind editor integration
    bind(CognitiveEditorIntegration).toSelf().inSingletonScope();
    
    // Register the agents with the agent service
    bind(Agent).toService(CodeAnalysisAgent);
    bind(Agent).toService(LearningAdaptationAgent);
    bind(Agent).toService(PatternRecognitionAgent);
    bind(Agent).toService(LearningAgent);
    
    // Register Phase 3 agents with the agent service
    bind(Agent).toService(ComprehensiveCodeAnalysisAgent);
    bind(Agent).toService(IntelligentAssistanceAgent);
    bind(Agent).toService(AdvancedReasoningAgent);
    bind(Agent).toService(AdvancedLearningAgent);
    bind(Agent).toService(UserBehaviorLearningAgent);
    bind(Agent).toService(SpecializedProblemSolvingAgent);

    // Phase 4: Bind sensor-motor system components
    bind(CodeChangeSensor).toSelf().inSingletonScope();
    bind(ActivitySensor).toSelf().inSingletonScope();
    bind(EnvironmentSensor).toSelf().inSingletonScope();
    bind(CodeModificationActuator).toSelf().inSingletonScope();
    bind(ToolControlActuator).toSelf().inSingletonScope();
    bind(EnvironmentManagementActuator).toSelf().inSingletonScope();
    bind(SensorMotorService).toSelf().inSingletonScope();

    // Phase 4: Cognitive Visualization Widgets
    bind(CodeIntelligenceWidget).toSelf();
    bind(LearningProgressWidget).toSelf();
    bind(KnowledgeExplorerWidget).toSelf();
    bind(CognitiveAssistantWidget).toSelf();
    
    // Phase 5: Multi-Modal Cognitive Processing Widget
    bind(MultiModalCognitiveWidget).toSelf();
    
    // Phase 5: Production Monitoring Widget
    bind(ProductionMonitoringWidget).toSelf();

    // Bind widget factories under Theia's own WidgetFactory identifier
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: CodeIntelligenceWidget.ID,
        createWidget: () => ctx.container.get(CodeIntelligenceWidget)
    })).inSingletonScope();

    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: LearningProgressWidget.ID,
        createWidget: () => ctx.container.get(LearningProgressWidget)
    })).inSingletonScope();

    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: KnowledgeExplorerWidget.ID,
        createWidget: () => ctx.container.get(KnowledgeExplorerWidget)
    })).inSingletonScope();

    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: CognitiveAssistantWidget.ID,
        createWidget: () => ctx.container.get(CognitiveAssistantWidget)
    })).inSingletonScope();

    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: MultiModalCognitiveWidget.ID,
        createWidget: () => ctx.container.get(MultiModalCognitiveWidget)
    })).inSingletonScope();

    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: ProductionMonitoringWidget.ID,
        createWidget: () => ctx.container.get(ProductionMonitoringWidget)
    })).inSingletonScope();

    // Bind widget contributions
    bind(CognitiveWidgetsContribution).toSelf().inSingletonScope();
    bind(LearningProgressContribution).toSelf().inSingletonScope();
    bind(KnowledgeExplorerContribution).toSelf().inSingletonScope();
    bind(CognitiveAssistantContribution).toSelf().inSingletonScope();
    bind(MultiModalCognitiveContribution).toSelf().inSingletonScope();
    bind(ProductionMonitoringContribution).toSelf().inSingletonScope();

    // Register contributions under Theia's own contribution identifiers
    bind(FrontendApplicationContribution).toService(CognitiveWidgetsContribution);
    bind(CommandContribution).toService(CognitiveWidgetsContribution);
    bind(MenuContribution).toService(CognitiveWidgetsContribution);

    // Register production monitoring contributions
    bind(CommandContribution).toService(ProductionMonitoringContribution);
    bind(MenuContribution).toService(ProductionMonitoringContribution);

    // Distributed reasoning: the backend exposes it; this is the frontend's way to reach it
    bind(FrontendDistributedReasoningService).toSelf().inSingletonScope();
    bind(DistributedReasoningServiceSymbol).toService(FrontendDistributedReasoningService);

    // The OpenCog tools for language models
    bind(OpenCogToolContribution).toSelf().inSingletonScope();

    // Preferences that say which parts run, and the contribution that starts them.
    // Each service is resolved only when its preference asks for it.
    bind(PreferenceContribution).toConstantValue({ schema: AiOpenCogPreferenceSchema });
    bind(CognitiveStartupContribution).toDynamicValue(ctx => new CognitiveStartupContribution({
        editorIntegration: () => ctx.container.get(CognitiveEditorIntegration),
        behaviorMonitor: () => ctx.container.get(UserBehaviorMonitorService),
        sensorMotor: () => ctx.container.get(SensorMotorService),
        tools: () => ctx.container.get(OpenCogToolContribution)
    }, ctx.container.get(PreferenceService))).inSingletonScope();
    bind(FrontendApplicationContribution).toService(CognitiveStartupContribution);

    // Bind the OpenCog chat agent the way Theia's own chat agents are bound
    bind(OpenCogChatAgent).toSelf().inSingletonScope();
    bind(Agent).toService(OpenCogChatAgent);
    bind(ChatAgent).toService(OpenCogChatAgent);
});