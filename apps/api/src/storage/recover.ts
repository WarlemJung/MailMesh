import { existsSync } from 'node:fs';
import { openLedger } from './ledger.js';
import { recoverQueue } from './queue.js';

// Deliberately offline: a lease timeout cannot prove an upstream send stopped.
const [path, confirmation] = process.argv.slice(2);
if (!path || confirmation !== 'ALL_MAILMESH_PROCESSES_STOPPED' || !existsSync(path)) {
  throw new Error('Stop every MailMesh process, back up the database, then pass its existing path and ALL_MAILMESH_PROCESSES_STOPPED');
}
const ledger=openLedger(path);
try {
  console.log(JSON.stringify({markedUncertain:ledger.recoverInterrupted(),queueMarkedUncertain:recoverQueue(path)}));
} finally {ledger.close();}
