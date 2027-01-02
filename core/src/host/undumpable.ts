import { dlopen, FFIType } from "bun:ffi";

const PR_SET_DUMPABLE = 4;

/**
 * Stops other processes of the same user from reading this one's memory and /proc/<pid>/environ, where a sandbox
 * server's own tokens stay even after it deletes them. The sandbox runs the agent as the same user as that server.
 * Linux only. Returns false when it could not be set.
 */
export function makeUndumpable(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const libc = dlopen("libc.so.6", { prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 } });
    return libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) === 0;
  } catch {
    return false;
  }
}
