import { expect } from 'chai';
import { CogServerStandIn } from './cogserver-stand-in';
import { CogServerClient, CogServerError, CogServerUnreachableError, encodeNodeName, decodeNodeName } from '../node/cogserver-client';
import { CogServerAtomStore, InMemoryAtomStore, createAtomStore, contentId, OPENCOG_SERVER_URL } from '../node/atom-store';
import { AtomSpaceService } from '../node/atomspace-service';
import { Atom } from '../common/opencog-types';

/**
 * These specs run against `CogServerStandIn`, which reproduces the JSON shell's protocol as read
 * from the OpenCog source. They prove the client against that transcription, not against OpenCog.
 * The block at the end runs against a real CogServer when OPENCOG_LIVE_TEST_URL names one.
 */
for (const transport of ['http', 'websocket'] as const) describe(`AtomSpace on a CogServer (protocol stand-in, ${transport})`, () => {
    let server: CogServerStandIn;
    let store: CogServerAtomStore;
    const opened: Array<{ close(): void }> = [];
    const address = () => transport === 'http' ? server.url : server.wsUrl;
    const connect = () => {
        const made = CogServerAtomStore.connect(address());
        opened.push(made.client);
        return made;
    };
    const newClient = (url = address(), options?: any) => {
        const made = new CogServerClient(url, options);
        opened.push(made);
        return made;
    };

    beforeEach(async () => {
        server = new CogServerStandIn();
        await server.start();
        store = connect();
    });
    afterEach(async () => {
        opened.splice(0).forEach(client => client.close());
        await server.stop();
    });

    it('sends commands in the form the JSON shell parses', async () => {
        const client = newClient();
        expect(await client.version()).to.equal('5.0.4');
        await client.makeAtom({ type: 'ConceptNode', name: 'a "quoted" \\ name' });
        expect(server.commands).to.deep.equal([
            'AtomSpace.version()',
            'AtomSpace.makeAtom({"type":"ConceptNode","name":"a \\"quoted\\" \\\\ name"})'
        ]);
        expect(await client.getAtoms('ConceptNode')).to.deep.equal([{ type: 'ConceptNode', name: 'a "quoted" \\ name' }]);
    });

    it('carries control characters in names through the line-oriented shell', async () => {
        const name = 'line one\nline\ttwo 100%';
        expect(decodeNodeName(encodeNodeName(name))).to.equal(name);
        expect(encodeNodeName('plain name')).to.equal('plain name');
        const id = await store.add({ type: 'ConceptNode', name });
        expect((await store.get(id))!.name).to.equal(name);
    });

    it('reads values the server prints with raw control characters', async () => {
        // A real CogServer holds its ANSI prompt on (CogServerNode "cogserver"), escape codes unescaped.
        const node = { type: 'ConceptNode', name: 'cogserver' };
        await store.client.setValue(node, { type: 'PredicateNode', name: '*-ansi-prompt-*' },
            { type: 'StringValue', value: ['\u001b[0;32mopencog\u001b[1;32m> \u001b[0m'] });
        const values = await store.client.getValues(node);
        expect((values[0].value as any).value[0]).to.equal('\u001b[0;32mopencog\u001b[1;32m> \u001b[0m');
        expect((await store.find({ name: 'cogserver' })).length).to.equal(1);
    });

    it('stores a type the server defines as itself', async () => {
        const id = await store.add({ type: 'ConceptNode', name: 'cat', truthValue: { strength: 0.9, confidence: 0.123456789 } });
        expect(id).to.equal('{"type":"ConceptNode","name":"cat"}');
        expect(server.atoms.has('(ConceptNode "cat")')).to.equal(true);
        const back = await store.get(id);
        expect(back).to.deep.include({ type: 'ConceptNode', name: 'cat', id });
        // The shell prints six decimals; the exact value comes back from the record.
        expect(back!.truthValue).to.deep.equal({ strength: 0.9, confidence: 0.123456789 });
        expect(server.values.get('(ConceptNode "cat")')!.get('(PredicateNode "*-TruthValueKey-*")')!.value)
            .to.deep.equal({ type: 'FloatValue', value: [0.9, 0.123456789] });
    });

    it('takes a truth value changed on the server over its own record of it', async () => {
        const id = await store.add({ type: 'ConceptNode', name: 'cat', truthValue: { strength: 0.9, confidence: 0.5 } });
        await store.client.setValue({ type: 'ConceptNode', name: 'cat' }, { type: 'PredicateNode', name: '*-TruthValueKey-*' },
            { type: 'FloatValue', value: [0.2, 0.7] });
        expect((await store.get(id))!.truthValue).to.deep.equal({ strength: 0.2, confidence: 0.7 });
    });

    it('stores a type the server does not define as an edge labelled with the type', async () => {
        const fn: Atom = { type: 'FunctionNode', name: 'parse', metadata: { file: 'a.ts', line: 3 } };
        const id = await store.add(fn);
        expect(server.atoms.has('(EdgeLink (PredicateNode "ai-opencog:FunctionNode") (ItemNode "parse"))')).to.equal(true);
        expect(await store.get(id)).to.deep.equal({ ...fn, id });
        const found = await store.find({ type: 'FunctionNode' });
        expect(found.map(a => a.name)).to.deep.equal(['parse']);
        // Neither the label nor the body shows up as an atom of the knowledge.
        expect((await store.find({})).map(a => a.type)).to.deep.equal(['FunctionNode']);
    });

    it('stores links, with their outgoing atoms, and reads them back', async () => {
        const link: Atom = {
            type: 'InheritanceLink',
            outgoing: [{ type: 'ConceptNode', name: 'cat' }, { type: 'ClassNode', name: 'Animal' }],
            truthValue: { strength: 1, confidence: 0.8 }
        };
        const id = await store.add(link);
        const back = await store.get(id);
        expect(back!.outgoing).to.deep.equal(link.outgoing);
        expect(back!.truthValue).to.deep.equal(link.truthValue);
        expect((await store.find({ type: 'ConceptNode', name: 'cat' })).length).to.equal(1);
    });

    it('labels a link the server refuses to build as itself', async () => {
        server.refusedLinkTypes.add('EvaluationLink');
        const link: Atom = { type: 'EvaluationLink', outgoing: [{ type: 'PredicateNode', name: 'likes' }, { type: 'ConceptNode', name: 'cat' }] };
        const id = await store.add(link);
        expect((await store.get(id))!.type).to.equal('EvaluationLink');
        // A second connection, with no memory of the fallback, still finds it by its content id.
        expect((await connect().get(id))!.outgoing).to.deep.equal(link.outgoing);
    });

    it('keeps a caller-given id on the server, where another connection finds it', async () => {
        await store.add({ id: 'my-id', type: 'ConceptNode', name: 'dog', attentionValue: { sti: 5, lti: 1 } as any });
        const other = connect();
        const atom = await other.get('my-id');
        expect(atom).to.deep.include({ id: 'my-id', name: 'dog' });
        expect(atom!.attentionValue).to.deep.equal({ sti: 5, lti: 1 });
        expect(await other.remove('my-id')).to.equal(true);
        expect(await store.get('my-id')).to.equal(undefined);
    });

    it('updates values in place and moves an atom whose content changes', async () => {
        const id = await store.add({ id: 'k', type: 'ConceptNode', name: 'old' });
        expect(await store.update(id, { truthValue: { strength: 0.4, confidence: 0.6 } })).to.equal(true);
        expect((await store.get(id))!.truthValue).to.deep.equal({ strength: 0.4, confidence: 0.6 });
        expect(await store.update(id, { name: 'new' })).to.equal(true);
        expect(server.atoms.has('(ConceptNode "old")')).to.equal(false);
        expect(await store.get(id)).to.deep.include({ id: 'k', name: 'new' });
        expect(await store.update('absent', { name: 'x' })).to.equal(false);
    });

    it('owns the members a link brings into existence, with their values, and no others', async () => {
        await store.client.makeAtom({ type: 'ConceptNode', name: 'already-there' });
        await store.add({
            type: 'InheritanceLink',
            outgoing: [{ type: 'ConceptNode', name: 'new', truthValue: { strength: 0.5, confidence: 0.5 } }, { type: 'ConceptNode', name: 'already-there' }]
        });
        expect((await store.get(contentId({ type: 'ConceptNode', name: 'new' })))!.truthValue).to.deep.equal({ strength: 0.5, confidence: 0.5 });
        await store.clear();
        expect((await store.find({})).map(a => a.name)).to.deep.equal(['already-there']);
    });

    it('does not remove an atom another atom links to', async () => {
        await store.add({ type: 'InheritanceLink', outgoing: [{ type: 'ConceptNode', name: 'cat' }, { type: 'ConceptNode', name: 'animal' }] });
        expect(await store.remove(contentId({ type: 'ConceptNode', name: 'cat' }))).to.equal(false);
        expect(server.atoms.has('(ConceptNode "cat")')).to.equal(true);
    });

    it('clears only the atoms this extension put there', async () => {
        await store.client.makeAtom({ type: 'ConceptNode', name: 'someone-elses' });
        await store.add({ type: 'ConceptNode', name: 'mine' });
        await store.add({ type: 'FunctionNode', name: 'f' });
        await store.add({ type: 'InheritanceLink', outgoing: [{ type: 'ConceptNode', name: 'mine' }, { type: 'ConceptNode', name: 'someone-elses' }] });
        await store.clear();
        expect((await store.find({})).map(a => a.name)).to.deep.equal(['someone-elses']);
        expect(server.atoms.has('(ItemNode "f")')).to.equal(false);
    });

    it('reports the size the server counts', async () => {
        await store.add({ type: 'ConceptNode', name: 'a' });
        // The atom and the predicate its record is keyed by.
        expect(await store.size()).to.equal(server.atoms.size);
        expect(await store.describe()).to.deep.include({ kind: 'cogserver', url: address(), transport, version: '5.0.4' });
    });

    it('fails plainly when the server refuses, is not a CogServer, or is not there', async () => {
        const client = newClient();
        let error: any;
        await client.makeAtom({ type: 'NoSuchNode', name: 'x' }).catch(e => error = e);
        expect(error).to.be.instanceOf(CogServerError);
        expect(error.message).to.contain('refused makeAtom');

        const url = address();
        await server.stop();
        error = undefined;
        await newClient(url).version().catch(e => error = e);
        expect(error).to.be.instanceOf(CogServerUnreachableError);
        expect(error.message).to.contain(url);
        expect(() => new CogServerClient('localhost:18080')).to.throw(CogServerError);
    });

    it('is what the AtomSpace service uses when a server is configured', async () => {
        expect(createAtomStore({}).kind).to.equal('memory');
        const configured = createAtomStore({ [OPENCOG_SERVER_URL]: address() });
        expect(configured.kind).to.equal('cogserver');

        const service = new AtomSpaceService().useAtomStore(configured);
        const id = await service.addAtom({ type: 'ConceptNode', name: 'through-the-service', truthValue: { strength: 0.7, confidence: 0.9 } });
        expect(server.atoms.has('(ConceptNode "through-the-service")')).to.equal(true);
        expect((await service.queryAtoms({ type: 'ConceptNode' })).map(a => a.name)).to.deep.equal(['through-the-service']);
        expect(await service.updateAtom(id, { truthValue: { strength: 0.1, confidence: 0.9 } })).to.equal(true);
        const exported = JSON.parse(await service.exportAtomSpace());
        expect(exported[0].truthValue.strength).to.equal(0.1);
        await service.importAtomSpace(JSON.stringify([{ id: 'x', type: 'ConceptNode', name: 'imported' }]));
        expect((await service.queryAtoms({})).map(a => a.name)).to.deep.equal(['imported']);
        expect(await service.removeAtom('x')).to.equal(true);
        expect(await service.describeAtomStore()).to.deep.include({ kind: 'cogserver' });
    });

    it('answers many commands at once, each with its own reply', async () => {
        const client = newClient();
        const names = Array.from({ length: 60 }, (_unused, i) => `n${i}`);
        await Promise.all(names.map(name => client.makeAtom({ type: 'ConceptNode', name })));
        const held = await Promise.all(names.map(async name => [name, await client.haveAtom({ type: 'ConceptNode', name })]));
        expect(held.every(([, there]) => there === true)).to.equal(true);
        const versions = await Promise.all([client.version(), client.reportCounts(), client.version()]);
        expect(versions).to.deep.equal(['5.0.4', { ConceptNode: 60 }, '5.0.4']);
        // A reply longer than one frame is put back together.
        expect((await client.getAtoms('ConceptNode')).length).to.equal(60);
        if (transport === 'websocket') {
            // One websocket carried all of it.
            expect(server.connections).to.equal(1);
        }
    });

    if (transport === 'websocket') {
        it('keeps its websockets open between commands and reconnects after losing them', async () => {
            const client = newClient(address());
            await client.version();
            await client.version();
            expect(server.connections).to.equal(1);
            server.dropSockets();
            await new Promise(resolve => setTimeout(resolve, 50));
            expect(await client.version()).to.equal('5.0.4');
            expect(server.connections).to.equal(2);
        });

        it('closes an idle websocket, giving its place on the server back, and opens another when needed', async () => {
            const client = newClient(address(), { idleMs: 40 });
            await client.version();
            expect(server.openSockets).to.equal(1);
            await new Promise(resolve => setTimeout(resolve, 150));
            expect(server.openSockets).to.equal(0);
            expect(await client.version()).to.equal('5.0.4');
            expect(server.connections).to.equal(2);
        });

        it('uses more websockets only when told to', async () => {
            const client = newClient(address(), { maxSockets: 3 });
            await Promise.all(Array.from({ length: 30 }, () => client.version()));
            expect(server.connections).to.equal(3);
        });

        it('fails the command in flight when the connection is lost or goes quiet', async () => {
            const client = newClient(address(), { maxSockets: 1, timeoutMs: 150 });
            await client.version();
            server.silent = true;
            let error: any;
            await client.version().catch(e => error = e);
            expect(error).to.be.instanceOf(CogServerUnreachableError);
            expect(error.message).to.contain('no answer');
            server.silent = false;
            expect(await client.version()).to.equal('5.0.4');
        });

        it('says so when the address is not a CogServer websocket', async () => {
            let error: any;
            await newClient(address().replace(/\/?$/, '')).version();
            const http = require('http');
            const plain = http.createServer((_q: any, r: any) => { r.writeHead(404); r.end(); });
            await new Promise<void>(resolve => plain.listen(0, '127.0.0.1', resolve));
            await newClient(`ws://127.0.0.1:${plain.address().port}`).version().catch(e => error = e);
            plain.close();
            expect(error).to.be.instanceOf(CogServerError);
            expect(error.message).to.contain('not a CogServer JSON websocket');
        });
    }

    it('does not fall back to memory when the configured server is unreachable', async () => {
        const url = address();
        await server.stop();
        const service = new AtomSpaceService().useAtomStore(createAtomStore({ [OPENCOG_SERVER_URL]: url }));
        let error: any;
        await service.addAtom({ type: 'ConceptNode', name: 'x' }).catch(e => error = e);
        expect(error).to.be.instanceOf(CogServerUnreachableError);
    });
});

