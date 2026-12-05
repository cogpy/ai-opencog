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

import { Atom, AtomPattern, AttentionValue, TruthValue } from '../common/opencog-types';
import { CogServerClient, CogServerClientOptions, CogServerError, WireAtom, WireValue, isWireNode } from './cogserver-client';

/**
 * Where the atoms of the AtomSpace service live: in this process, or in a real OpenCog
 * AtomSpace behind a CogServer.
 */
export interface AtomStore {
    readonly kind: 'memory' | 'cogserver';
    add(atom: Atom): Promise<string>;
    get(id: string): Promise<Atom | undefined>;
    remove(id: string): Promise<boolean>;
    update(id: string, updates: Partial<Atom>): Promise<boolean>;
    /** Atoms of the given type and name; every atom when neither is given. */
    find(pattern: Pick<AtomPattern, 'type' | 'name'>): Promise<Atom[]>;
    size(): Promise<number>;
    clear(): Promise<void>;
    /** Replaces the store's atoms (for a server: the atoms this extension owns) with the given ones. */
    load(atoms: Atom[]): Promise<void>;
    describe(): Promise<Record<string, unknown>>;
    /** Lets go of any connection held open. */
    dispose?(): void;
}

/**
 * Environment variable naming the CogServer: `http://localhost:18080` for a connection per
 * command, `ws://localhost:18080` for websockets that stay open.
 */
export const OPENCOG_SERVER_URL = 'OPENCOG_SERVER_URL';

/**
 * The store the environment asks for: a CogServer when `OPENCOG_SERVER_URL` is set,
 * otherwise this process. A configured server that cannot be reached is an error on
 * every operation; there is no quiet fallback to memory.
 */
export function createAtomStore(env: Record<string, string | undefined> = process.env): AtomStore {
    const url = (env[OPENCOG_SERVER_URL] || '').trim();
    return url ? new CogServerAtomStore(new CogServerClient(url)) : new InMemoryAtomStore();
}

// =========================================================================================

export class InMemoryAtomStore implements AtomStore {
    readonly kind = 'memory' as const;
    private atoms = new Map<string, Atom>();
    private nextAtomId = 1;

    async add(atom: Atom): Promise<string> {
        const id = atom.id || `atom_${this.nextAtomId++}`;
        this.atoms.set(id, { ...atom, id });
        return id;
    }

    async get(id: string): Promise<Atom | undefined> {
        return this.atoms.get(id);
    }

    async remove(id: string): Promise<boolean> {
        return this.atoms.delete(id);
    }

    async update(id: string, updates: Partial<Atom>): Promise<boolean> {
        const existing = this.atoms.get(id);
        if (!existing) {
            return false;
        }
        this.atoms.set(id, { ...existing, ...updates, id });
        return true;
    }

    async find(pattern: Pick<AtomPattern, 'type' | 'name'>): Promise<Atom[]> {
        const found: Atom[] = [];
        for (const atom of this.atoms.values()) {
            if ((!pattern.type || atom.type === pattern.type) && (!pattern.name || atom.name === pattern.name)) {
                found.push(atom);
            }
        }
        return found;
    }

    async size(): Promise<number> {
        return this.atoms.size;
    }

    async clear(): Promise<void> {
        this.atoms.clear();
        this.nextAtomId = 1;
    }

    async load(atoms: Atom[]): Promise<void> {
        this.atoms.clear();
        for (const atom of atoms) {
            if (atom.id) {
                this.atoms.set(atom.id, atom);
            }
        }
    }

    async describe(): Promise<Record<string, unknown>> {
        return { kind: this.kind, atoms: this.atoms.size };
    }
}

// =========================================================================================

/** Where the AtomSpace keeps an atom's truth value (`opencog/atoms/base/Atom.cc`). */
const TRUTH_KEY: WireAtom = { type: 'PredicateNode', name: '*-TruthValueKey-*' };
/** Where this extension keeps what an AtomSpace atom has no place for: id, attention, metadata. */
const RECORD_KEY: WireAtom = { type: 'PredicateNode', name: '*-ai-opencog-*' };
/** Prefix of the predicate that carries an atom type the server does not define. */
const TYPE_PREFIX = 'ai-opencog:';

