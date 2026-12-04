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
describe('AtomSpace on a CogServer (protocol stand-in)', () => {
    let server: CogServerStandIn;
    let store: CogServerAtomStore;

    beforeEach(async () => {
        server = new CogServerStandIn();
        await server.start();
        store = CogServerAtomStore.connect(server.url);
    });
    afterEach(() => server.stop());

    it('sends commands in the form the JSON shell parses', async () => {
        const client = new CogServerClient(server.url);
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
        expect((await CogServerAtomStore.connect(server.url).get(id))!.outgoing).to.deep.equal(link.outgoing);
    });

    it('keeps a caller-given id on the server, where another connection finds it', async () => {
        await store.add({ id: 'my-id', type: 'ConceptNode', name: 'dog', attentionValue: { sti: 5, lti: 1 } as any });
        const other = CogServerAtomStore.connect(server.url);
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
        expect(await store.describe()).to.deep.include({ kind: 'cogserver', url: server.url, version: '5.0.4' });
    });

    it('fails plainly when the server refuses, is not a CogServer, or is not there', async () => {
        const client = new CogServerClient(server.url);
        let error: any;
        await client.makeAtom({ type: 'NoSuchNode', name: 'x' }).catch(e => error = e);
        expect(error).to.be.instanceOf(CogServerError);
        expect(error.message).to.contain('refused makeAtom');

        const url = server.url;
        await server.stop();
        error = undefined;
        await new CogServerClient(url).version().catch(e => error = e);
        expect(error).to.be.instanceOf(CogServerUnreachableError);
        expect(error.message).to.contain(url);
        expect(() => new CogServerClient('localhost:18080')).to.throw(CogServerError);
    });

    it('is what the AtomSpace service uses when a server is configured', async () => {
        expect(createAtomStore({}).kind).to.equal('memory');
        const configured = createAtomStore({ [OPENCOG_SERVER_URL]: server.url });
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

    it('does not fall back to memory when the configured server is unreachable', async () => {
        const url = server.url;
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

const liveUrl = process.env.OPENCOG_LIVE_TEST_URL;
(liveUrl ? describe : describe.skip)('AtomSpace on a real CogServer (OPENCOG_LIVE_TEST_URL)', () => {
    it('round-trips defined and undefined types, values, and cleans up after itself', async () => {
        const store = CogServerAtomStore.connect(liveUrl!);
        const tag = `ai-opencog-live-${Date.now()}`;
        const info = await store.describe();
        expect(info.version).to.be.a('string');
        const a = await store.add({ type: 'ConceptNode', name: `${tag} "a"`, truthValue: { strength: 0.9, confidence: 0.123456789 }, metadata: { tag } });
        const f = await store.add({ id: `${tag}-f`, type: 'FunctionNode', name: `${tag}\nfn` });
        const l = await store.add({ type: 'InheritanceLink', outgoing: [{ type: 'ConceptNode', name: `${tag} "a"` }, { type: 'ConceptNode', name: `${tag} b` }] });
        try {
            expect((await store.get(a))!.truthValue).to.deep.equal({ strength: 0.9, confidence: 0.123456789 });
            expect((await store.get(a))!.metadata).to.deep.equal({ tag });
            expect(await CogServerAtomStore.connect(liveUrl!).get(`${tag}-f`)).to.deep.include({ type: 'FunctionNode', name: `${tag}\nfn` });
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
});
