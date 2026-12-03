// Loads the built backend module into a real inversify container and resolves
// every service it binds. This catches what the type checker cannot: a service
// bound under one identifier and injected under another, or a common module
// that pulls browser-only code into the Node backend.
//
// Run after `npm run build`:  node tests/backend-container.test.js

require('reflect-metadata');
const assert = require('assert');
const path = require('path');
const { Container } = require('inversify');
const { ILogger } = require('@theia/core/lib/common/logger');

const lib = path.join(__dirname, '..', 'lib');
const backendModule = require(path.join(lib, 'node', 'ai-opencog-backend-module')).default;
const common = require(path.join(lib, 'common'));

const logger = { info() {}, warn() {}, error() {}, debug() {}, log() {}, trace() {}, child() { return logger; } };

async function main() {
    const container = new Container();
    container.bind(ILogger).toConstantValue(logger);
    container.load(backendModule);

    const symbols = Object.keys(common).filter(name => name.endsWith('ServiceSymbol') && container.isBound(common[name]));
    assert.ok(symbols.length >= 10, `expected the backend to bind its services, found ${symbols.length}`);

    const failures = [];
    for (const name of symbols) {
        try {
            assert.ok(container.get(common[name]), `${name} resolved to nothing`);
            console.log(`ok   ${name}`);
        } catch (error) {
            failures.push(name);
            console.log(`FAIL ${name}: ${String(error.message).split('\n')[0]}`);
        }
    }

    // The identifier classes inject and the symbol modules bind are one key.
    const opencog = container.get(common.OpenCogService);
    assert.strictEqual(opencog, container.get(common.OpenCogServiceSymbol), 'OpenCogService and OpenCogServiceSymbol differ');
    assert.strictEqual(
        container.get(common.KnowledgeManagementService),
        container.get(common.KnowledgeManagementServiceSymbol),
        'KnowledgeManagementService and KnowledgeManagementServiceSymbol differ'
    );

    // And the AtomSpace behind it answers.
    const name = `container-test-${Date.now()}`;
    await opencog.addAtom({ type: 'ConceptNode', name });
    const found = await opencog.queryAtoms({ type: 'ConceptNode', name });
    assert.strictEqual(found.length, 1, 'the atom just added was not found');
    console.log('ok   AtomSpace add/query round trip');

    assert.deepStrictEqual(failures, [], `unresolvable services: ${failures.join(', ')}`);
    console.log(`\n${symbols.length} services resolved`);
}

main().then(() => process.exit(0), error => {
    console.error(`\nFAILED: ${error.message}`);
    process.exit(1);
});
