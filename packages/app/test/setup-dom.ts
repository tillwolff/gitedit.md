/**
 * happy-dom 20 builds the window's `HTMLDocument` on its base `Document` class, not on the window's own `Document`
 * subclass, so `document instanceof Document` is false there (browsers have no such split). react-aria's
 * `isFocusWithin` checks exactly that: failing it, `useDialog` takes the focus from a dialog's `autoFocus` control
 * (Cancel in a confirmation, NFR-11) and gives it to the dialog itself. Widening the check to the base class makes the
 * test DOM answer as a browser does; every instance of the window's subclass is an instance of the base class too.
 * Test files that run in Node (`@vitest-environment node`) have no document and are left alone.
 */
if (typeof document !== 'undefined' && !(document instanceof Document)) {
  const Base = Object.getPrototypeOf(Document) as typeof Document;
  Object.defineProperty(Document, Symbol.hasInstance, { value: (value: unknown) => value instanceof Base });
}
