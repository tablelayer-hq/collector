import { readFileSync } from 'node:fs';
import { z } from 'zod';

// The brand is an input, never a literal in source. Every customer-facing
// name is read from a manifest: BRAND_MANIFEST if set, else the repo's placeholder.

const Identifier = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/);

export const BrandManifest = z.object({
  productName: z.string().min(1).max(60),
  cli: Identifier,
  envPrefix: z.string().regex(/^[A-Z][A-Z0-9_]{1,31}$/),
  dotDir: z.string().regex(/^\.[a-z0-9-]{1,31}$/),
  apiKeyPrefix: z.string().regex(/^[a-z]{2,8}$/),
  collectorTokenPrefix: z.string().regex(/^[a-z]{2,8}$/),
  npmScope: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  pypiName: z.string().min(1),
  org: z.string().min(1),
  imageRegistry: z.string().min(1),
  domain: z.string().min(1),
  mcpServerName: z.string().min(1),
  frozen: z.boolean().default(false),
  aliases: z
    .object({
      cli: z.array(z.string()).optional(),
      envPrefix: z.array(z.string()).optional(),
      apiKeyPrefix: z.array(z.string()).optional(),
      collectorTokenPrefix: z.array(z.string()).optional(),
    })
    .default({}),
  forbidden: z.array(z.string().min(3)).default([]),
  /** The palette the console's tokens (app/globals.css) are drawn from, light and dark. */
  theme: z
    .object({
      fonts: z.object({ sans: z.string(), mono: z.string() }),
      light: z.record(z.string(), z.string().regex(/^#[0-9a-f]{6}$/i)),
      dark: z.record(z.string(), z.string().regex(/^#[0-9a-f]{6}$/i)),
    })
    .optional(),
});
export type BrandManifest = z.infer<typeof BrandManifest>;

const defaultManifestUrl = new URL('../../../brand/brand.json', import.meta.url);

let cached: BrandManifest | undefined;

export function parseBrand(input: unknown): BrandManifest {
  return BrandManifest.parse(input);
}

export function loadBrand(env: NodeJS.ProcessEnv = process.env): BrandManifest {
  if (cached && env === process.env) return cached;
  const source = env['BRAND_MANIFEST'] ?? defaultManifestUrl;
  const brand = parseBrand(JSON.parse(readFileSync(source, 'utf8')));
  if (env === process.env) cached = brand;
  return brand;
}

/** `envVar("API_KEY")` → `CTXDEV_API_KEY` under the placeholder brand. */
export function envVar(name: string, brand: BrandManifest = loadBrand()): string {
  return `${brand.envPrefix}_${name}`;
}

/** Reads a branded env var, accepting aliased prefixes after a rename. */
export function readEnv(name: string, env: NodeJS.ProcessEnv = process.env, brand: BrandManifest = loadBrand()): string | undefined {
  for (const prefix of [brand.envPrefix, ...(brand.aliases.envPrefix ?? [])]) {
    const value = env[`${prefix}_${name}`];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

export function apiKeyPrefixes(brand: BrandManifest = loadBrand()): string[] {
  return [brand.apiKeyPrefix, ...(brand.aliases.apiKeyPrefix ?? [])];
}

export function collectorTokenPrefixes(brand: BrandManifest = loadBrand()): string[] {
  return [brand.collectorTokenPrefix, ...(brand.aliases.collectorTokenPrefix ?? [])];
}

export function collectorBinary(brand: BrandManifest = loadBrand()): string {
  return `${brand.cli}-collector`;
}

export function configFileName(brand: BrandManifest = loadBrand()): string {
  return `${brand.cli}.yaml`;
}
