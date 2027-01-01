// Test the published entry points under Node's real module loader.
import { createRequire } from "node:module";
import { strict as assert } from "node:assert";
import { VistaLink } from "@vistalink/api";

const require = createRequire(import.meta.url);
for (const Client of [VistaLink, require("@vistalink/api").VistaLink]) {
  const hotel_id = "11111111-1111-4111-8111-111111111111";
  const client = new Client({
    apiKey: "vl_test_fixture",
    baseUrl: "https://api.invalid",
    maxRetries: 0,
    fetch: async (request) => {
      assert.equal(request.url, "https://api.invalid/v2/packages/coverage");
      assert.deepEqual(await request.json(), { hotel_ids: [hotel_id] });
      return Response.json({
        request_id: "check",
        billing: null,
        results: [{ hotel_id, providers: { tui_uk: { status: "unmapped" } } }],
      });
    },
  });
  const [row] = await client.packages.reconcile([{ reference: "own-id", hotel_id }]);
  assert.equal(row.reference, "own-id");
  assert.equal(row.coverage.providers.tui_uk.status, "unmapped");
}
