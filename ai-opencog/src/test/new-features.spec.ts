// *****************************************************************************
// Copyright (C) 2024 Eclipse Foundation and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Container } from '@theia/core/shared/inversify';
import { KnowledgeManagementServiceImpl } from '../node/knowledge-management-service-impl';
import { DeductiveReasoningServiceImpl } from '../node/deductive-reasoning-service';
import { InductiveReasoningServiceImpl } from '../node/inductive-reasoning-service';
import { PLNReasoningEngine, PatternMatchingEngine } from '../node/reasoning-engines';
import { CognitiveStartupContribution, CognitiveStartupServices } from '../browser/cognitive-startup-contribution';
import {
    BEHAVIOR_MONITORING_PREFERENCE, EDITOR_INTEGRATION_PREFERENCE, SENSOR_MOTOR_PREFERENCE, TOOLS_PREFERENCE
} from '../browser/ai-opencog-preferences';
import { OpenCogToolContribution } from '../browser/opencog-tool-contribution';
import { OpenCogService } from '../common/opencog-service';
import { KnowledgeManagementService } from '../common/knowledge-management-service';
import { withTheiaMocks } from './theia-mocks';
import { ToolInvocationRegistry } from '@theia/ai-core';

describe('Knowledge graph persistence', () => {
    let directory: string;
    let previous: string | undefined;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-opencog-'));
        previous = process.env.AI_OPENCOG_DATA_DIR;
        process.env.AI_OPENCOG_DATA_DIR = directory;
    });

    afterEach(() => {
        if (previous === undefined) { delete process.env.AI_OPENCOG_DATA_DIR; } else { process.env.AI_OPENCOG_DATA_DIR = previous; }
        fs.rmSync(directory, { recursive: true, force: true });
    });

    async function graphWithAtoms(service: KnowledgeManagementServiceImpl) {
        const graph = await service.createKnowledgeGraph('Persisted', 'software', 'kept on disk');
        await service.addAtomToGraph(graph.id, { type: 'ConceptNode', name: 'class' });
        await service.addAtomToGraph(graph.id, { type: 'ConceptNode', name: 'method' });
        return graph;
    }

    it('writes a graph to disk and a second service reads it back whole', async () => {
        const first = new KnowledgeManagementServiceImpl();
        const graph = await graphWithAtoms(first);
        expect(await first.saveKnowledgeGraph(graph.id)).to.equal(true);
        expect(fs.readdirSync(directory)).to.have.length(1);

        const second = new KnowledgeManagementServiceImpl();
        expect(await second.getKnowledgeGraph(graph.id)).to.equal(undefined);
        const loaded = await second.loadKnowledgeGraph(graph.id);
        expect(loaded).to.deep.equal(graph);
        expect((await second.getKnowledgeGraph(graph.id))!.atoms.map(a => a.name)).to.deep.equal(['class', 'method']);
        expect(await second.listStoredKnowledgeGraphs()).to.deep.equal([graph.id]);
    });

    it('reports a graph it does not have instead of writing an empty file', async () => {
        const service = new KnowledgeManagementServiceImpl();
        expect(await service.saveKnowledgeGraph('no-such-graph')).to.equal(false);
        expect(fs.readdirSync(directory)).to.have.length(0);
        expect(await service.loadKnowledgeGraph('no-such-graph')).to.equal(undefined);
    });

    it('compresses when asked, keeps one current file, and still reads an uncompressed one', async () => {
        const service = new KnowledgeManagementServiceImpl();
        const graph = await graphWithAtoms(service);
        await service.saveKnowledgeGraph(graph.id);
        await service.configurePersistence({ format: 'json', compression: true, encryption: false, versioning: false, backup: false });
        await service.saveKnowledgeGraph(graph.id);
        const files = fs.readdirSync(directory);
        expect(files).to.have.length(1);
        expect(files[0]).to.match(/\.json\.gz$/);

        const other = new KnowledgeManagementServiceImpl(); // default config: not compressed
        expect(await other.loadKnowledgeGraph(graph.id)).to.deep.equal(graph);
    });

    it('keeps the previous file as a backup and a dated version on a second save', async () => {
        const service = new KnowledgeManagementServiceImpl();
        const graph = await graphWithAtoms(service);
        await service.saveKnowledgeGraph(graph.id);
        await service.addAtomToGraph(graph.id, { type: 'ConceptNode', name: 'variable' });
        await service.saveKnowledgeGraph(graph.id);
        const files = fs.readdirSync(directory);
        expect(files.filter(f => f.endsWith('.bak'))).to.have.length(1);
        expect(files.filter(f => /\.json\.\d{4}-/.test(f))).to.have.length(1);
        const backup = JSON.parse(fs.readFileSync(path.join(directory, files.find(f => f.endsWith('.bak'))!), 'utf8'));
        expect(backup.graph.atoms).to.have.length(2);
    });

    it('never writes outside its directory, whatever the graph id', async () => {
        const service = new KnowledgeManagementServiceImpl();
        const graph = await graphWithAtoms(service);
        (service as any).knowledgeGraphs.set('../../escape', { ...graph, id: '../../escape' });
        await service.saveKnowledgeGraph('../../escape');
        expect(fs.readdirSync(directory)).to.have.length(1);
        expect(fs.existsSync(path.join(directory, '..', '..', 'escape.json'))).to.equal(false);
    });

    it('refuses what it cannot do rather than pretending', async () => {
        const service = new KnowledgeManagementServiceImpl();
        const base = { compression: false, versioning: false, backup: false };
        let message = '';
        await service.configurePersistence({ ...base, format: 'json', encryption: true }).catch(e => { message = e.message; });
        expect(message).to.match(/not supported/);
        message = '';
        await service.configurePersistence({ ...base, format: 'rdf', encryption: false }).catch(e => { message = e.message; });
        expect(message).to.match(/not supported/);
    });
});

