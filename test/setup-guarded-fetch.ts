import { setGuardedFetchForTests } from '../src/lib/guarded-fetch';

// Adapter tests stub the global fetch with fake host names that do not resolve. Send the
// guarded fetch through it. The guard itself is tested in test/unit/guarded-fetch.unit.test.ts,
// which switches this off.
setGuardedFetchForTests({ transport: (input, init) => globalThis.fetch(input, init) });
