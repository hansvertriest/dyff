import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { showFile } from './git.js';
import { buildModel } from './model.js';
import type { Index } from './schema.js';

/** Paths of the files that hold code of a mechanic or entity: tagged directly or through their class or file. */
export function modelFiles(index: Index): string[] {
  const model = index.model ?? buildModel(index);
  return [...new Set([...model.mechanisms, ...model.entities].flatMap((e) => e.files ?? []))].sort();
}

/**
 * The text of the files that hold code of a mechanic or entity, by path, for a standalone page.
 * A merged index reads the working tree at its root, which its diff was taken from (the PR side);
 * a base index reads its commit, or the working tree without one. Files it can't read are left out,
 * and so is everything for JSON that isn't an index with a root (`serve` takes any JSON).
 */
export function modelSources(index: Index): Record<string, string> {
  const sources: Record<string, string> = {};
  if (typeof index.root !== 'string' || (!index.model && !Array.isArray(index.nodes))) return sources;
  const fromDisk = (path: string) => {
    const file = join(index.root, path);
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  };
  const fromGit = (path: string) => (index.commit && existsSync(index.root) ? showFile(index.root, index.commit, path) : undefined);
  for (const path of modelFiles(index)) {
    const text = index.kind === 'base' ? (fromGit(path) ?? fromDisk(path)) : (fromDisk(path) ?? fromGit(path));
    if (text !== undefined) sources[path] = text;
  }
  return sources;
}
