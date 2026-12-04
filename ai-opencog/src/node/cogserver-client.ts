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

import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';

/**
 * Client for the JSON shell of an OpenCog CogServer.
 *
 * The protocol is the one implemented by the server itself, read from its source:
 *
 *  - `opencog/cogserver/server/WebServer.cc`: an HTTP `POST /json` whose body is one
 *    command is evaluated synchronously and answered with `Content-Type: application/json`.
 *    The web port defaults to 18080 (`CogServerMain.cc`, `WEB_PORT`).
 *  - `opencog/persist/json/JSCommands.cc` (atomspace-storage): commands have the form
 *    `AtomSpace.<command>(<args>)`, and every reply is the envelope
 *    `{"content": [{"type":"text", "text": "<result>"}]}`, with `"isError": true` on failure.
 *    `<result>` is `true`, `false`, a version string, or JSON with its newlines replaced by spaces.
 */

/** An atom as the server's JSON shell reads and writes it. */
export type WireAtom =
    | { type: string; name: string }
    | { type: string; outgoing: WireAtom[] };

/** A value as the server's JSON shell reads and writes it. */
export interface WireValue {
    type: string;
    value: unknown[];
}

export function isWireNode(atom: WireAtom): atom is { type: string; name: string } {
    return typeof (atom as { name?: unknown }).name === 'string';
}

/** The server refused or could not evaluate a command, or the endpoint is not a CogServer. */
export class CogServerError extends Error {
    constructor(message: string, readonly command?: string) {
        super(message);
        this.name = 'CogServerError';
    }
}

/** The server could not be reached at all. */
export class CogServerUnreachableError extends CogServerError {
    constructor(message: string, command?: string) {
        super(message, command);
        this.name = 'CogServerUnreachableError';
    }
}

export interface CogServerClientOptions {
    /** Milliseconds before a request is abandoned. */
    timeoutMs?: number;
    /** Requests in flight at once; each is its own connection, and its own thread on the server. */
    maxConcurrent?: number;
}

/**
 * Node names travel inside a parser on the server that is line oriented and replaces newlines
 * in its replies with spaces, so a control character in a name would not survive a round trip.
 * Control characters and `%` are percent-encoded on the way out and decoded on the way back;
 * every other name is sent as it is.
 */
