import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { resolveAgentDir } from "./config.ts";
import { writePrivateFileAtomic } from "./dream-store.ts";

export const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORTS)[number];

const TIER_NAME = /^[a-z][a-z0-9-]*$/u;
const TIER_NAME_RULE = "use lowercase letters, digits and dashes";
const ChainSchema = z.array(z.string().regex(/^[^/]+\/.+$/u, "expected provider/model")).min(1);

const NamesSchema = z.array(z.string());
const TierNameSchema = z.string().regex(TIER_NAME, TIER_NAME_RULE);
const TierSchema = z.looseObject({ description: z.string().optional(), chain: ChainSchema });
const AutoSchema = z.looseObject({
  tiers: NamesSchema.optional(),
  fallback: z.string().optional(),
});
const RuleSchema = z.looseObject({
  name: z.string().optional(),
  tiers: z.record(z.string(), ChainSchema).optional(),
});
const AccountsSchema = z.record(z.string(), NamesSchema.min(1));

const TiersDocSchema = z
  .looseObject({
    accounts: AccountsSchema.optional(),
    tiers: z.record(TierNameSchema, TierSchema),
    auto: AutoSchema.optional(),
    rules: z.array(RuleSchema).optional(),
    stateDir: z.string().optional(),
  })
  .superRefine((doc, ctx) => {
    const known = new Set(Object.keys(doc.tiers));
    if (known.size === 0 || known.has("auto")) {
      ctx.addIssue({ code: "custom", message: "needs at least one tier, none named auto" });
    }
    const named = [
      ...(doc.auto?.tiers ?? []),
      ...(doc.auto?.fallback === undefined ? [] : [doc.auto.fallback]),
      ...(doc.rules ?? []).flatMap((rule) => Object.keys(rule.tiers ?? {})),
    ];
    const missing = named.find((name) => !known.has(name));
    if (missing !== undefined) {
      ctx.addIssue({ code: "custom", message: `unknown tier ${missing}` });
    }
    if (doc.auto === undefined) return;
    const candidates = doc.auto.tiers ?? [...known];
    if (candidates.length === 0 && doc.auto.fallback === undefined) {
      ctx.addIssue({ code: "custom", message: "auto needs at least one tier" });
    }
    const undescribed = candidates.find(
      (name) => (doc.tiers[name]?.description ?? "").length === 0,
    );
    if (undescribed !== undefined) {
      ctx.addIssue({ code: "custom", message: `${undescribed} needs a description for auto` });
    }
  });

export type TiersDoc = z.infer<typeof TiersDocSchema>;

export interface Rung {
  readonly provider: string;
  readonly model: string;
  readonly effort: Effort;
}

export type Scope = number | undefined;

export function tiersPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env["PI_TIERS_CONFIG"]?.trim();
  return explicit !== undefined && explicit.length > 0
    ? explicit
    : join(resolveAgentDir(env), "tiers.json");
}

function isTiersDoc(value: unknown): value is TiersDoc {
  return TiersDocSchema.safeParse(value).success;
}

export function parseTiers(text: string): TiersDoc {
  const raw: unknown = JSON.parse(text);
  if (isTiersDoc(raw)) return raw;
  const issue = TiersDocSchema.safeParse(raw).error?.issues[0];
  const where = issue?.path.join(".") ?? "";
  const prefix = where.length > 0 ? `${where}: ` : "";
  throw new Error(`${prefix}${issue?.message ?? "invalid"}`);
}

export function loadTiers(path: string): TiersDoc | undefined {
  return existsSync(path) ? parseTiers(readFileSync(path, "utf8")) : undefined;
}

export function hasTier(doc: TiersDoc, name: string): boolean {
  return name === "auto" ? doc.auto !== undefined : Object.hasOwn(doc.tiers, name);
}

export function checkedTiersText(doc: TiersDoc, inUse: string | undefined): string {
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  const checked = parseTiers(text);
  if (inUse !== undefined && !hasTier(checked, inUse)) {
    throw new Error(`${inUse} is in use here, switch to another tier before removing it`);
  }
  return text;
}

export function saveTiers(path: string, doc: TiersDoc, inUse: string | undefined): string {
  const text = checkedTiersText(doc, inUse);
  const target = existsSync(path) ? realpathSync(path) : path;
  const mode = existsSync(target) ? statSync(target).mode % 0o1000 : 0o600;
  writePrivateFileAtomic(target, text, mode);
  return text;
}

function parseRung(spec: string): Rung {
  const slash = spec.indexOf("/");
  const rest = spec.slice(slash + 1);
  const colon = rest.lastIndexOf(":");
  const effort = EFFORTS.find((level) => level === rest.slice(colon + 1));
  return colon > 0 && effort !== undefined
    ? { provider: spec.slice(0, slash), model: rest.slice(0, colon), effort }
    : { provider: spec.slice(0, slash), model: rest, effort: "medium" };
}

function formatRung(rung: Rung): string {
  return `${rung.provider}/${rung.model}:${rung.effort}`;
}