interface AtomRecord {
    id?: string;
    truthValue?: TruthValue;
    attentionValue?: AttentionValue;
    metadata?: Record<string, any>;
}

function isLink(atom: Atom): boolean {
    return Array.isArray(atom.outgoing) && (atom.outgoing.length > 0 || atom.name === undefined);
}

/** The content of an atom, and nothing else: what makes it this atom in an AtomSpace. */
function content(atom: Atom): WireAtom {
    return isLink(atom)
        ? { type: atom.type, outgoing: (atom.outgoing || []).map(content) }
        : { type: atom.type, name: atom.name ?? '' };
}

/** The id of an atom that was given none: its content, which a real AtomSpace identifies it by. */
export function contentId(atom: Atom): string {
    return JSON.stringify(content(atom));
}

function wireKey(wire: WireAtom): string {
    return JSON.stringify(isWireNode(wire)
        ? { type: wire.type, name: wire.name }
        : { type: wire.type, outgoing: wire.outgoing.map(w => JSON.parse(wireKey(w))) });
}

async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await run(items[index]);
        }
    });
    await Promise.all(workers);
    return results;
}

/**
 * Atoms held in a real OpenCog AtomSpace, through the JSON shell of its CogServer.
 *
 * How this extension's atoms sit in an AtomSpace:
 *
 *  - An AtomSpace identifies an atom by its content (type and name, or type and outgoing set),
 *    not by an id. The id of an atom is therefore its content, written as JSON, unless the
 *    caller gave one; a caller's id is kept in the atom's record on the server.
 *  - A type the server defines (`ConceptNode`, `InheritanceLink`, …) is stored as itself.
 *  - A type it does not define (`FunctionNode`, `ClassNode`, …) is stored as an edge labelled
 *    with the type: `(EdgeLink (PredicateNode "ai-opencog:FunctionNode") (ItemNode "name"))`
 *    for a node, and the same with a `ListLink` of the outgoing set for a link. A link the
 *    server refuses to build as itself is stored the same way.
 *  - The truth value is a `FloatValue [strength, confidence]` at `(PredicateNode "*-TruthValueKey-*")`,
 *    the AtomSpace's own key for it. Id, attention value and metadata are one `StringValue`
 *    at `(PredicateNode "*-ai-opencog-*")`; an atom carrying that key is one this extension put there.
 *
 * `find` returns every atom on the server, whoever put it there. `clear` and `load` remove
 * only atoms this extension put there, and never recursively, so a shared AtomSpace is not wiped.
 */
export class CogServerAtomStore implements AtomStore {
    readonly kind = 'cogserver' as const;

    private nodeTypes?: Set<string>;
    private linkTypes?: Set<string>;
    /** Caller-given id -> wire form of the atom. */
    private readonly aliases = new Map<string, WireAtom>();
    /** Content id -> wire form, for atoms whose wire form is not the default one. */
    private readonly forms = new Map<string, WireAtom>();
    private aliasesScanned = false;

    constructor(readonly client: CogServerClient) { }

    static connect(url: string, options?: CogServerClientOptions): CogServerAtomStore {
        return new CogServerAtomStore(new CogServerClient(url, options));
    }

    // --- type knowledge ---------------------------------------------------------------------

    private async types(): Promise<{ nodes: Set<string>; links: Set<string> }> {
        if (!this.nodeTypes || !this.linkTypes) {
            const [nodes, links] = await Promise.all([
                this.client.getSubTypes('Node', true),
                this.client.getSubTypes('Link', true)
            ]);
            for (const required of ['EdgeLink', 'ListLink', 'ItemNode', 'PredicateNode']) {
                if (!nodes.includes(required) && !links.includes(required)) {
                    throw new CogServerError(`The AtomSpace at ${this.client.baseUrl} does not define ${required}, which this extension stores its own atom types with`);
                }
            }
            this.nodeTypes = new Set(nodes);
            this.linkTypes = new Set(links);
        }
        return { nodes: this.nodeTypes, links: this.linkTypes };
    }

    // --- extension atom <-> AtomSpace atom ----------------------------------------------------

    private labelled(atom: Atom, known: { nodes: Set<string>; links: Set<string> }): WireAtom {
        const body: WireAtom = isLink(atom)
            ? { type: 'ListLink', outgoing: (atom.outgoing || []).map(child => this.toWire(child, known)) }
            : { type: 'ItemNode', name: atom.name ?? '' };
        return { type: 'EdgeLink', outgoing: [{ type: 'PredicateNode', name: TYPE_PREFIX + atom.type }, body] };
    }

