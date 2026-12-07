import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { switchInstalledSlots } from "./host-switch-local.mjs";

function slots(context) {
  const root = mkdtempSync(join(tmpdir(), "crewmunk-switch-slots-"));
  context.after(() => rmSync(root, { recursive: true }));
  const active = join(root, "active");
  const first = join(root, "first");
  const second = join(root, "second");
  for (const [directory, marker] of [
    [active, "A"],
    [second, "B"],
  ]) {
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(join(directory, "marker"), marker, { mode: 0o600 });
  }
  return { active, first, second };
}

test("la bascule normale active la candidate et conserve l’ancienne copie", (context) => {
  const { active, first, second } = slots(context);
  switchInstalledSlots(active, first, second);
  assert.equal(readFileSync(join(active, "marker"), "utf8"), "B");
  assert.equal(readFileSync(join(first, "marker"), "utf8"), "A");
  assert.equal(existsSync(second), false);
});

test("un échec du second renommage rétablit la première copie si le chemin est libre", (context) => {
  const { active, first, second } = slots(context);
  assert.throws(() => switchInstalledSlots(active, first, join(second, "absent")));
  assert.equal(readFileSync(join(active, "marker"), "utf8"), "A");
  assert.equal(readFileSync(join(second, "marker"), "utf8"), "B");
  assert.equal(existsSync(first), false);
});

test("la bascule échoue sans écraser un chemin apparu entre les deux opérations", (context) => {
  const { active, first, second } = slots(context);
  assert.throws(() =>
    switchInstalledSlots(active, first, second, () => {
      mkdirSync(active, { mode: 0o700 });
    }),
  );
  assert.deepEqual(readFileSync(join(first, "marker"), "utf8"), "A");
  assert.deepEqual(readFileSync(join(second, "marker"), "utf8"), "B");
  assert.equal(existsSync(active), true);
  assert.equal(existsSync(join(active, "marker")), false);
});
