import { describe, expect, it } from "vitest";
import { excerpt } from "../src/items/excerpt.ts";

describe("excerpt", () => {
  it("skips the electronics color sentence and returns the first one that says something", () => {
    expect(excerpt("Color negro, 128 GB de almacenamiento. Pantalla sin rayones. Entrego en Puebla.")).toBe(
      "Pantalla sin rayones.",
    );
  });

  it("skips the clothing material/color intro", () => {
    expect(excerpt("Lino, color azul, talla M, corte hombre. Protección UPF 50+. Sin manchas.")).toBe(
      "Protección UPF 50+.",
    );
  });

  it("skips a sentence that starts with Material", () => {
    expect(excerpt("Material algodón orgánico. Suave y sin pelusa.")).toBe("Suave y sin pelusa.");
  });

  it("keeps a story sentence that merely mentions a color", () => {
    expect(excerpt("La usé en una boda y el color sigue intacto. Nunca la planché.")).toBe(
      "La usé en una boda y el color sigue intacto.",
    );
  });

  it("does not split on a decimal point", () => {
    expect(excerpt("Color gris. Incluye cable de 3.5 mm. Sin rayones.")).toBe("Incluye cable de 3.5 mm.");
  });

  it("returns a description without a final period as it is", () => {
    expect(excerpt("Muy buen estado, batería al 90 %")).toBe("Muy buen estado, batería al 90 %");
  });

  it("collapses whitespace and newlines", () => {
    expect(excerpt("  Color negro.\n\n  Se   ve\nnueva.  ")).toBe("Se ve nueva.");
  });

  it("is null when there is nothing to tell", () => {
    expect(excerpt("")).toBeNull();
    expect(excerpt("   \n ")).toBeNull();
    expect(excerpt("Color negro.")).toBeNull();
    expect(excerpt("Algodón, color rojo, talla S, corte mujer.")).toBeNull();
  });

  it("keeps exactly 140 characters and shortens 141 on a word boundary with an ellipsis", () => {
    const exact = `${"a".repeat(139)}.`;
    expect(exact).toHaveLength(140);
    expect(excerpt(exact)).toBe(exact);

    const long = `${"palabra ".repeat(30)}fin.`;
    const out = excerpt(long)!;
    expect(out.length).toBeLessThanOrEqual(140);
    expect(out.endsWith("…")).toBe(true);
    expect(out.slice(0, -1).trimEnd().endsWith("palabra")).toBe(true);
  });

  it("cuts a single unbroken word hard at the limit", () => {
    const out = excerpt("x".repeat(500))!;
    expect(out).toHaveLength(140);
    expect(out.endsWith("…")).toBe(true);
  });

  it("never splits a surrogate pair", () => {
    const out = excerpt("😀".repeat(100))!;
    expect(out.length).toBeLessThanOrEqual(140);
    expect(out).not.toMatch(/[\ud800-\udbff]…$/);
  });
});
