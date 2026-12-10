import assert from "node:assert/strict";
import test from "node:test";
import { specLine, specParts } from "../src/shared/spec.js";

const num = (value: number) => new Intl.NumberFormat("sv-SE").format(value);

test("specraden tar bort snedstreck, dubbla miltal och upprepningar", () => {
  const line = specLine({ year: 2026, spec: "/ M60i xDrive / 700mil / Sv-såld", fuel: "Bensin", mileageMil: 700 }, { num });
  assert.equal(line, "2026 · M60i xDrive · Sv-såld · Bensin · 700 mil");
  assert.deepEqual(specParts("Drag | Kamera | drag | 2019 | Bensin", { year: 2019, fuel: "Bensin" }), ["Drag", "Kamera"]);
  assert.equal(specLine({ year: 2020, spec: null, fuel: null, mileageMil: null }, { num }), "2020");
});
