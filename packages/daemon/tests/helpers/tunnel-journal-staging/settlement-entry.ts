import { journalStagingChild } from './journal-staging-cases';

const [, , home, mode, ...extra] = process.argv;
if (!home || !mode?.startsWith('staging-') || extra.length) process.exit(2);
await journalStagingChild(home, mode);