describe('Deductive reasoning', () => {
    const service = new DeductiveReasoningServiceImpl(new PLNReasoningEngine());

    it('draws a syllogism and says which rule and premises it used', async () => {
        const result = await service.deduceConclusions(['All humans are mortal', 'Socrates is human']);
        expect(result.conclusion!.map(a => a.name)).to.deep.equal(['socrates is mortal']);
        expect(result.confidence).to.be.closeTo(0.81, 1e-9);
        expect(result.metadata!.rulesApplied).to.deep.equal(['barbara']);
        expect(result.explanation).to.contain('Socrates is human');
    });

    it('chains through several premises', async () => {
        const result = await service.deduceConclusions(['All dogs are mammals', 'All mammals are animals', 'Rex is a dog']);
        const names = result.conclusion!.map(a => a.name);
        expect(names).to.include.members(['all dog are animal', 'rex is mammal', 'rex is animal']);
    });

    it('applies modus ponens and modus tollens to propositions', async () => {
        const ponens = await service.deduceConclusions(['If it rains then the street is wet', 'it rains']);
        expect(ponens.conclusion!.map(a => a.name)).to.deep.equal(['the street is wet']);
        const tollens = await service.deduceConclusions(['If it rains then the street is wet', 'not the street is wet']);
        expect(tollens.conclusion![0].type).to.equal('NotLink');
        expect(tollens.conclusion![0].name).to.equal('not it rains');
    });

    it('concludes nothing, with zero confidence, when nothing follows', async () => {
        const result = await service.deduceConclusions(['All humans are mortal', 'Rex is a dog']);
        expect(result.conclusion).to.deep.equal([]);
        expect(result.confidence).to.equal(0);
    });

    it('finds a contradiction that only appears once consequences are drawn', async () => {
        const consistent = await service.checkConsistency(['All birds are flyers', 'Tweety is a bird']);
        expect(consistent.isConsistent).to.equal(true);
        const inconsistent = await service.checkConsistency(['All birds are flyers', 'Tweety is a bird', 'Tweety is not a flyer']);
        expect(inconsistent.isConsistent).to.equal(false);
        // Both ways of reading the clash are reported: he is and is not a flyer, and so is and is not a bird.
        expect(inconsistent.conflicts!.map(c => c.description).join('; ')).to.contain("'tweety is flyer' and 'tweety is not flyer'");
    });

    it('reports real defects in code and none in clean code', async () => {
        const clean = await service.verifyCodeLogic('function add(a, b) {\n    if (a && b) {\n        return a + b;\n    }\n    return 0;\n}');
        expect(clean.isValid).to.equal(true);
        expect(clean.issues).to.equal(undefined);

        const flawed = await service.verifyCodeLogic([
            'function f(x) {',
            '    if (x && !x) {',
            '        return 1;',
            '    }',
            '    if (x = 3) {',
            '        return 2;',
            '        console.log("never");',
            '    }',
            '    return 0;',
            '}'
        ].join('\n'));
        expect(flawed.isValid).to.equal(false);
        const byLine = Object.fromEntries(flawed.issues!.map(issue => [issue.line, issue.type]));
        expect(byLine[2]).to.equal('inconsistency');
        expect(byLine[5]).to.equal('logical_error');
        expect(byLine[7]).to.equal('unreachable_code');
        expect(flawed.issues).to.have.length(3);
    });
});

