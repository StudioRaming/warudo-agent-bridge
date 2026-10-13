import fs from 'node:fs';
import path from 'node:path';

// Removes a test's temp folder. Not fs.rmSync: on Windows, Node 24.11's rmSync ends the process with no message
// when the path holds CJK letters, which a TEMP under a Korean or Japanese user name does, so one cleanup took the
// whole test file down. lstat keeps it from following a link out of the folder.
export function removeTemp(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) removeTemp(path.join(target, name));
    fs.rmdirSync(target);
    return;
  }
  try {
    fs.unlinkSync(target);
  } catch (error) {
    if (stat.isSymbolicLink() && (error.code === 'EPERM' || error.code === 'EISDIR')) fs.rmdirSync(target); // a directory link
    else if (error.code === 'EPERM') { fs.chmodSync(target, 0o666); fs.unlinkSync(target); } // a read-only file
    else throw error;
  }
}
