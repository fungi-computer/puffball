import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";

import { checkStoredObjects } from "../src/cloudflare-assets.js";

it("refuses only once every running look has ended, and starts none after it", async () => {
  const missing = new Error("The first file is missing");
  let started = 0;
  let ended = 0;
  const looks = checkStoredObjects(
    Array.from({ length: 40 }, (_, index) => index),
    async (index) => {
      started += 1;
      try {
        await sleep(index === 0 ? 1 : 25);
        if (index === 0) throw missing;
      } finally {
        ended += 1;
      }
    },
  );

  await expect(looks).rejects.toThrow(missing.message);
  const atRefusal = { started, ended };
  expect(atRefusal.ended).toBe(atRefusal.started);
  expect(atRefusal.started).toBeLessThan(40);

  await sleep(60);
  expect({ started, ended }).toEqual(atRefusal);
});
