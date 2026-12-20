import {restoreSnapshot} from './backup.js';
const [snapshot,target,confirmation]=process.argv.slice(2);
if(!snapshot||!target||confirmation!=='ALL_MAILMESH_PROCESSES_STOPPED')throw Error('Usage: restore <snapshot directory> <new directory> ALL_MAILMESH_PROCESSES_STOPPED');
console.log(JSON.stringify(restoreSnapshot(snapshot,target)));
