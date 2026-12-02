import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ZipArchive } from "../src/zip.ts";
import { parseClass, type ClassFile } from "../src/classfile.ts";
import { CAPS_STAGE1, type ScanEnv } from "../src/scan.ts";

export function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(fileURLToPath(new URL(`./fixtures/jars/${name}.jar`, import.meta.url))));
}

export async function classFrom(jar: string, entry: string): Promise<ClassFile> {
  return parseClass(await ZipArchive.open(fixture(jar)).read(entry));
}

export const ENV: ScanEnv = {
  minecraftVersion: "26.2",
  caps: CAPS_STAGE1,
  providedMods: new Map([
    ["fabricloader", "0.19.3"],
    ["java", "25"],
    ["fabric-api", "0.140.0"],
  ]),
};