describe('AtomSpace in memory', () => {
    it('behaves as before when no server is configured', async () => {
        const store = new InMemoryAtomStore();
        expect(await store.add({ type: 'ConceptNode', name: 'a' })).to.equal('atom_1');
        expect(await store.add({ id: 'given', type: 'ConceptNode', name: 'b' })).to.equal('given');
        expect(await store.update('given', { name: 'c' })).to.equal(true);
        expect((await store.find({ name: 'c' }))[0].id).to.equal('given');
        expect(await store.size()).to.equal(2);
        await store.load([{ id: 'only', type: 'ConceptNode', name: 'z' }, { type: 'ConceptNode', name: 'no-id' }]);
        expect(await store.size()).to.equal(1);
        await store.clear();
        expect(await store.add({ type: 'ConceptNode', name: 'a' })).to.equal('atom_1');
    });
});

const liveBase = process.env.OPENCOG_LIVE_TEST_URL;
for (const transport of ['http', 'websocket'] as const) (liveBase ? describe : describe.skip)(`AtomSpace on a real CogServer (OPENCOG_LIVE_TEST_URL, ${transport})`, () => {
    const liveUrl = liveBase && liveBase.replace(/^(http|ws)/, transport === 'http' ? 'http' : 'ws');
    const opened: CogServerAtomStore[] = [];
    const connectLive = () => {
        // A short idle time: the tests open several clients, and the server has few places.
        const made = CogServerAtomStore.connect(liveUrl!, { idleMs: 50 });
        opened.push(made);
        return made;
    };
    afterEach(() => opened.splice(0).forEach(made => made.dispose()));

    if (transport === 'websocket') {
        it('gets by on one of the server\'s connection places however many clients there are', async () => {
            // A real CogServer admits as many connections as it has CPUs. Twenty clients, in turn and then at once.
            const clients = Array.from({ length: 20 }, () => connectLive());
            for (const client of clients) {
                expect(await client.client.version()).to.be.a('string');
            }
            const versions = await Promise.all(clients.map(client => client.client.version()));
            expect(new Set(versions).size).to.equal(1);
        });
    }

    it('uses the transport the address names', async () => {
        const info = await connectLive().describe();
        expect(info.transport).to.equal(transport);
        expect(info.version).to.be.a('string');
    });

    it('answers many commands at once and returns a long reply whole', async () => {
        const store = connectLive();
        const tag = `ai-opencog-live-${transport}-${Date.now()}`;
        const names = Array.from({ length: 400 }, (_unused, i) => `${tag} bulk ${i} ${'x'.repeat(200)}`);
        await Promise.all(names.map(name => store.client.makeAtom({ type: 'ConceptNode', name })));
        const listed = new Set((await store.client.getAtoms('ConceptNode')).map(atom => (atom as { name: string }).name));
        expect(names.every(name => listed.has(name))).to.equal(true);
        const removed = await Promise.all(names.map(name => store.client.extract({ type: 'ConceptNode', name }, false)));
        expect(removed.every(Boolean)).to.equal(true);
    });

    it('round-trips defined and undefined types, values, and cleans up after itself', async () => {
        const store = connectLive();
        const tag = `ai-opencog-live-${transport}-${Date.now()}`;
        const info = await store.describe();
        expect(info.version).to.be.a('string');
        const a = await store.add({ type: 'ConceptNode', name: `${tag} "a"`, truthValue: { strength: 0.9, confidence: 0.123456789 }, metadata: { tag } });
        const f = await store.add({ id: `${tag}-f`, type: 'FunctionNode', name: `${tag}\nfn` });
        const l = await store.add({ type: 'InheritanceLink', outgoing: [{ type: 'ConceptNode', name: `${tag} "a"` }, { type: 'ConceptNode', name: `${tag} b` }] });
        try {
            expect((await store.get(a))!.truthValue).to.deep.equal({ strength: 0.9, confidence: 0.123456789 });
            expect((await store.get(a))!.metadata).to.deep.equal({ tag });
            expect(await connectLive().get(`${tag}-f`)).to.deep.include({ type: 'FunctionNode', name: `${tag}\nfn` });
            expect((await store.get(l))!.outgoing!.length).to.equal(2);
            expect(await store.remove(a)).to.equal(false);  // held by the link
        } finally {
            expect(await store.remove(l)).to.equal(true);
            expect(await store.remove(a)).to.equal(true);
            expect(await store.remove(f)).to.equal(true);
            await store.client.extract({ type: 'ConceptNode', name: `${tag} b` }, false);
        }
        expect(await store.get(a)).to.equal(undefined);
    });

    it('carries names that could confuse the server\'s hand-written parser', async () => {
        const store = connectLive();
        const tag = `ai-opencog-live-${transport}-${Date.now()}`;
        const names = [
            `${tag} {"type": "X", "key": {"value": [1, 2]}}`,
            `${tag} back\\slash "quote" 'single' ) ( ] [ , :`,
            `${tag} unicode \u00e9\u4e2d\ud83d\ude00`,
            `${tag} tab\there\nnewline 100%`
        ];
        for (const name of names) {
            const id = await store.add({ type: 'ConceptNode', name, metadata: { name } });
            const back = await store.get(id);
            expect(back, name).to.not.equal(undefined);
            expect(back!.name).to.equal(name);
            expect(back!.metadata).to.deep.equal({ name });
            expect((await store.find({ type: 'ConceptNode', name })).length, name).to.equal(1);
            expect(await store.remove(id), name).to.equal(true);
        }
    });

    it('stores every link type the extension uses, as itself or labelled, and reads it back', async () => {
        const store = connectLive();
        const tag = `ai-opencog-live-${transport}-${Date.now()}`;
        const a = { type: 'ConceptNode', name: `${tag} a` };
        const b = { type: 'ConceptNode', name: `${tag} b` };
        const p = { type: 'PredicateNode', name: `${tag} p` };
        const links: Atom[] = [
            { type: 'EvaluationLink', outgoing: [p, { type: 'ListLink', outgoing: [a, b] }] },
            { type: 'EvaluationLink', outgoing: [a, b] },
            { type: 'ImplicationLink', outgoing: [a, b] },
            { type: 'InheritanceLink', outgoing: [a, b] },
            { type: 'SimilarityLink', outgoing: [a, b] },
            { type: 'NotLink', outgoing: [a] },
            { type: 'ListLink', outgoing: [a, b] },
            { type: 'DependencyLink', outgoing: [{ type: 'FunctionNode', name: `${tag} f` }, { type: 'ClassNode', name: `${tag} C` }] }
        ];
        const ids: string[] = [];
        for (const link of links) {
            const id = await store.add({ ...link, truthValue: { strength: 0.75, confidence: 0.5 } });
            ids.push(id);
            const back = await connectLive().get(id);
            expect(back, link.type).to.not.equal(undefined);
            expect(back!.type).to.equal(link.type);
            expect(back!.outgoing, link.type).to.deep.equal(link.outgoing);
            expect(back!.truthValue, link.type).to.deep.equal({ strength: 0.75, confidence: 0.5 });
        }
        await store.clear();
        for (const id of ids) {
            expect(await store.get(id), id).to.equal(undefined);
        }
        // The members the links brought with them are gone too; nothing of this test is left.
        const left = (await store.find({})).filter(atom => JSON.stringify(atom).includes(tag));
        expect(left).to.deep.equal([]);
    });

    it('runs the AtomSpace service on the real server and leaves other atoms alone', async () => {
        const tag = `ai-opencog-live-${transport}-${Date.now()}`;
        const store = connectLive();
        const foreign = { type: 'ConceptNode', name: `${tag} not-ours` };
        await store.client.makeAtom(foreign);
        const service = new AtomSpaceService().useAtomStore(store);
        const before = await service.getAtomSpaceSize();
        const id = await service.addAtom({ id: `${tag}-id`, type: 'FunctionNode', name: `${tag} fn`, truthValue: { strength: 0.3, confidence: 0.9 } });
        expect(await service.getAtomSpaceSize()).to.be.greaterThan(before);
        expect((await service.queryAtoms({ type: 'FunctionNode', name: `${tag} fn` }))[0].id).to.equal(id);
        expect(await service.updateAtom(id, { truthValue: { strength: 0.6, confidence: 0.9 } })).to.equal(true);
        expect(await service.updateAtom(id, { name: `${tag} renamed` })).to.equal(true);
        const renamed = await new AtomSpaceService().useAtomStore(connectLive()).queryAtoms({ name: `${tag} renamed` });
        expect(renamed[0]).to.deep.include({ id, type: 'FunctionNode' });
        expect(renamed[0].truthValue).to.deep.equal({ strength: 0.6, confidence: 0.9 });
        expect((await service.describeAtomStore()).kind).to.equal('cogserver');
        await service.clearAtomSpace();
        expect(await service.queryAtoms({ name: `${tag} renamed` })).to.deep.equal([]);
        expect(await store.client.haveAtom(foreign)).to.equal(true);
        expect(await store.client.extract(foreign, false)).to.equal(true);
    });
});
