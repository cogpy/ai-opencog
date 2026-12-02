// Mocha setup: a DOM for the specs that load Theia's browser code under Node.
// Theia ships the helper it uses for its own browser tests.
const { enableJSDOM } = require('@theia/core/lib/browser/test/jsdom');
enableJSDOM();
// enableJSDOM exposes a short list of globals; browser code reaches for many more
// (DragEvent, CSS, MutationObserver, ...). Expose whatever the window has.
for (const name of Object.getOwnPropertyNames(global.window)) {
    if (!(name in global)) {
        try { global[name] = global.window[name]; } catch (_) { /* read-only on this Node */ }
    }
}
if (typeof global.DragEvent === 'undefined') {
    global.DragEvent = class DragEvent extends global.window.MouseEvent {};
    global.window.DragEvent = global.DragEvent;
}
// Monaco and a few widgets ask for these at import time.
for (const [name, value] of Object.entries({
    matchMedia: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
})) {
    if (!(name in global)) { global[name] = value; }
    if (global.window && !(name in global.window)) { global.window[name] = value; }
}
// Stylesheets are meaningless here.
require.extensions['.css'] = () => undefined;

// Theia's browser modules read the application configuration when they load.
const { FrontendApplicationConfigProvider } = require('@theia/core/lib/browser/frontend-application-config-provider');
const { ApplicationProps } = require('@theia/application-package/lib/application-props');
try {
    FrontendApplicationConfigProvider.set({ ...ApplicationProps.DEFAULT.frontend.config, applicationName: 'ai-opencog tests' });
} catch (_) { /* already set by another setup file */ }