describe('Pattern recognition over text and numbers', () => {
    const engine = new PatternMatchingEngine();

    it('names the kind of a numeric sequence and its next term', async () => {
        const kinds = async (data: number[]) => (await engine.recognizePatterns({ data })).map(p => p.pattern.type);
        expect(await kinds([2, 4, 8, 16])).to.deep.equal(['geometric-sequence']);
        expect(await kinds([1, 1, 2, 3, 5, 8])).to.include('fibonacci-sequence');
        expect(await kinds([1, 4, 9, 16, 25])).to.include('quadratic-sequence');
        const [arithmetic] = await engine.recognizePatterns({ data: [1, 3, 5, 7] });
        expect(arithmetic.pattern.commonDifference).to.equal(2);
        expect(arithmetic.pattern.next).to.equal(9);
        expect(await kinds([3, 1, 4, 1, 5])).to.deep.equal([]);
    });

    it('finds constructs in source with the line each is on', async () => {
        const patterns = await engine.recognizePatterns({ data: 'class A {\n  get() {\n    return 1;\n  }\n}\nasync function load() {\n  await fetch("/x");\n}' });
        const byName = Object.fromEntries(patterns.map(p => [p.pattern.name, p.instances]));
        expect(byName['class-declaration'][0]).to.include({ name: 'A', line: 1 });
        expect(byName['async-function'][0]).to.include({ name: 'load', line: 6 });
        expect(byName['await-expression'][0].line).to.equal(7);
    });
});

describe('Code synthesis from pattern descriptors', () => {
    const service = new InductiveReasoningServiceImpl(new PLNReasoningEngine());

    it('writes members in the asked-for naming, inside a class when the context wants one', async () => {
        const result = await service.generateCodeFromPatterns([
            { type: 'function', pattern: 'getter', property: 'user name' },
            { type: 'function', pattern: 'setter', property: 'user name' },
            { type: 'naming', convention: 'camelCase' }
        ], 'javascript class');
        expect(result.code).to.contain('class Generated {');
        expect(result.code).to.contain('getUserName() {');
        expect(result.code).to.contain('this._userName = userName;');
        expect(result.confidence).to.be.closeTo(0.9, 1e-9);
    });

    it('lowers its confidence by the share of descriptors it did not understand', async () => {
        const result = await service.generateCodeFromPatterns([
            { type: 'function', pattern: 'getter' }, { type: 'function', pattern: 'teleport' }
        ], 'javascript');
        expect(result.confidence).to.be.closeTo(0.45, 1e-9);
        const nothing = await service.generateCodeFromPatterns([{ type: 'function', pattern: 'teleport' }], 'javascript');
        expect(nothing.confidence).to.equal(0);
    });
});