export function chainFor(
  doc: TiersDoc,
  scope: Scope,
  tier: string,
): { readonly rungs: readonly Rung[]; readonly inherited: boolean } {
  const override = scope === undefined ? undefined : doc.rules?.[scope]?.tiers?.[tier];
  const specs = override ?? doc.tiers[tier]?.chain ?? [];
  return {
    rungs: specs.map((spec) => parseRung(spec)),
    inherited: scope !== undefined && override === undefined,
  };
}

function withRuleTiers(
  doc: TiersDoc,
  update: (tiers: Record<string, string[]>, index: number) => Record<string, string[]>,
): TiersDoc {
  if (doc.rules === undefined) return doc;
  const next = structuredClone(doc);
  for (const [index, rule] of (next.rules ?? []).entries()) {
    rule.tiers = update(rule.tiers ?? {}, index);
  }
  return next;
}

function omit<T>(record: Readonly<Record<string, T>>, name: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== name));
}

export function withChain(
  doc: TiersDoc,
  scope: Scope,
  tier: string,
  rungs: readonly Rung[],
): TiersDoc {
  const chain = rungs.map((rung) => formatRung(rung));
  if (scope !== undefined) {
    return withRuleTiers(doc, (tiers, index) =>
      index === scope ? { ...tiers, [tier]: chain } : tiers,
    );
  }
  return { ...doc, tiers: { ...doc.tiers, [tier]: { ...doc.tiers[tier], chain } } };
}

export function withoutOverride(doc: TiersDoc, scope: number, tier: string): TiersDoc {
  return withRuleTiers(doc, (tiers, index) => (index === scope ? omit(tiers, tier) : tiers));
}

export function withDescription(doc: TiersDoc, tier: string, description: string): TiersDoc {
  const current = doc.tiers[tier];
  if (current === undefined) return doc;
  return { ...doc, tiers: { ...doc.tiers, [tier]: { ...current, description } } };
}

export function checkNewTierName(doc: TiersDoc, name: string): void {
  if (name === "auto") throw new Error("auto is a reserved name");
  if (hasTier(doc, name)) throw new Error(`${name} already exists`);
  if (!TIER_NAME.test(name)) throw new Error(TIER_NAME_RULE);
}

export function withNewTier(
  doc: TiersDoc,
  name: string,
  from: string,
  description: string,
): TiersDoc {
  checkNewTierName(doc, name);
  const chain = [...(doc.tiers[from]?.chain ?? [])];
  return withDescription({ ...doc, tiers: { ...doc.tiers, [name]: { chain } } }, name, description);
}

export function withoutTier(doc: TiersDoc, name: string): TiersDoc {
  if (doc.auto?.fallback === name) throw new Error(`${name} is the auto fallback`);
  const trimmed = withRuleTiers(doc, (tiers) => omit(tiers, name));
  const auto =
    doc.auto === undefined
      ? undefined
      : { ...doc.auto, tiers: doc.auto.tiers?.filter((tier) => tier !== name) };
  return {
    ...trimmed,
    tiers: omit(doc.tiers, name),
    ...(auto === undefined ? {} : { auto }),
  };
}

export function withAutoToggled(doc: TiersDoc, name: string): TiersDoc {
  if (doc.auto === undefined) throw new Error("auto is not set up");
  const current = doc.auto.tiers ?? Object.keys(doc.tiers);
  const tiers = current.includes(name)
    ? current.filter((tier) => tier !== name)
    : [...current, name];
  return { ...doc, auto: { ...doc.auto, tiers } };
}

export function isAutoTier(doc: TiersDoc, name: string): boolean {
  return doc.auto !== undefined && (doc.auto.tiers?.includes(name) ?? true);
}

const QuotaWindowSchema = z.object({
  label: z.string(),
  remainingPercent: z.number(),
  resetAtMs: z.number().optional(),
  scope: z.string().optional(),
});
const QuotaReadingSchema = z.object({ windows: z.array(QuotaWindowSchema) });
const QuotaSchema = z.object({ reading: QuotaReadingSchema });

export interface AccountQuota {
  readonly provider: string;
  readonly remaining: number;
  readonly resetAtMs: number | undefined;
}

export function readQuota(doc: TiersDoc, provider: string): AccountQuota | undefined {
  const base = doc.stateDir ?? join(resolveAgentDir(process.env), "tiers");
  const path = join(base, "quota", `${provider}.json`);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = QuotaSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success) return undefined;
    const now = Date.now();
    const remaining = (window: z.infer<typeof QuotaWindowSchema>): number =>
      (window.resetAtMs ?? Number.POSITIVE_INFINITY) < now ? 100 : window.remainingPercent;
    const [tightest] = parsed.data.reading.windows
      .filter((window) => window.scope === undefined)
      .toSorted((a, b) => remaining(a) - remaining(b));
    if (tightest === undefined) return undefined;
    const left = remaining(tightest);
    return { provider, remaining: left, resetAtMs: left === 100 ? undefined : tightest.resetAtMs };
  } catch {
    return undefined;
  }
}
