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

import { inject, injectable } from '@theia/core/shared/inversify';
import { BaseWidget, codicon, Message } from '@theia/core/lib/browser';
import { nls } from '@theia/core/lib/common/nls';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { UserBehaviorLearningAgent } from '../user-behavior-learning-agent';
import { LearningAgent } from '../enhanced-learning-agent';
import { OpenCogService } from '../../common/opencog-service';
import * as React from '@theia/core/shared/react';

export interface LearningProgressData {
    overallProgress: number;
    learningAreas: Array<{
        name: string;
        progress: number;
        confidence: number;
        lastUpdated: string;
        category: 'coding' | 'behavior' | 'patterns' | 'preferences';
    }>;
    recentLearnings: Array<{
        timestamp: string;
        description: string;
        impact: 'high' | 'medium' | 'low';
        category: string;
    }>;
    adaptationStrategies: Array<{
        name: string;
        description: string;
        effectiveness: number;
        active: boolean;
    }>;
    learningStats: {
        totalInteractions: number;
        patternsLearned: number;
        adaptationsMade: number;
        accuracyImprovement: number;
    };
}

@injectable()
export class LearningProgressWidget extends BaseWidget {
    static readonly ID = 'cognitive.learning-progress';
    static readonly LABEL = nls.localize('theia/ai/cognitive/learningProgress', 'Learning Progress');

    protected readonly toDispose = new DisposableCollection();
    protected data: LearningProgressData | undefined;
    private updateInterval: NodeJS.Timeout | undefined;

    constructor(
        @inject(UserBehaviorLearningAgent) protected readonly userBehaviorAgent: UserBehaviorLearningAgent,
        @inject(LearningAgent) protected readonly learningAgent: LearningAgent,
        @inject(OpenCogService) protected readonly openCogService: OpenCogService
    ) {
        super();
        this.init();
    }

    protected init(): void {
        this.id = LearningProgressWidget.ID;
        this.title.label = LearningProgressWidget.LABEL;
        this.title.caption = LearningProgressWidget.LABEL;
        this.title.iconClass = codicon('graph-line');
        this.title.closable = true;

        this.startPeriodicUpdates();
        this.update();
    }