describe('Startup contribution', () => {
    function harness(preferences: Record<string, boolean>) {
        const log: string[] = [];
        const listeners: Array<(change: { preferenceName: string }) => void> = [];
        let sensorMotorActive = false;
        const services: CognitiveStartupServices = {
            editorIntegration: () => { log.push('editor:start'); return { dispose: () => log.push('editor:stop') }; },
            behaviorMonitor: () => { log.push('monitor:start'); return { dispose: () => log.push('monitor:stop') }; },
            sensorMotor: () => ({
                start: async () => { sensorMotorActive = true; log.push('sensor-motor:start'); },
                stop: async () => { sensorMotorActive = false; log.push('sensor-motor:stop'); },
                isActive: () => sensorMotorActive
            }),
            tools: () => ({ registerTools: () => log.push('tools:register'), unregisterTools: () => log.push('tools:unregister') })
        };
        const contribution = new CognitiveStartupContribution(services, {
            ready: Promise.resolve(),
            get: <T>(name: string, fallback?: T) => (name in preferences ? preferences[name] : fallback) as T,
            onPreferenceChanged: listener => { listeners.push(listener); return { dispose: () => listeners.splice(listeners.indexOf(listener), 1) }; }
        });
        const change = async (name: string, value: boolean) => {
            preferences[name] = value;
            listeners.forEach(listener => listener({ preferenceName: name }));
            await new Promise(resolve => setTimeout(resolve, 0));
        };
        return { contribution, log, change };
    }

    it('starts the editor integration and tools by default, and neither watcher', async () => {
        const { contribution, log } = harness({});
        await contribution.onStart();
        expect(log).to.deep.equal(['editor:start', 'tools:register']);
        expect(contribution.active).to.deep.equal([EDITOR_INTEGRATION_PREFERENCE, TOOLS_PREFERENCE].sort());
    });

    it('starts the watchers only when their preference says so, and follows changes', async () => {
        const { contribution, log, change } = harness({ [EDITOR_INTEGRATION_PREFERENCE]: false, [TOOLS_PREFERENCE]: false });
        await contribution.onStart();
        expect(log).to.deep.equal([]);
        await change(SENSOR_MOTOR_PREFERENCE, true);
        await change(BEHAVIOR_MONITORING_PREFERENCE, true);
        expect(log).to.deep.equal(['sensor-motor:start', 'monitor:start']);
        await change(SENSOR_MOTOR_PREFERENCE, false);
        expect(log[log.length - 1]).to.equal('sensor-motor:stop');
    });

    it('stops everything it started when the application stops', async () => {
        const { contribution, log } = harness({ [SENSOR_MOTOR_PREFERENCE]: true });
        await contribution.onStart();
        contribution.onStop();
        expect(log.slice(-3).sort()).to.deep.equal(['editor:stop', 'sensor-motor:stop', 'tools:unregister']);
        expect(contribution.active).to.deep.equal([]);
    });

    it('keeps going when one service fails to start', async () => {
        const { contribution, log } = harness({});
        (contribution as any).services.editorIntegration = () => { throw new Error('no editor'); };
        const error = console.error;
        console.error = () => undefined;
        try { await contribution.onStart(); } finally { console.error = error; }
        expect(log).to.deep.equal(['tools:register']);
        expect(contribution.active).to.deep.equal([TOOLS_PREFERENCE]);
    });
});

describe('OpenCog tools for language models', () => {
    it('registers every tool, parses the JSON arguments a model sends, and unregisters', async () => {
        const container = withTheiaMocks(new Container());
        container.bind(OpenCogService).toConstantValue({
            queryAtoms: async (pattern: any) => [{ type: pattern.type, name: 'found' }],
            recognizePatterns: async () => [], reason: async () => ({ confidence: 0 })
        });
        container.bind(KnowledgeManagementService).toConstantValue({ searchAtoms: async () => [] });
        container.bind(OpenCogToolContribution).toSelf();
        const tools = container.get(OpenCogToolContribution);
        const registry: any = container.get(ToolInvocationRegistry);

        tools.registerTools();
        const registered = registry.getAllFunctions();
        expect(registered).to.have.length(tools.getTools().length);
        expect(registered.every((tool: any) => tool.providerName === 'opencog')).to.equal(true);

        const answer = await registry.getFunction('atomspace-query').handler(JSON.stringify({ pattern: { type: 'ConceptNode' } }));
        expect(JSON.stringify(answer)).to.contain('found');

        tools.unregisterTools();
        expect(registry.getAllFunctions()).to.have.length(0);
    });
});
