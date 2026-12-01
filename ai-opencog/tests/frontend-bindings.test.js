// Static audit of the frontend module's dependency injection. The frontend
// cannot be loaded under Node (Theia's browser code needs a DOM), so this reads
// the sources instead and checks two things that have both gone wrong here:
//
//  1. every identifier a bound class injects is either Theia's or bound in the
//     module (a class bound under a symbol and injected by another key never
//     resolves);
//  2. Theia's own identifiers are imported from Theia, never rebuilt with
//     Symbol.for() - Theia's are unique symbols, so a look-alike key is a
//     binding the framework never reads.
//
// Run:  node tests/frontend-bindings.test.js

const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', 'src');
const moduleFile = path.join(src, 'browser', 'ai-opencog-frontend-module.ts');
const moduleText = fs.readFileSync(moduleFile, 'utf8');

function walk(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) { return walk(file); }
        return /\.tsx?$/.test(entry.name) && !/\.spec\.ts$/.test(entry.name) ? [file] : [];
    });
}

const bound = new Set([...moduleText.matchAll(/bind\((\w+)\)/g)].map(m => m[1]));
const implementations = new Set([...moduleText.matchAll(/\.to(?:Service)?\((\w+)\)/g)].map(m => m[1]));
// Identifiers that are one key under two names (see common/service-symbols.ts).
const aliases = { OpenCogService: 'OpenCogServiceSymbol', KnowledgeManagementService: 'KnowledgeManagementServiceSymbol' };

const problems = [];

for (const file of [...walk(path.join(src, 'browser')), ...walk(path.join(src, 'common'))]) {
    const text = fs.readFileSync(file, 'utf8');
    const fromTheia = new Set();
    for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'@theia[^']*'/g)) {
        m[1].split(',').forEach(name => fromTheia.add(name.trim().split(/\s+as\s+/).pop()));
    }
    const classes = [...text.matchAll(/export class (\w+)/g)].map(m => m[1]);
    if (!classes.some(name => bound.has(name) || implementations.has(name))) { continue; }
    for (const m of text.matchAll(/@inject\((\w+)\)/g)) {
        const id = m[1];
        if (fromTheia.has(id) || bound.has(id) || bound.has(aliases[id])) { continue; }
        problems.push(`${path.relative(src, file)}: injects ${id}, which the frontend module does not bind`);
    }
}

for (const name of ['Agent', 'ChatAgent', 'WidgetFactory', 'CommandContribution', 'MenuContribution', 'FrontendApplicationContribution']) {
    for (const file of walk(src)) {
        if (new RegExp(`Symbol\\.for\\('${name}'\\)`).test(fs.readFileSync(file, 'utf8'))) {
            problems.push(`${path.relative(src, file)}: Symbol.for('${name}') is not Theia's ${name}`);
        }
    }
}

if (/bind\(\w+Symbol\)\.toSelf\(\)/.test(moduleText)) {
    problems.push('ai-opencog-frontend-module.ts: toSelf() on a symbol throws when the module loads');
}

if (problems.length) {
    console.error(problems.map(p => `FAIL ${p}`).join('\n'));
    process.exit(1);
}
console.log(`ok   ${bound.size} bindings audited, no unbound injection and no look-alike Theia identifier`);
