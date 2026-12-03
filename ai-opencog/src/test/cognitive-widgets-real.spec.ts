// *****************************************************************************
// Copyright (C) 2024 Eclipse Foundation and others.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { KnowledgeExplorerWidget } from '../browser/cognitive-widgets/knowledge-explorer-widget';
import { LearningProgressWidget } from '../browser/cognitive-widgets/learning-progress-widget';
import { CognitiveAssistantWidget } from '../browser/cognitive-widgets/cognitive-assistant-widget';
import { createModalContent } from '../browser/cognitive-widgets/multi-modal-cognitive-widget';

/** The widgets show what the services return and nothing else. */
describe('Cognitive widgets on real service data', () => {

    const atoms = [
        { id: 'a1', type: 'ConceptNode', name: 'parser', truthValue: { strength: 0.9, confidence: 0.8 } },
        { id: 'a2', type: 'ConceptNode', name: 'tokenizer', truthValue: { strength: 0.6, confidence: 0.5 } },
        { id: 'a3', type: 'ConceptNode', name: 'cache' }
    ];
    const link = { id: 'l1', type: 'InheritanceLink', name: 'uses', truthValue: { strength: 0.7, confidence: 0.9 }, outgoing: [atoms[0], atoms[1]] };

    describe('knowledge explorer', () => {
        const make = async (held: any[], graphs: any[] = []) => {
            const widget: any = new KnowledgeExplorerWidget(
                { getKnowledgeGraphs: async () => graphs } as any,
                { queryAtoms: async () => held } as any
            );
            await widget.loadKnowledgeGraph();
            return widget;
        };

        it('builds the graph from the atoms held and connects what links point at', async () => {
            const widget = await make([...atoms, link]);
            const nodes = widget.knowledgeGraph.nodes;
            expect(nodes.map((n: any) => n.id).sort()).to.deep.equal(['a1', 'a2', 'a3', 'l1']);
            expect(nodes.find((n: any) => n.id === 'a1').strength).to.equal(0.9);
            // An atom with no truth value is shown as unknown, not given one.
            expect(nodes.find((n: any) => n.id === 'a3').strength).to.equal(0);
            expect(nodes.find((n: any) => n.id === 'l1').connections.sort()).to.deep.equal(['a1', 'a2']);
            widget.dispose();
        });

        it('shows an empty graph for an empty AtomSpace', async () => {
            const widget = await make([]);
            expect(widget.knowledgeGraph.nodes).to.have.length(0);
            expect(widget.knowledgeGraph.relationships).to.have.length(0);
            widget.dispose();
        });

        it('adds knowledge-graph relationships as edges', async () => {
            const widget = await make(atoms, [{ name: 'g', atoms, relationships: [{ id: 'r', type: 'depends-on', source: 'a1', target: 'a3', strength: 0.4, confidence: 1 }] }]);
            expect(widget.knowledgeGraph.relationships).to.deep.include({ from: 'a1', to: 'a3', type: 'depends-on', strength: 0.4 });
            widget.dispose();
        });

        it('lays nodes out the same way every time, inside the canvas', async () => {
            const widget = await make([...atoms, link]);
            const first = Array.from(widget.nodePositions().entries());
            expect(Array.from(widget.nodePositions().entries())).to.deep.equal(first);
            expect(new Set(first.map(([, p]: any) => `${p.left},${p.top}`)).size).to.equal(4);
            for (const [, p] of first as any) {
                expect(p.left).to.be.within(0, 100);
                expect(p.top).to.be.within(0, 100);
            }
            widget.dispose();
        });

        it('searches the atoms and reports no relevance for no match', async () => {
            const widget = await make([...atoms, link]);
            await widget.searchKnowledge('token');
            expect(widget.queryResults[0].results.map((n: any) => n.id)).to.deep.equal(['a2']);
            expect(widget.queryResults[0].relevanceScore).to.equal(1);
            await widget.searchKnowledge('nothing-like-this');
            expect(widget.queryResults[0].results).to.have.length(0);
            expect(widget.queryResults[0].relevanceScore).to.equal(0);
            widget.dispose();
        });
    });

    describe('learning progress', () => {
        const service = (over: any = {}) => ({
            getLearningStats: async () => ({ totalLearningRecords: 0, modelAccuracy: {}, userAdaptations: 0, behaviorPatterns: 0 }),
            listLearningModels: async () => [],
            listAdvancedLearningModels: async () => [],
            getUserBehaviorPatterns: async () => [],
            getAdaptationStrategy: async () => undefined,
            ...over
        });
        const make = async (svc: any) => {
            const widget: any = new LearningProgressWidget({} as any, {} as any, svc);
            clearInterval(widget.updateInterval);
            await widget.refreshLearningData();
            return widget;
        };

        it('is empty when nothing has been learned', async () => {
            const widget = await make(service());
            expect(widget.data.overallProgress).to.equal(0);
            expect(widget.data.learningAreas).to.have.length(0);
            expect(widget.data.recentLearnings).to.have.length(0);
            expect(widget.data.adaptationStrategies).to.have.length(0);
            expect(widget.data.learningStats).to.deep.equal({ totalInteractions: 0, patternsLearned: 0, adaptationsMade: 0, accuracyImprovement: 0 });
            widget.dispose();
        });

        it('reports the models, patterns and strategies the service holds', async () => {
            const now = Date.now();
            const widget = await make(service({
                getLearningStats: async () => ({ totalLearningRecords: 7, modelAccuracy: { m: 0.5 }, userAdaptations: 1, behaviorPatterns: 1 }),
                listLearningModels: async () => [{ id: 'm', type: 'supervised', version: 2, accuracy: 0.5, confidence: 0.4, createdAt: now, updatedAt: now }],
                getUserBehaviorPatterns: async () => [{ id: 'p', userId: 'u', pattern: 'edit-then-test', frequency: 3, context: {}, confidence: 0.9, discovered: now, lastSeen: now }],
                getAdaptationStrategy: async (_user: string, domain: string) => domain === 'debugging'
                    ? { id: 's', userId: 'u', domain, strategy: { verbosity: 'high' }, effectiveness: 0.25, lastUpdated: now } : undefined
            }));
            expect(widget.data.learningAreas.map((a: any) => a.progress)).to.deep.equal([50, 90]);
            expect(widget.data.overallProgress).to.equal(70);
            expect(widget.data.learningStats.totalInteractions).to.equal(7);
            expect(widget.data.learningStats.accuracyImprovement).to.equal(50);
            expect(widget.data.adaptationStrategies).to.deep.equal([{ name: 'debugging', description: 'verbosity: high', effectiveness: 0.25, active: true }]);
            expect(widget.data.recentLearnings.some((l: any) => l.description.includes('edit-then-test'))).to.equal(true);
            widget.dispose();
        });
    });

    describe('assistant', () => {
        const make = (service: any, text?: string) => {
            const editorManager = { currentEditor: text === undefined ? undefined : { editor: { uri: { toString: () => 'file:///w/a.ts', path: { toString: () => '/w/a.ts' } }, document: { getText: () => text, languageId: 'typescript' } } }, onCurrentEditorChanged: () => ({ dispose() { } }) };
            return new CognitiveAssistantWidget({} as any, service, editorManager as any) as any;
        };
        const quiet = { recognizePatterns: async () => [], queryAtoms: async () => [], reason: async () => ({ confidence: 0 }) };

        it('says so when the services return nothing, and claims no confidence', async () => {
            const widget = make(quiet);
            const reply = await widget.generateAssistantResponse('hello there');
            expect(reply.content).to.contain('no conclusion');
            expect(reply.reasoning).to.equal(undefined);
            widget.dispose();
        });

        it('reports the measured metrics of the open file and what the reasoner concluded', async () => {
            const code = 'function f(a) {\n  if (a) { return eval(a); }\n  return 0;\n}\n';
            const widget = make({
                ...quiet,
                reason: async (query: any) => ({ conclusion: [{ type: 'ConceptNode', name: `checked ${query.type}` }], confidence: 0.6 })
            }, code);
            const reply = await widget.generateAssistantResponse('analyze this file');
            expect(reply.content).to.contain('a.ts');
            expect(reply.content).to.contain('1 function(s)');
            expect(reply.content).to.contain('eval');
            expect(reply.content).to.contain('checked code-analysis');
            expect(reply.reasoning.confidence).to.equal(0.6);
            widget.dispose();
        });

        it('gives the same answer to the same question', async () => {
            const widget = make(quiet, 'const x = 1;\n');
            const a = await widget.generateAssistantResponse('analyze');
            const b = await widget.generateAssistantResponse('analyze');
            expect(a.content).to.equal(b.content);
            widget.dispose();
        });

        it('reports a failing service instead of hiding it', async () => {
            const widget = make({ ...quiet, reason: async () => { throw new Error('backend down'); } });
            const reply = await widget.generateAssistantResponse('hello there');
            expect(reply.content).to.contain('backend down');
            widget.dispose();
        });
    });

    describe('multi-modal input', () => {
        const shape: [number, number, number, number] = [1, 2, 2, 1];

        it('makes a tensor from exactly the numbers entered', () => {
            expect(createModalContent('tensor', shape, { text: '1, 2 3;4' }).data).to.deep.equal([1, 2, 3, 4]);
        });

        it('refuses to invent data that was not supplied', () => {
            expect(() => createModalContent('tensor', shape, {})).to.throw(/4 values/);
            expect(() => createModalContent('tensor', shape, { text: '1 2 3' })).to.throw(/needs 4 values; 3/);
            expect(() => createModalContent('tensor', shape, { text: '1 2 x 4' })).to.throw(/numbers/);
            expect(() => createModalContent('text', shape, { text: '  ' })).to.throw();
            expect(() => createModalContent('image', shape, {})).to.throw(/image file/);
            expect(() => createModalContent('audio', shape, {})).to.throw(/audio file/);
            expect(() => createModalContent('mixed', shape, {})).to.throw();
        });

        it('carries the supplied text and file through unchanged', () => {
            expect(createModalContent('text', shape, { text: 'hello' })).to.deep.equal({ text: 'hello', format: 'plain' });
            const file = { name: 'p.PNG', mime: 'image/png', dataUrl: 'data:image/png;base64,AAAA', width: 3, height: 2 };
            const image = createModalContent('image', shape, { file });
            expect(image).to.include({ data: file.dataUrl, format: 'png', width: 3, height: 2 });
            const mixed = createModalContent('mixed', shape, { text: 'hello', file });
            expect(mixed.components.map((c: any) => c.type)).to.deep.equal(['text', 'image']);
            expect(() => createModalContent('image', shape, { file: { name: 'a.txt', mime: 'text/plain', dataUrl: 'data:,' } })).to.throw(/not an image format/);
        });
    });
});
