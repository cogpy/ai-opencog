/**
 * A stand-in for the JSON shell of an OpenCog CogServer, for tests that have no real server.
 *
 * It is NOT OpenCog. It answers the commands of atomspace-storage's
 * `opencog/persist/json/JSCommands.cc` in the reply format that file and `EncodeJson.cc`
 * produce (the `{"content": [{"type":"text", "text": ...}]}` envelope, `std::quoted` text
 * with newlines replaced by spaces, floats printed to six decimals), over the HTTP `POST /json`
 * path of cogserver's `WebServer.cc`, and it keeps a content-addressed store in which adding a
 * link adds its outgoing set and a non-recursive extract is refused while the atom is held.
 * The same shell is served on a websocket at `/json`, one reply per command, as a real server was
 * seen to do; a long reply is sent in several frames to exercise reassembly.
 * The formats were transcribed from the source at atomspace-storage 260d879 / cogserver 8a24a3e.
 */
import * as http from 'http';
import { AddressInfo } from 'net';
import WebSocket = require('ws');

type Wire = { type: string; name?: string; outgoing?: Wire[] };

const NODE_TYPES = ['ConceptNode', 'PredicateNode', 'ItemNode', 'VariableNode', 'NumberNode'];
const LINK_TYPES = ['ListLink', 'EdgeLink', 'EvaluationLink', 'InheritanceLink', 'ImplicationLink', 'SimilarityLink', 'MemberLink'];