    private toWire(atom: Atom, known: { nodes: Set<string>; links: Set<string> }): WireAtom {
        if (isLink(atom)) {
            return known.links.has(atom.type)
                ? { type: atom.type, outgoing: (atom.outgoing || []).map(child => this.toWire(child, known)) }
                : this.labelled(atom, known);
        }
        return known.nodes.has(atom.type) ? { type: atom.type, name: atom.name ?? '' } : this.labelled(atom, known);
    }

    private static labelOf(wire: WireAtom): string | undefined {
        if (isWireNode(wire) || wire.type !== 'EdgeLink' || wire.outgoing.length !== 2) {
            return undefined;
        }
        const [label, body] = wire.outgoing;
        if (!isWireNode(label) || label.type !== 'PredicateNode' || !label.name.startsWith(TYPE_PREFIX)) {
            return undefined;
        }
        return body.type === 'ItemNode' || body.type === 'ListLink' ? label.name.slice(TYPE_PREFIX.length) : undefined;
    }

    private fromWire(wire: WireAtom): Atom {
        const label = CogServerAtomStore.labelOf(wire);
        if (label !== undefined) {
            const body = (wire as { outgoing: WireAtom[] }).outgoing[1];
            return isWireNode(body)
                ? { type: label, name: body.name }
                : { type: label, outgoing: body.outgoing.map(child => this.fromWire(child)) };
        }
        return isWireNode(wire)
            ? { type: wire.type, name: wire.name }
            : { type: wire.type, outgoing: wire.outgoing.map(child => this.fromWire(child)) };
    }

    private static isBookkeeping(wire: WireAtom): boolean {
        return isWireNode(wire) && wire.type === 'PredicateNode'
            && (wire.name === (TRUTH_KEY as { name: string }).name
                || wire.name === (RECORD_KEY as { name: string }).name
                || wire.name.startsWith(TYPE_PREFIX));
    }

    // --- values -----------------------------------------------------------------------------

    private static encodeRecord(record: AtomRecord): WireValue {
        return { type: 'StringValue', value: [Buffer.from(JSON.stringify(record), 'utf8').toString('base64url')] };
    }

    private static decodeRecord(value: unknown): AtomRecord | undefined {
        const first = (value as WireValue | undefined)?.value?.[0];
        if (typeof first !== 'string') {
            return undefined;
        }
        try {
            const record = JSON.parse(Buffer.from(first, 'base64url').toString('utf8'));
            return record && typeof record === 'object' ? record as AtomRecord : undefined;
        } catch {
            return undefined;
        }
    }

    private async hydrate(wire: WireAtom): Promise<{ atom: Atom; owned: boolean }> {
        const atom = this.fromWire(wire);
        let record: AtomRecord | undefined;
        let serverTruth: TruthValue | undefined;
        for (const { key, value } of await this.client.getValues(wire)) {
            if (!isWireNode(key) || key.type !== 'PredicateNode') {
                continue;
            }
            if (key.name === (RECORD_KEY as { name: string }).name) {
                record = CogServerAtomStore.decodeRecord(value);
            } else if (key.name === (TRUTH_KEY as { name: string }).name) {
                const numbers = (value as WireValue).value;
                if (Array.isArray(numbers) && numbers.length >= 2) {
                    serverTruth = { strength: Number(numbers[0]), confidence: Number(numbers[1]) };
                }
            }
        }
        if (serverTruth) {
            // The JSON shell prints floats to six decimals. The record keeps the value as it was
            // set; it is used while it still agrees with the server, so another writer's change wins.
            const exact = record?.truthValue;
            const agrees = exact
                && Math.abs(exact.strength - serverTruth.strength) < 1e-6
                && Math.abs(exact.confidence - serverTruth.confidence) < 1e-6;
            atom.truthValue = agrees ? exact : serverTruth;
        }
        if (record?.attentionValue) {
            atom.attentionValue = record.attentionValue;
        }
        if (record?.metadata) {
            atom.metadata = record.metadata;
        }
        atom.id = record?.id || contentId(atom);
        if (record?.id) {
            this.aliases.set(record.id, wire);
        }
        return { atom, owned: record !== undefined };
    }

