import { z } from "zod";
import type { ValidationDetail } from "../http/errors.ts";
import { noNul } from "../http/validation.ts";
import { POINTS_INTO_UPLOADS, UPLOAD_PATH } from "../uploads.ts";

export const CATEGORIES = [
  "phones",
  "laptops",
  "tablets",
  "consoles",
  "audio",
  "cameras",
  "wearables",
  "appliances",
  "clothing",
] as const;
export const CONDITIONS = ["like_new", "very_good", "good"] as const;
export const SIZES = ["XS", "S", "M", "L", "XL", "XXL"] as const;
export const FITS = ["men", "women", "unisex"] as const;
export const OCCASIONS = ["sea", "trail", "ranch", "city"] as const;
export const SLEEVES = ["long", "short"] as const;
export const COLOR_FAMILIES = ["sea", "desert", "sunset", "neutral"] as const;
export const TECH_FEATURES = ["upf50", "vented", "quick_dry", "water_repellent"] as const;

const text = (max: number) => noNul(z.string().trim().min(1).max(max));

// Field-level rules shared by create and patch. Unknown keys (sellerId, version,
// reservedBy, status on patch, ...) are stripped by zod, so they can never be mass-assigned.
const fields = {
  title: noNul(z.string().trim().min(3).max(120)),
  description: noNul(z.string().max(4000)),
  brand: text(80),
  model: text(80),
  condition: z.enum(CONDITIONS),
  priceCents: z.number().int().positive().max(2_000_000_000),
  originalPriceCents: z.number().int().positive().max(2_000_000_000).nullable(),
  city: text(80),
  // Relative to /media and never climbing out of its folder. Anything that points into uploads/ must
  // be exactly `uploads/<uuid>.<jpg|png|webp>`; that the file exists is checked by the routes.
  imagePath: text(300)
    .refine((p) => !/\\|%2e|%2f|%5c/i.test(p) && !p.startsWith("/") && !p.split(/[/?#]/).some((s) => s === "." || s === ".."), {
      message: "Must be a plain relative path",
    })
    .refine((p) => !POINTS_INTO_UPLOADS.test(p) || UPLOAD_PATH.test(p), {
      message: "Must be uploads/<id>.jpg, .png or .webp",
    })
    .nullable(),
  size: z.enum(SIZES).nullable(),
  fit: z.enum(FITS).nullable(),
  color: text(40).nullable(),
  material: text(60).nullable(),
  occasion: z.enum(OCCASIONS),
  sleeve: z.enum(SLEEVES),
  colorFamily: z.enum(COLOR_FAMILIES),
  techFeatures: z
    .array(z.enum(TECH_FEATURES))
    .max(4)
    .refine((list) => new Set(list).size === list.length, { message: "Must not repeat features" }),
};

export interface Invariants {
  category: string;
  priceCents: number;
  originalPriceCents?: number | null | undefined;
  size?: string | null | undefined;
  fit?: string | null | undefined;
  color?: string | null | undefined;
  material?: string | null | undefined;
  occasion?: string | null | undefined;
  sleeve?: string | null | undefined;
  colorFamily?: string | null | undefined;
  techFeatures?: readonly string[] | undefined;
}

const CLOTHING_REQUIRED = [
  "size", "fit", "color", "material", "occasion", "sleeve", "colorFamily",
] as const;
// color and material are free-form and also valid on other categories.
const CLOTHING_ONLY = ["size", "fit", "occasion", "sleeve", "colorFamily"] as const;

/** Cross-field rules. Mirrors the DB CHECK constraints so clients get a 400 with details. */
export function checkInvariants(v: Invariants): ValidationDetail[] {
  const issues: ValidationDetail[] = [];
  if (v.originalPriceCents != null && v.originalPriceCents < v.priceCents) {
    issues.push({
      path: "originalPriceCents",
      message: "Must be greater than or equal to priceCents",
    });
  }
  if (v.category === "clothing") {
    for (const key of CLOTHING_REQUIRED) {
      if (v[key] == null) issues.push({ path: key, message: "Required for clothing" });
    }
  } else {
    for (const key of CLOTHING_ONLY) {
      if (v[key] != null) issues.push({ path: key, message: "Only allowed for clothing" });
    }
    if (v.techFeatures && v.techFeatures.length > 0) {
      issues.push({ path: "techFeatures", message: "Only allowed for clothing" });
    }
  }
  return issues;
}

export const createItemSchema = z
  .object({
    title: fields.title,
    description: fields.description.default(""),
    category: z.enum(CATEGORIES),
    brand: fields.brand,
    model: fields.model,
    condition: fields.condition,
    priceCents: fields.priceCents,
    originalPriceCents: fields.originalPriceCents.optional(),
    city: fields.city,
    imagePath: fields.imagePath.optional(),
    size: fields.size.optional(),
    fit: fields.fit.optional(),
    color: fields.color.optional(),
    material: fields.material.optional(),
    occasion: fields.occasion.optional(),
    sleeve: fields.sleeve.optional(),
    colorFamily: fields.colorFamily.optional(),
    techFeatures: fields.techFeatures.default([]),
    status: z.enum(["draft", "published"]).default("draft"),
  })
  .superRefine((v, ctx) => {
    for (const issue of checkInvariants(v)) {
      ctx.addIssue({ code: "custom", path: issue.path.split("."), message: issue.message });
    }
  });

export type CreateItemInput = z.infer<typeof createItemSchema>;

/** Editable fields only: category, status, version, seller and reservation are not patchable. */
export const patchItemSchema = z
  .object({
    title: fields.title,
    description: fields.description,
    brand: fields.brand,
    model: fields.model,
    condition: fields.condition,
    priceCents: fields.priceCents,
    originalPriceCents: fields.originalPriceCents,
    city: fields.city,
    imagePath: fields.imagePath,
    size: fields.size,
    fit: fields.fit,
    color: fields.color,
    material: fields.material,
    occasion: fields.occasion.nullable(),
    sleeve: fields.sleeve.nullable(),
    colorFamily: fields.colorFamily.nullable(),
    techFeatures: fields.techFeatures,
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: "At least one editable field is required" });

export type PatchItemInput = z.infer<typeof patchItemSchema>;

export const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().optional(),
});
