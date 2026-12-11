import { createServer } from "node:http";
import { expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { TmdbProvider } from "./tmdb.js";

it("takes the first named network identity and PNG from the existing series response without a second provider lookup", async () => {
  let logo = "/network_17.png",
    requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        id: 42,
        name: "Series",
        networks: [
          { id: 17, name: "Native Network", logo_path: logo },
          { id: 18, name: "Other network", logo_path: "/other.png" },
        ],
      })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const provider = new TmdbProvider(http, { endpoint, getApiKey: async () => "fixture-key" });
    const result = await provider.fetch({ domain: "series", aliasValue: "42" });
    expect(result.fields.network).toBe("Native Network");
    expect(result.fields.networkLogo).toEqual({
      networkId: "17",
      name: "Native Network",
      path: "/network_17.png",
    });
    expect(requests).toBe(1);
    logo = "/../untrusted.svg";
    const unavailable = await provider.fetch({ domain: "series", aliasValue: "42" });
    expect(unavailable.fields.network).toBe("Native Network");
    expect(unavailable.fields.networkLogo).toBeUndefined();
    expect(requests).toBe(2);
  } finally {
    await http.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