export function encodeNodeName(name: string): string {
    // eslint-disable-next-line no-control-regex
    return name.replace(/[\u0000-\u001f\u007f%]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

export function decodeNodeName(name: string): string {
    return name.replace(/%(25|7F|[01][0-9A-F])/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * The server writes strings with `std::quoted`, which escapes only the quote and the backslash.
 * A control character in a string (the ANSI colour codes in the server's own prompt values, for
 * one) therefore arrives raw, which JSON forbids. Newlines in a reply are replaced by spaces
 * before it is sent, so any control character left is inside a string and can be escaped in place.
 */
function escapeControls(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/[\u0000-\u001f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function encodeWire(atom: WireAtom): WireAtom {
    return isWireNode(atom)
        ? { type: atom.type, name: encodeNodeName(atom.name) }
        : { type: atom.type, outgoing: atom.outgoing.map(encodeWire) };
}

function decodeWire(atom: WireAtom): WireAtom {
    return isWireNode(atom)
        ? { type: atom.type, name: decodeNodeName(atom.name) }
        : { type: atom.type, outgoing: (atom.outgoing || []).map(decodeWire) };
}

export class CogServerClient {

    readonly baseUrl: string;
    private readonly endpoint: URL;
    private readonly timeoutMs: number;
    private readonly maxConcurrent: number;
    private inFlight = 0;
    private readonly waiting: Array<() => void> = [];

    constructor(baseUrl: string, options: CogServerClientOptions = {}) {
        let parsed: URL;
        try {
            parsed = new URL(baseUrl);
        } catch {
            throw new CogServerError(`Not a URL: "${baseUrl}". Expected something like http://localhost:18080`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new CogServerError(`Unsupported protocol "${parsed.protocol}" in "${baseUrl}": the CogServer JSON shell is reached over http`);
        }
        this.baseUrl = parsed.origin;
        this.endpoint = new URL('/json', parsed.origin);
        this.timeoutMs = options.timeoutMs ?? 15000;
        this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 8);
    }

    // --- commands of JSCommands.cc --------------------------------------------------------

    version(): Promise<string> {
        return this.command('version');
    }

    /** Names of the subtypes of `type`; with `recursive`, of all its descendants. */
    getSubTypes(type: string, recursive = true): Promise<string[]> {
        return this.json<string[]>('getSubTypes', type, recursive);
    }

    /** Every atom of `type`; with `subclass`, of its subtypes too. */
    async getAtoms(type: string, subclass = false): Promise<WireAtom[]> {
        return (await this.json<WireAtom[]>('getAtoms', type, subclass)).map(decodeWire);
    }

    async haveAtom(atom: WireAtom): Promise<boolean> {
        return (await this.command('haveAtom', encodeWire(atom))) === 'true';
    }

    /** Adds the atom, and every atom in its outgoing set, to the AtomSpace. */
    async makeAtom(atom: WireAtom): Promise<void> {
        const reply = await this.command('makeAtom', encodeWire(atom));
        if (reply !== 'true') {
            throw new CogServerError(`makeAtom answered "${reply}"`, 'makeAtom');
        }
    }

    async getIncoming(atom: WireAtom): Promise<WireAtom[]> {
        return (await this.json<WireAtom[]>('getIncoming', encodeWire(atom))).map(decodeWire);
    }

    async getValues(atom: WireAtom): Promise<Array<{ key: WireAtom; value: WireValue | WireAtom }>> {
        const pairs = await this.json<Array<{ key: WireAtom; value: WireValue | WireAtom }>>('getValues', encodeWire(atom));
        return pairs.map(pair => ({ key: decodeWire(pair.key), value: pair.value }));
    }

    /** Sets `value` at `key` on the atom, adding the atom and the key if they are not there. */
    async setValue(atom: WireAtom, key: WireAtom, value: WireValue): Promise<void> {
        // The server finds "key" and then "value" by position, after the atom's own fields.
        const reply = await this.command('setValue', { ...encodeWire(atom), key: encodeWire(key), value });
        if (reply !== 'true') {
            throw new CogServerError(`setValue answered "${reply}"`, 'setValue');
        }
    }

    /**
     * Removes the atom. Without `recursive` the server refuses while another atom holds it in
     * its outgoing set, and the answer is false.
     */
    async extract(atom: WireAtom, recursive = false): Promise<boolean> {
        return (await this.command('extract', encodeWire(atom), recursive)) === 'true';
    }

    /** Number of atoms of each type that has any. */
    reportCounts(): Promise<Record<string, number>> {
        return this.json<Record<string, number>>('reportCounts');
    }

    async execute(atom: WireAtom): Promise<unknown> {
        return this.json<unknown>('execute', encodeWire(atom));
    }

    // --- transport ------------------------------------------------------------------------

    /** Sends one command and returns the text of the reply. */
    async command(name: string, ...args: unknown[]): Promise<string> {
        const line = `AtomSpace.${name}(${args.map(arg => JSON.stringify(arg)).join(', ')})`;
        const body = await this.limited(() => this.post(line, name));
        let envelope: { content?: Array<{ type?: string; text?: unknown }>; isError?: boolean };
        try {
            envelope = JSON.parse(escapeControls(body.trim()));
        } catch {
            // An error reply quotes the command back without escaping it, so it is not valid JSON.
            const refusal = /^\{"content": \[\{"type":"text", "text": "(Error: [\s\S]*)"\}\], "isError": true\}$/.exec(body.trim());
            if (refusal) {
                throw new CogServerError(`CogServer refused ${name}: ${refusal[1]}`, name);
            }
            throw new CogServerError(
                `${this.endpoint.href} did not answer as a CogServer JSON shell (reply starts: ${JSON.stringify(body.slice(0, 80))})`, name);
        }
        const text = envelope && Array.isArray(envelope.content) ? envelope.content[0]?.text : undefined;
        if (typeof text !== 'string') {
            throw new CogServerError(`${this.endpoint.href} answered without a text result`, name);
        }
        if (envelope.isError) {
            throw new CogServerError(`CogServer refused ${name}: ${text}`, name);
        }
        return text;
    }

    private async json<T>(name: string, ...args: unknown[]): Promise<T> {
        const text = await this.command(name, ...args);
        try {
            return JSON.parse(escapeControls(text.trim())) as T;
        } catch {
            throw new CogServerError(`CogServer answered ${name} with something that is not JSON: ${JSON.stringify(text.slice(0, 80))}`, name);
        }
    }

    private async limited<T>(run: () => Promise<T>): Promise<T> {
        if (this.inFlight >= this.maxConcurrent) {
            await new Promise<void>(resolve => this.waiting.push(resolve));
        } else {
            this.inFlight++;
        }
        try {
            return await run();
        } finally {
            const next = this.waiting.shift();
            if (next) {
                next();
            } else {
                this.inFlight--;
            }
        }
    }

    private post(line: string, name: string): Promise<string> {
        const payload = Buffer.from(line + '\n', 'utf8');
        const transport = this.endpoint.protocol === 'https:' ? https : http;
        return new Promise<string>((resolve, reject) => {
            const request = transport.request(this.endpoint, {
                method: 'POST',
                agent: false,
                headers: {
                    'Content-Type': 'text/plain; charset=utf-8',
                    'Content-Length': payload.length,
                    'Connection': 'close'
                }
            }, response => {
                const chunks: Buffer[] = [];
                response.on('data', (chunk: Buffer) => chunks.push(chunk));
                response.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    if (response.statusCode !== 200) {
                        reject(new CogServerError(`${this.endpoint.href} answered HTTP ${response.statusCode}`, name));
                    } else {
                        resolve(text);
                    }
                });
                response.on('error', error => reject(new CogServerUnreachableError(
                    `Lost the connection to the CogServer at ${this.baseUrl}: ${error.message}`, name)));
            });
            request.setTimeout(this.timeoutMs, () => {
                request.destroy(new Error(`no answer within ${this.timeoutMs} ms`));
            });
            request.on('error', error => reject(new CogServerUnreachableError(
                `Cannot reach the CogServer at ${this.baseUrl}: ${error.message}`, name)));
            request.end(payload);
        });
    }
}
