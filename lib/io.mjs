import { randomBytes } from "node:crypto";
import { open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

export async function listDir(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

export async function readOptional(path) {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "EISDIR") return null;
    throw err;
  }
}

export async function cleanUpFailedWrite(handle, tmp, closed) {
  const failures = [];
  if (!closed) {
    try {
      await handle.close();
    } catch (err) {
      failures.push(err);
    }
  }
  try {
    await unlink(tmp);
  } catch (err) {
    failures.push(err);
  }
  if (failures.length > 0) {
    console.error(`writeJsonAtomic: clean-up failed for ${tmp}: ${failures.map((failure) => failure.message).join("; ")}`);
  }
}

export async function writeJsonAtomic(dir, name, value) {
  const tmp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(tmp, "wx", 0o600);
  let closed = false;
  try {
    await handle.chmod(0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    closed = true;
    await rename(tmp, join(dir, name));
  } catch (err) {
    await cleanUpFailedWrite(handle, tmp, closed);
    throw err;
  }
}
