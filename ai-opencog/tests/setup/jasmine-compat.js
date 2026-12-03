// One spec file was written for Jasmine (`jasmine.createSpyObj`, `expect(x).toBe(y)`).
// The suite runs on Mocha and Chai; this teaches Chai those matchers and provides the
// spy factory on top of Sinon, so the file runs as written.
const chai = require('chai');
const sinon = require('sinon');

chai.use((_chai, utils) => {
    const A = _chai.Assertion;
    const method = (name, fn) => A.addMethod(name, fn);
    const negated = self => utils.flag(self, 'negate');
    method('toBe', function (expected) { this.assert(Object.is(this._obj, expected), 'expected #{this} to be #{exp}', 'expected #{this} not to be #{exp}', expected); });
    method('toEqual', function (expected) { negated(this) ? new A(this._obj).not.to.deep.equal(expected) : new A(this._obj).to.deep.equal(expected); });
    method('toBeDefined', function () { this.assert(this._obj !== undefined, 'expected #{this} to be defined', 'expected #{this} to be undefined'); });
    method('toBeUndefined', function () { this.assert(this._obj === undefined, 'expected #{this} to be undefined', 'expected #{this} to be defined'); });
    method('toBeTruthy', function () { this.assert(!!this._obj, 'expected #{this} to be truthy', 'expected #{this} to be falsy'); });
    method('toBeFalsy', function () { this.assert(!this._obj, 'expected #{this} to be falsy', 'expected #{this} to be truthy'); });
    method('toBeGreaterThan', function (n) { this.assert(this._obj > n, 'expected #{this} to be greater than #{exp}', 'expected #{this} not to be greater than #{exp}', n); });
    method('toBeLessThan', function (n) { this.assert(this._obj < n, 'expected #{this} to be less than #{exp}', 'expected #{this} not to be less than #{exp}', n); });
    method('toContain', function (item) { negated(this) ? new A(this._obj).not.to.include(item) : new A(this._obj).to.include(item); });
    method('toHaveBeenCalled', function () { this.assert(this._obj.called, 'expected spy to have been called', 'expected spy not to have been called'); });
    method('toHaveBeenCalledWith', function (...args) { this.assert(this._obj.calledWith(...args), 'expected spy to have been called with #{exp}', 'expected spy not to have been called with #{exp}', args); });
});

const spy = () => {
    const stub = sinon.stub();
    stub.and = {
        returnValue: value => { stub.returns(value); return stub; },
        callFake: fn => { stub.callsFake(fn); return stub; },
        throwError: error => { stub.throws(error instanceof Error ? error : new Error(error)); return stub; }
    };
    return stub;
};

global.jasmine = {
    createSpy: spy,
    createSpyObj: (_name, methods) => Object.fromEntries(methods.map(name => [name, spy()])),
    any: () => sinon.match.any
};
global.expect = chai.expect;

// One spec asserts on Sinon stubs in the sinon-chai style (`expect(stub).to.have.been.calledOnce`).
chai.use((_chai, utils) => {
    const A = _chai.Assertion;
    const property = (name, test, what) => A.addProperty(name, function () {
        this.assert(test(this._obj), `expected stub to have been ${what}`, `expected stub not to have been ${what}`);
    });
    property('called', stub => stub.called, 'called');
    property('calledOnce', stub => stub.calledOnce, 'called exactly once');
    property('calledTwice', stub => stub.calledTwice, 'called exactly twice');
    A.addMethod('calledWith', function (...args) {
        this.assert(this._obj.calledWith(...args), 'expected stub to have been called with #{exp}', 'expected stub not to have been called with #{exp}', args);
    });
    A.addMethod('calledOnceWith', function (...args) {
        this.assert(this._obj.calledOnce && this._obj.calledWith(...args), 'expected stub to have been called once with #{exp}', 'expected stub not to have been called once with #{exp}', args);
    });
});