    protected onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        this.node.focus();
        this.refreshLearningData();
    }

    protected startPeriodicUpdates(): void {
        this.refreshLearningData();
        this.updateInterval = setInterval(() => {
            this.refreshLearningData();
        }, 30000); // Update every 30 seconds
    }

    /** The user whose behaviour patterns and adaptations are shown. */
    protected userId = 'default-user';
    protected static readonly ADAPTATION_DOMAINS = ['code_completion', 'debugging', 'navigation', 'refactoring', 'transfer_learning'];

    protected ago(timestamp: number | undefined): string {
        if (!timestamp) {
            return 'unknown';
        }
        const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
        if (seconds < 60) { return `${seconds} second${seconds === 1 ? '' : 's'} ago`; }
        const minutes = Math.round(seconds / 60);
        if (minutes < 60) { return `${minutes} minute${minutes === 1 ? '' : 's'} ago`; }
        const hours = Math.round(minutes / 60);
        if (hours < 48) { return `${hours} hour${hours === 1 ? '' : 's'} ago`; }
        return `${Math.round(hours / 24)} days ago`;
    }

    /**
     * Everything shown comes from the cognitive service: its learning models and
     * their measured accuracy, the behaviour patterns it has found for the user,
     * the adaptation strategies it holds, and its own counts. What it has not
     * learned is not shown.
     */
    protected async refreshLearningData(): Promise<void> {
        try {
            const service = this.openCogService;
            const or = <T,>(promise: Promise<T>, fallback: T): Promise<T> => promise.catch(error => {
                console.warn('Learning progress: a service call failed:', error);
                return fallback;
            });
            const [stats, models, advancedModels, patterns, strategies] = await Promise.all([
                or(service.getLearningStats(), { totalLearningRecords: 0, modelAccuracy: {}, userAdaptations: 0, behaviorPatterns: 0 }),
                or(service.listLearningModels(), []),
                or(service.listAdvancedLearningModels(), []),
                or(service.getUserBehaviorPatterns(this.userId), []),
                Promise.all(LearningProgressWidget.ADAPTATION_DOMAINS.map(domain => or(service.getAdaptationStrategy(this.userId, domain), undefined)))
            ]);

            const learningAreas: LearningProgressData['learningAreas'] = [];
            const timed: Array<{ time: number; entry: LearningProgressData['recentLearnings'][number] }> = [];
            const accuracies: number[] = [];

            for (const model of models) {
                if (typeof model.accuracy === 'number') {
                    accuracies.push(model.accuracy);
                }
                learningAreas.push({
                    name: `${model.type} model`,
                    progress: Math.round((model.accuracy ?? 0) * 100),
                    confidence: model.confidence ?? 0,
                    lastUpdated: this.ago(model.updatedAt),
                    category: model.type === 'behavioral' ? 'behavior' : model.type === 'personalization' ? 'preferences' : 'coding'
                });
                timed.push({ time: model.updatedAt, entry: {
                    timestamp: this.ago(model.updatedAt),
                    description: `Updated the ${model.type} model (version ${model.version})`,
                    impact: 'medium',
                    category: 'Model'
                } });
            }
            for (const model of advancedModels) {
                const accuracy = model.performance?.validationAccuracy || model.performance?.trainingAccuracy || 0;
                if (accuracy > 0) {
                    accuracies.push(accuracy);
                }
                learningAreas.push({
                    name: `${String(model.type).replace(/_/g, ' ')} (${model.id})`,
                    progress: Math.round(accuracy * 100),
                    // How much of the training accuracy holds up on validation data, where both were measured.
                    confidence: model.performance?.trainingAccuracy
                        ? Math.min(1, (model.performance.validationAccuracy || 0) / model.performance.trainingAccuracy)
                        : 0,
                    lastUpdated: this.ago(model.lastUpdated),
                    category: 'patterns'
                });
                timed.push({ time: model.lastUpdated, entry: {
                    timestamp: this.ago(model.lastUpdated),
                    description: `Trained ${String(model.type).replace(/_/g, ' ')} model ${model.id}`,
                    impact: accuracy >= 0.8 ? 'high' : accuracy >= 0.5 ? 'medium' : 'low',
                    category: 'Advanced learning'
                } });
            }
            const maxFrequency = Math.max(1, ...patterns.map(pattern => pattern.frequency));
            for (const pattern of patterns) {
                timed.push({ time: pattern.lastSeen, entry: {
                    timestamp: this.ago(pattern.lastSeen),
                    description: `Behaviour pattern "${pattern.pattern}" seen ${pattern.frequency} time${pattern.frequency === 1 ? '' : 's'}`,
                    impact: pattern.frequency / maxFrequency > 0.66 ? 'high' : pattern.frequency / maxFrequency > 0.33 ? 'medium' : 'low',
                    category: 'Behavior'
                } });
            }
            if (patterns.length) {
                learningAreas.push({
                    name: 'User Behavior',
                    progress: Math.round(patterns.reduce((sum, p) => sum + p.confidence, 0) / patterns.length * 100),
                    confidence: patterns.reduce((sum, p) => sum + p.confidence, 0) / patterns.length,
                    lastUpdated: this.ago(Math.max(...patterns.map(p => p.lastSeen))),
                    category: 'behavior'
                });
            }

            const held = strategies.filter((strategy): strategy is NonNullable<typeof strategy> => !!strategy);
            this.data = {
                // The mean of the areas' progress; 0 when nothing has been learned yet.
                overallProgress: learningAreas.length
                    ? Math.round(learningAreas.reduce((sum, area) => sum + area.progress, 0) / learningAreas.length)
                    : 0,
                learningAreas,
                recentLearnings: timed.sort((x, y) => (y.time || 0) - (x.time || 0)).slice(0, 10).map(item => item.entry),
                adaptationStrategies: held.map(strategy => ({
                    name: strategy.domain.replace(/_/g, ' '),
                    description: Object.keys(strategy.strategy || {}).length
                        ? Object.entries(strategy.strategy).slice(0, 4).map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`).join(', ')
                        : 'No parameters recorded',
                    effectiveness: strategy.effectiveness,
                    active: true
                })),
                learningStats: {
                    totalInteractions: stats.totalLearningRecords,
                    patternsLearned: stats.behaviorPatterns,
                    adaptationsMade: stats.userAdaptations,
                    // The mean measured accuracy of the models, in percent; 0 when none has been measured.
                    accuracyImprovement: accuracies.length ? accuracies.reduce((sum, a) => sum + a, 0) / accuracies.length * 100 : 0
                }
            };
            this.update();
        } catch (error) {
            console.error('Failed to refresh learning data:', error);
        }
    }

    protected render(): React.ReactNode {
        if (!this.data) {
            return (
                <div className='learning-progress-widget loading'>
                    <div className='loading-section'>
                        <div className='loading-message'>
                            <i className={codicon('loading')} />
                            <span>Loading learning progress...</span>
                        </div>
                    </div>
                </div>
            );
        }

        return (
            <div className='learning-progress-widget'>
                {/* Overall Progress */}
                <div className='progress-overview'>
                    <h3 className='section-title'>
                        <i className={codicon('graph-line')} />
                        Overall Learning Progress
                    </h3>
                    <div className='overall-progress'>
                        <div className='progress-circle'>
                            <svg viewBox="0 0 36 36" className="circular-chart">
                                <path
                                    className="circle-bg"
                                    d="M18 2.0845
                                      a 15.9155 15.9155 0 0 1 0 31.831
                                      a 15.9155 15.9155 0 0 1 0 -31.831"
                                />
                                <path
                                    className="circle"
                                    strokeDasharray={`${this.data.overallProgress}, 100`}
                                    d="M18 2.0845
                                      a 15.9155 15.9155 0 0 1 0 31.831
                                      a 15.9155 15.9155 0 0 1 0 -31.831"
                                />
                                <text x="18" y="20.35" className="percentage">{this.data.overallProgress}%</text>
                            </svg>
                        </div>
                        <div className='progress-stats'>
                            <div className='stat-item'>
                                <span className='stat-value'>{this.data.learningStats.totalInteractions}</span>
                                <span className='stat-label'>Interactions</span>
                            </div>
                            <div className='stat-item'>
                                <span className='stat-value'>{this.data.learningStats.patternsLearned}</span>
                                <span className='stat-label'>Patterns Learned</span>
                            </div>
                        </div>
                    </div>
                </div>

                {/* Learning Areas */}
                <div className='learning-areas'>
                    <h3 className='section-title'>
                        <i className={codicon('organization')} />
                        Learning Areas
                    </h3>
                    <div className='areas-list'>
                        {this.data.learningAreas.length === 0 && <div className='empty-state'>No models have been trained and no behaviour patterns found yet.</div>}
                        {this.data.learningAreas.map((area, index) => (
                            <div key={index} className='area-item'>
                                <div className='area-header'>
                                    <span className='area-name'>{area.name}</span>
                                    <span className='area-category'>{area.category}</span>
                                    <span className='area-updated'>{area.lastUpdated}</span>
                                </div>
                                <div className='area-progress'>
                                    <div className='progress-bar'>
                                        <div 
                                            className='progress-fill'
                                            style={{ width: `${area.progress}%` }}
                                        />
                                    </div>
                                    <span className='progress-text'>{area.progress}%</span>
                                </div>
                                <div className='area-confidence'>
                                    <i className={codicon('verified')} />
                                    <span>Confidence: {Math.round(area.confidence * 100)}%</span>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>

                {/* Recent Learnings */}
                <div className='recent-learnings'>
                    <h3 className='section-title'>
                        <i className={codicon('history')} />
                        Recent Learnings
                    </h3>
                    <div className='learnings-list'>
                        {this.data.recentLearnings.length === 0 && <div className='empty-state'>No learning activity recorded yet.</div>}
                        {this.data.recentLearnings.map((learning, index) => (
                            <div key={index} className={`learning-item impact-${learning.impact}`}>
                                <div className='learning-timestamp'>{learning.timestamp}</div>
                                <div className='learning-content'>
                                    <span className='learning-description'>{learning.description}</span>
                                    <div className='learning-meta'>
                                        <span className='learning-category'>{learning.category}</span>
                                        <span className={`learning-impact impact-${learning.impact}`}>
                                            {learning.impact} impact
                                        </span>
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>

                {/* Adaptation Strategies */}
                <div className='adaptation-strategies'>
                    <h3 className='section-title'>
                        <i className={codicon('settings-gear')} />
                        Adaptation Strategies
                    </h3>
                    <div className='strategies-list'>
                        {this.data.adaptationStrategies.length === 0 && <div className='empty-state'>No adaptation strategies are held for this user.</div>}
                        {this.data.adaptationStrategies.map((strategy, index) => (
                            <div key={index} className='strategy-item'>
                                <div className='strategy-header'>
                                    <div className='strategy-name-status'>
                                        <span className='strategy-name'>{strategy.name}</span>
                                        <span className={`strategy-status ${strategy.active ? 'active' : 'inactive'}`}>
                                            <i className={codicon(strategy.active ? 'check' : 'circle-outline')} />
                                            {strategy.active ? 'Active' : 'Inactive'}
                                        </span>
                                    </div>
                                    <span className='strategy-effectiveness'>
                                        {Math.round(strategy.effectiveness * 100)}% effective
                                    </span>
                                </div>
                                <p className='strategy-description'>{strategy.description}</p>
                            </div>
                        ))}
                    </div>
                </div>
            </div>
        );
    }

    dispose(): void {
        if (this.updateInterval) {
            clearInterval(this.updateInterval);
        }
        super.dispose();
        this.toDispose.dispose();
    }
}