/** `std::quoted`: only the quote and the backslash are escaped. */
function quoted(text: string): string {
    return '"' + text.replace(/[\\"]/g, c => '\\' + c) + '"';
}

function ret(text: string): string {
    return `{"content": [{"type":"text", "text": "${text}"}]}\n`;
}

function retstr(text: string): string {
    return `{"content": [{"type":"text", "text": ${quoted(text.replace(/\n/g, ' '))}}]}\n`;
}

function reterr(cmd: string): string {
    // As the server does it: the command is quoted back unescaped, so this is not valid JSON.
    return `{"content": [{"type":"text", "text": "Error: Invalid Request - ${cmd}"}], "isError": true}\n`;
}

export class CogServerStandIn {
    readonly atoms = new Map<string, Wire>();
    readonly values = new Map<string, Map<string, { key: Wire; value: any }>>();
    /** Link types that refuse to be built, to exercise the client's labelled fallback. */
    readonly refusedLinkTypes = new Set<string>();
    readonly commands: string[] = [];
    private server?: http.Server;
    private sockets?: WebSocket.Server;
    /** Websocket connections accepted so far. */
    connections = 0;
    /** When set, websocket commands are received and never answered. */
    silent = false;

    get wsUrl(): string {
        return this.url.replace(/^http/, 'ws');
    }

    get openSockets(): number {
        return this.sockets ? this.sockets.clients.size : 0;
    }

    /** Drops every websocket, as a server restart would. */
    dropSockets(): void {
        this.sockets?.clients.forEach(client => client.terminate());
    }

    get url(): string {
        return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
    }

    async start(): Promise<void> {
        this.server = http.createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on('data', chunk => chunks.push(chunk));
            request.on('end', () => {
                if (request.method !== 'POST' || request.url !== '/json') {
                    response.writeHead(404, { 'Content-Type': 'text/html' });
                    response.end('<html>not found</html>');
                    return;
                }
                const body = this.interpret(Buffer.concat(chunks).toString('utf8'));
                response.writeHead(200, { 'Server': 'CogServer', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
                response.end(body);
            });
        });
        this.sockets = new WebSocket.Server({ server: this.server, path: '/json' });
        this.sockets.on('connection', socket => {
            this.connections++;
            socket.on('message', data => {
                if (this.silent) {
                    return;
                }
                const reply = this.interpret(data.toString());
                // In pieces, as a long reply from the real server may be.
                for (let at = 0; at < reply.length; at += 1000) {
                    socket.send(reply.slice(at, at + 1000));
                }
            });
        });
        await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
    }

    async stop(): Promise<void> {
        this.dropSockets();
        this.sockets?.close();
        await new Promise<void>(resolve => this.server ? this.server.close(() => resolve()) : resolve());
    }

    private key(atom: Wire): string {
        return atom.outgoing ? `(${atom.type} ${atom.outgoing.map(o => this.key(o)).join(' ')})` : `(${atom.type} ${quoted(atom.name ?? '')})`;
    }

    private valid(atom: Wire): boolean {
        if (!atom || typeof atom.type !== 'string') {
            return false;
        }
        if (Array.isArray(atom.outgoing)) {
            return LINK_TYPES.includes(atom.type) && !this.refusedLinkTypes.has(atom.type) && atom.outgoing.every(o => this.valid(o));
        }
        return NODE_TYPES.includes(atom.type) && typeof atom.name === 'string';
    }

    private strip(atom: Wire): Wire {
        return atom.outgoing ? { type: atom.type, outgoing: atom.outgoing.map(o => this.strip(o)) } : { type: atom.type, name: atom.name };
    }

    private add(atom: Wire): void {
        (atom.outgoing || []).forEach(o => this.add(o));
        this.atoms.set(this.key(atom), this.strip(atom));
    }

    private held(atom: Wire): boolean {
        const k = this.key(atom);
        for (const other of this.atoms.values()) {
            if ((other.outgoing || []).some(o => this.key(o) === k)) {
                return true;
            }
        }
        return false;
    }

    private encodeAtom(atom: Wire, indent = ''): string {
        if (!atom.outgoing) {
            return `${indent}{\n${indent}  "type": "${atom.type}",\n${indent}  "name": ${quoted(atom.name ?? '')}\n${indent}}`;
        }
        return `${indent}{\n${indent}  "type": "${atom.type}",\n${indent}  "outgoing": [\n`
            + atom.outgoing.map(o => this.encodeAtom(o, indent + '    ')).join(',\n') + ']}';
    }

    private encodeValue(value: any, indent = ''): string {
        let inner: string;
        if (value.type === 'FloatValue') {
            inner = value.value.map((d: number) => Number(d).toFixed(6)).join(', ');
        } else {
            inner = value.value.map((s: string) => quoted(String(s))).join(', ');
        }
        return `${indent}{\n${indent}  "type": "${value.type}",\n${indent}  "value": [${inner}]}`;
    }

    interpret(cmd: string): string {
        this.commands.push(cmd.trim());
        const match = /^\s*AtomSpace\.(\w+)\(([\s\S]*)\)\s*$/.exec(cmd);
        if (!match) {
            return reterr(cmd);
        }
        let args: any[];
        try {
            args = JSON.parse(`[${match[2]}]`);
        } catch {
            return reterr(cmd);
        }
        const [first, second] = args;
        switch (match[1]) {
            case 'version':
                return ret('5.0.4');
            case 'getSubTypes':
                return retstr('[' + (first === 'Node' ? NODE_TYPES : first === 'Link' ? LINK_TYPES : [...NODE_TYPES, ...LINK_TYPES])
                    .map(t => `"${t}"`).join(', ') + ']\n');
            case 'getAtoms': {
                const list = [...this.atoms.values()].filter(a => second ? true : a.type === first);
                return retstr('[\n' + list.map(a => this.encodeAtom(a, '  ')).join(',\n') + ']');
            }
            case 'haveAtom':
                if (!this.valid(first)) { return reterr(cmd); }
                return ret(this.atoms.has(this.key(first)) ? 'true' : 'false');
            case 'makeAtom':
                if (!this.valid(first)) { return reterr(cmd); }
                this.add(first);
                return ret('true');
            case 'getIncoming': {
                if (!this.valid(first)) { return reterr(cmd); }
                const k = this.key(first);
                const list = [...this.atoms.values()].filter(a => (a.outgoing || []).some(o => this.key(o) === k));
                return retstr('[' + list.map(a => this.encodeAtom(a)).join(',\n') + ']');
            }
            case 'getValues': {
                if (!this.valid(first)) { return reterr(cmd); }
                if (!this.atoms.has(this.key(first))) { return ret('[]'); }
                const pairs = [...(this.values.get(this.key(first)) || new Map()).values()];
                return retstr('[\n' + pairs.map(p =>
                    `  {\n    "key": ${this.encodeAtom(p.key, '    ')},\n    "value": ${this.encodeValue(p.value, '    ')}}`).join(',\n') + ']\n');
            }
            case 'setValue': {
                const fields = Object.keys(first || {});
                // The server finds "key" after the atom and "value" after the key, by position.
                if (!this.valid(first) || !this.valid(first.key) || !first.value
                    || fields.indexOf('key') < fields.indexOf('type') || fields.indexOf('value') < fields.indexOf('key')) {
                    return reterr(cmd);
                }
                this.add(first);
                this.add(first.key);
                const k = this.key(first);
                if (!this.values.has(k)) { this.values.set(k, new Map()); }
                this.values.get(k)!.set(this.key(first.key), { key: this.strip(first.key), value: first.value });
                return ret('true');
            }
            case 'extract': {
                if (!this.valid(first) || !this.atoms.has(this.key(first))) { return ret('false'); }
                if (this.held(first) && !second) { return ret('false'); }
                this.atoms.delete(this.key(first));
                this.values.delete(this.key(first));
                return ret('true');
            }
            case 'reportCounts': {
                const counts: Record<string, number> = {};
                for (const a of this.atoms.values()) { counts[a.type] = (counts[a.type] || 0) + 1; }
                return retstr('{\n' + Object.entries(counts).map(([t, n]) => `  "${t}": ${n}`).join(',\n') + '\n}');
            }
            default:
                return reterr(cmd);
        }
    }
}
