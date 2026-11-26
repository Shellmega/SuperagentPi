// Same child and IPC protocol, with per-delivery turn matching for the ordinary workbench.
const entry = new URL('./child-entry-f1c.ts', import.meta.url);
entry.searchParams.set('workbenchTurns', '1');
await import(entry.href);
