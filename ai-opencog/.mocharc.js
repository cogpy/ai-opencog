// The spec files run under ts-node, type-stripped only: the build is the type check.
process.env.TS_NODE_TRANSPILE_ONLY = process.env.TS_NODE_TRANSPILE_ONLY || '1';
process.env.TS_NODE_PROJECT = process.env.TS_NODE_PROJECT || 'tsconfig.json';

module.exports = {
    require: ['ts-node/register', 'reflect-metadata', './tests/setup/dom.js', './tests/setup/jasmine-compat.js'],
    spec: ['src/**/*.spec.ts'],
    timeout: 20000,
    exit: true
};