    private async writeValues(wire: WireAtom, atom: Atom): Promise<void> {
        if (atom.truthValue) {
            await this.client.setValue(wire, TRUTH_KEY, {
                type: 'FloatValue', value: [atom.truthValue.strength, atom.truthValue.confidence]
            });
        }
        const record: AtomRecord = {};
        if (atom.id && atom.id !== contentId(atom)) {
            record.id = atom.id;
        }
        if (atom.truthValue) {
            record.truthValue = atom.truthValue;
        }
        if (atom.attentionValue) {
            record.attentionValue = atom.attentionValue;
        }
        if (atom.metadata) {
            record.metadata = atom.metadata;
        }
        await this.client.setValue(wire, RECORD_KEY, CogServerAtomStore.encodeRecord(record));
    }

    // --- listing ----------------------------------------------------------------------------

    /** Every atom on the server that is an atom of the knowledge, not part of how one is stored. */
    private async listWires(): Promise<WireAtom[]> {
        const all = await this.client.getAtoms('Atom', true);
        const bodies = new Set<string>();
        for (const wire of all) {
            if (CogServerAtomStore.labelOf(wire) !== undefined) {
                bodies.add(wireKey((wire as { outgoing: WireAtom[] }).outgoing[1]));
            }
        }
        return all.filter(wire => !CogServerAtomStore.isBookkeeping(wire) && !bodies.has(wireKey(wire)));
    }

    private async resolve(id: string): Promise<WireAtom | undefined> {
        const alias = this.aliases.get(id);
        if (alias) {
            return alias;
        }
        if (id.startsWith('{')) {
            let logical: Atom;
            try {
                logical = JSON.parse(id) as Atom;
            } catch {
                return undefined;
            }
            const known = await this.types();
            const candidates = [this.forms.get(id), this.toWire(logical, known), this.labelled(logical, known)];
            const tried = new Set<string>();
            for (const candidate of candidates) {
                if (!candidate || tried.has(wireKey(candidate))) {
                    continue;
                }
                tried.add(wireKey(candidate));
                if (await this.has(candidate)) {
                    return candidate;
                }
            }
            return undefined;
        }
        if (!this.aliasesScanned) {
            // An id given by another process: it is in some atom's record. Read them once.
            await mapLimit(await this.listWires(), 8, wire => this.hydrate(wire));
            this.aliasesScanned = true;
        }
        return this.aliases.get(id);
    }

    /** Whether the server holds the atom; a form the server will not even parse is not held. */
    private async has(wire: WireAtom): Promise<boolean> {
        try {
            return await this.client.haveAtom(wire);
        } catch (error) {
            if (error instanceof CogServerError && error.name === 'CogServerError') {
                return false;
            }
            throw error;
        }
    }

    // --- AtomStore --------------------------------------------------------------------------

    /** The atoms in the outgoing sets below `atom` that the server does not hold yet. */
    private async newMembers(atom: Atom, known: { nodes: Set<string>; links: Set<string> }): Promise<Array<{ atom: Atom; wire: WireAtom }>> {
        const members = new Map<string, { atom: Atom; wire: WireAtom }>();
        const visit = (parent: Atom) => {
            for (const child of isLink(parent) ? parent.outgoing || [] : []) {
                const wire = this.toWire(child, known);
                members.set(wireKey(wire), { atom: child, wire });
                visit(child);
            }
        };
        visit(atom);
        const held = await mapLimit([...members.values()], 8, async member => ({ member, held: await this.has(member.wire) }));
        return held.filter(entry => !entry.held).map(entry => entry.member);
    }

    async add(atom: Atom): Promise<string> {
        const known = await this.types();
        let wire = this.toWire(atom, known);
        // Members this add brings into existence are this extension's too, with their own values.
        const created = await this.newMembers(atom, known);
        try {
            await this.client.makeAtom(wire);
        } catch (error) {
            // Some link types check their outgoing set; an atom the server will not build as
            // itself is stored labelled with its type instead.
            const fallback = this.labelled(atom, known);
            if (!(error instanceof CogServerError) || error.name !== 'CogServerError' || wireKey(fallback) === wireKey(wire)) {
                throw error;
            }
            await this.client.makeAtom(fallback);
            wire = fallback;
            this.forms.set(contentId(atom), wire);
        }
        const id = atom.id || contentId(atom);
        await this.writeValues(wire, { ...atom, id });
        for (const member of created) {
            await this.writeValues(member.wire, { ...member.atom, id: member.atom.id || contentId(member.atom) });
            if (member.atom.id) {
                this.aliases.set(member.atom.id, member.wire);
            }
        }
        if (atom.id) {
            this.aliases.set(atom.id, wire);
        }
        return id;
    }

    async get(id: string): Promise<Atom | undefined> {
        const wire = await this.resolve(id);
        if (!wire || !(await this.client.haveAtom(wire))) {
            return undefined;
        }
        return (await this.hydrate(wire)).atom;
    }

    async remove(id: string): Promise<boolean> {
        const wire = await this.resolve(id);
        if (!wire) {
            return false;
        }
        const removed = await this.client.extract(wire, false);
        if (removed) {
            await this.sweepLabelled(wire);
            for (const [alias, held] of this.aliases) {
                if (wireKey(held) === wireKey(wire)) {
                    this.aliases.delete(alias);
                }
            }
        }
        return removed;
    }

    /** After a labelled atom is gone, its body is removed too unless something else still holds it. */
    private async sweepLabelled(wire: WireAtom): Promise<void> {
        if (CogServerAtomStore.labelOf(wire) !== undefined) {
            await this.client.extract((wire as { outgoing: WireAtom[] }).outgoing[1], false);
        }
    }

    async update(id: string, updates: Partial<Atom>): Promise<boolean> {
        const wire = await this.resolve(id);
        if (!wire || !(await this.client.haveAtom(wire))) {
            return false;
        }
        const existing = (await this.hydrate(wire)).atom;
        const merged: Atom = { ...existing, ...updates, id };
        if (contentId(merged) === contentId(existing)) {
            await this.writeValues(wire, merged);
            return true;
        }
        // Different type, name or outgoing set: in an AtomSpace that is a different atom.
        if (!(await this.client.extract(wire, false))) {
            throw new CogServerError(`Cannot change the content of atom ${id}: other atoms on the server link to it`);
        }
        await this.sweepLabelled(wire);
        this.aliases.delete(id);
        await this.add(merged);
        return true;
    }

    async find(pattern: Pick<AtomPattern, 'type' | 'name'>): Promise<Atom[]> {
        const wires = (await this.listWires()).filter(wire => {
            const atom = this.fromWire(wire);
            return (!pattern.type || atom.type === pattern.type) && (!pattern.name || atom.name === pattern.name);
        });
        return (await mapLimit(wires, 8, wire => this.hydrate(wire))).map(found => found.atom);
    }

    /** The number of atoms in the AtomSpace, as the server counts them. */
    async size(): Promise<number> {
        const counts = await this.client.reportCounts();
        return Object.values(counts).reduce((sum, count) => sum + count, 0);
    }

    async clear(): Promise<void> {
        const hydrated = await mapLimit(await this.listWires(), 8, async wire => ({ wire, ...(await this.hydrate(wire)) }));
        let owned = hydrated.filter(entry => entry.owned).map(entry => entry.wire);
        // Links before what they hold; repeat while a pass still removes something.
        while (owned.length > 0) {
            const left: WireAtom[] = [];
            for (const wire of owned) {
                if (await this.client.extract(wire, false)) {
                    await this.sweepLabelled(wire);
                } else if (await this.client.haveAtom(wire)) {
                    left.push(wire);
                }
            }
            if (left.length === owned.length) {
                break;  // what is left is held by atoms this extension does not own
            }
            owned = left;
        }
        this.aliases.clear();
        this.forms.clear();
        this.aliasesScanned = false;
    }

    async load(atoms: Atom[]): Promise<void> {
        await this.clear();
        for (const atom of atoms) {
            await this.add(atom);
        }
    }

    async describe(): Promise<Record<string, unknown>> {
        const [version, atoms] = await Promise.all([this.client.version(), this.size()]);
        return { kind: this.kind, url: this.client.baseUrl, transport: this.client.transport, version, atoms };
    }

    dispose(): void {
        this.client.close();
    }
}
